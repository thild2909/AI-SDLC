package workflows

import (
	"errors"
	"fmt"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// openQuestion is an inbox question the workflow is waiting on (clarification or graph interrupt).
type openQuestion struct {
	InboxItemID string
	QuestionID  string
	Text        string
	TaskID      string
	Answered    bool
	Answer      string
	By          string
}

// bufferedSignal is an approval-like signal waiting to be consumed by the phase that expects it.
type bufferedSignal struct {
	Name     string
	P        model.SignalPayload
	Consumed bool
}

// lifecycle is the in-memory (event-sourced by Temporal) state of one WorkItemLifecycle run.
type lifecycle struct {
	in      model.WorkItemInput
	opt     model.Options
	version workflow.Version
	cleanup workflow.Version // wil-terminal-cleanup marker, read when the main flow returns

	wiStatus string // last platform work-item status this run transitioned to (successfully)
	// specVer is the monotonic spec version of this run: an escalation "retry" restarts the attempt counter, but a
	// drafted spec version must never repeat (spec_replay evidence is keyed by spec id + version).
	specVer int32
	// g0Passed: the work-item gate G0 (discovery sign-off) passed in this run (wil-g0-evaluation); the platform's
	// discovery → clarifying transition is then made with reason `g0_passed`, which it guards on the stored G0 result.
	g0Passed bool
	// discoveryVer / planVer number the discovery briefs and sealed plans of this run (deliverable versions,
	// wil-deliverables).
	discoveryVer int
	planVer      int

	phase, status, reason string
	pending               []string

	tier      domain.Tier
	autonomy  domain.Autonomy
	ambiguity float64
	threshold float64
	rounds    int
	answered  []model.QA
	gapQs     []model.Question

	spec     model.Spec
	plan     domain.Plan
	planID   string
	tasks    map[string]*domain.TaskState
	threadID string
	relHash  string

	questions []*openQuestion
	unmatched []model.SignalPayload
	signals   []*bufferedSignal
	ignored   []model.IgnoredSignalNote
	openInbox []string
	expired   []model.LeaseExpiredSignal

	releaseVerified []model.SignalPayload
	// releaseRolledBack holds the release_rolled_back signals received (wil-release-pending).
	releaseRolledBack []model.SignalPayload

	// agent self-delegation (wil-delegation, delegation.go): marker, delegations of the work item (accepted and
	// rejected, in request order) and the cancel functions of the running child coroutines
	delegV      workflow.Version
	delegations []*model.DelegationState
	delegCancel map[string]workflow.CancelFunc

	inboxV       workflow.Version        // wil-graph-inbox-items marker, read when execution starts
	renewV       workflow.Version        // wil-wait-lease-renewal marker, read when execution starts
	resultNodes  []model.GraphNode       // node results of the completed graph run (task head commits → result publishing)
	published    *model.PublishResultOut // outcome of the result publishing (wil-publish-result)
	pullRequest  *model.PullRequestOut   // the result's pull request (wil-pull-request); nil ⇒ none attempted
	preview      *model.ResultPreviewOut // live preview of the result (wil-preview-gate); nil ⇒ none attempted
	previewFixes int                     // automatic fix rounds after a failed preview build since the last one that ran
	merge        *model.MergeResultOut   // outcome of the result PR merge (wil-merge-result); nil ⇒ not attempted
	// waitingInput: plan task ids whose needs_input decision the workflow is waiting for (their idle leases are not
	// renewed during the wait, see waitRenewals)
	waitingInput map[string]bool
	// waiverAsked: plan task ids whose G3 proof-level waiver the requester was already asked for (wil-docs-proof-waiver)
	waiverAsked map[string]bool

	replanV     workflow.Version // wil-replan marker, read when execution starts
	replans     int
	replanNotes []string

	// stageV: wil-stage-gates marker (read at the start of run). stageRound counts the requester's change requests per
	// SDLC stage; carryPlan: a re-plan made for a stage change request keeps the stage-2 approval (the backlog and
	// acceptance criteria did not change, only the builders' guidance).
	stageV     workflow.Version
	stageRound map[int]int
	carryPlan  bool

	seq int

	cancelRequested bool
	cancelReason    string
	cancelFn        workflow.CancelFunc
}

// terminal unwinds the main flow with a final status (not a Temporal failure).
type terminal struct{ status, reason string }

func (t *terminal) Error() string { return t.status + ": " + t.reason }

func stop(status, format string, args ...any) error {
	return &terminal{status: status, reason: fmt.Sprintf(format, args...)}
}

func asTerminal(err error) (*terminal, bool) {
	var t *terminal
	ok := errors.As(err, &t)
	return t, ok
}

// humanActor: approvals and answers must come from a human principal. Agents, harness and system actors can never
// approve (docs/00 §4 #2, docs/03 §2.2) — such signals are ignored and recorded.
func humanActor(actor string) bool {
	a := strings.ToLower(strings.TrimSpace(actor))
	if a == "" {
		return false
	}
	for _, p := range []string{"agent:", "harness:", "system:", "orchestrator:", "graph:"} {
		if strings.HasPrefix(a, p) {
			return false
		}
	}
	return true
}

func (s *lifecycle) onSignal(name string, p model.SignalPayload) {
	switch name {
	case model.SignalCancel:
		if !s.cancelRequested {
			s.cancelRequested = true
			s.cancelReason = p.Str("reason")
			if s.cancelReason == "" {
				s.cancelReason = "cancelled by " + p.Actor
			}
			if s.cancelFn != nil {
				s.cancelFn()
			}
		}
		return
	}
	if !humanActor(p.Actor) {
		s.ignored = append(s.ignored, model.IgnoredSignalNote{Name: name, Actor: p.Actor, Reason: "approvals and answers require a human actor"})
		return
	}
	if name == model.SignalAnswer {
		if !s.routeAnswer(p, true) {
			s.unmatched = append(s.unmatched, p)
		}
		return
	}
	s.signals = append(s.signals, &bufferedSignal{Name: name, P: p})
}

// routeAnswer assigns an answer to an open question: by inbox item id, then question id, then (unkeyed, only when
// allowUnkeyed) the oldest unanswered question.
func (s *lifecycle) routeAnswer(p model.SignalPayload, allowUnkeyed bool) bool {
	inbox, qid := p.Str("inbox_item_id"), p.Str("question_id")
	text := p.Str("answer")
	if text == "" {
		text = p.Str("text")
	}
	var target *openQuestion
	for _, q := range s.questions {
		if q.Answered {
			continue
		}
		if (inbox != "" && q.InboxItemID == inbox) || (qid != "" && q.QuestionID == qid) {
			target = q
			break
		}
	}
	if target == nil && inbox == "" && qid == "" && allowUnkeyed {
		for _, q := range s.questions {
			if !q.Answered {
				target = q
				break
			}
		}
	}
	if target == nil {
		return false
	}
	target.Answered, target.Answer, target.By = true, text, p.Actor
	s.closeInbox(target.InboxItemID)
	return true
}

func (s *lifecycle) registerQuestions(asked []model.AskedQuestion, taskID string) []*openQuestion {
	out := make([]*openQuestion, 0, len(asked))
	for _, a := range asked {
		q := &openQuestion{InboxItemID: a.InboxItemID, QuestionID: a.Question.QuestionID, Text: a.Question.Text, TaskID: taskID}
		s.questions = append(s.questions, q)
		s.openInbox = append(s.openInbox, a.InboxItemID)
		out = append(out, q)
	}
	// answers that raced ahead of registration (keyed only)
	rest := s.unmatched[:0]
	for _, p := range s.unmatched {
		if !s.routeAnswer(p, false) {
			rest = append(rest, p)
		}
	}
	s.unmatched = rest
	return out
}

func (s *lifecycle) closeInbox(id string) {
	for i, x := range s.openInbox {
		if x == id {
			s.openInbox = append(s.openInbox[:i], s.openInbox[i+1:]...)
			return
		}
	}
}

// findSignal returns the first unconsumed buffered signal with the name whose inbox_item_id is empty or one of ids.
func (s *lifecycle) findSignal(name string, ids ...string) *bufferedSignal {
	for _, b := range s.signals {
		if b.Consumed || b.Name != name {
			continue
		}
		got := b.P.Str("inbox_item_id")
		if got == "" {
			return b
		}
		for _, id := range ids {
			if id != "" && got == id {
				return b
			}
		}
	}
	return nil
}

func (s *lifecycle) describe() model.DescribeState {
	d := model.DescribeState{
		Phase: s.phase, Status: s.status, PendingSignals: append([]string{}, s.pending...), Tier: s.tier, Autonomy: s.autonomy,
		Ambiguity: s.ambiguity, Threshold: s.threshold, ClarifyRounds: s.rounds, SpecID: s.spec.SpecID, SpecVersion: s.spec.Version,
		PlanHash: s.plan.PlanHash, ThreadID: s.threadID, OpenInboxItems: append([]string{}, s.openInbox...), Reason: s.reason,
		Ignored: append([]model.IgnoredSignalNote{}, s.ignored...), Replans: s.replans,
	}
	if !s.cancelRequested && s.status == model.StatusRunning {
		d.PendingSignals = append(d.PendingSignals, model.SignalCancel)
	}
	for _, id := range s.plan.TaskIDs() {
		if t := s.tasks[id]; t != nil {
			d.Tasks = append(d.Tasks, *t)
		}
	}
	return d
}

func (s *lifecycle) leaseViews() []model.LeaseView {
	var out []model.LeaseView
	for _, id := range s.plan.TaskIDs() {
		t := s.tasks[id]
		if t != nil && t.Status == domain.TaskLeased && t.FencingToken > 0 {
			out = append(out, model.LeaseView{TenantID: s.in.Scope.TenantID, TaskID: t.ID, PlatformID: t.PlatformID, FencingToken: t.FencingToken, ExpiresAt: t.LeaseExpiresAt})
		}
	}
	return out
}

func (s *lifecycle) result() model.WorkItemResult {
	tasks := map[string]*domain.TaskState{}
	for k, v := range s.tasks {
		c := *v
		tasks[k] = &c
	}
	return model.WorkItemResult{Status: s.status, Phase: s.phase, Reason: s.reason, Tier: s.tier, Tasks: tasks, ThreadID: s.threadID, PlanHash: s.plan.PlanHash, ReleaseSum: s.relHash}
}
