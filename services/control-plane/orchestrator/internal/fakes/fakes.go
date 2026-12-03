// Package fakes provides scriptable in-process gRPC servers for the AI (Intelligence, AgentGraph, Memory) and
// platform (Work, Evidence, Inbox, Event) services. Used by workflow unit tests (bufconn) and the integration test
// (TCP, ephemeral ports). The fake platform enforces the same invariants the real one must: `completed` only from the
// orchestrator with a gate summary hash; leases with monotonically increasing fencing tokens.
package fakes

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"google.golang.org/protobuf/types/known/structpb"
)

// ClarifyStep scripts one Clarify round.
type ClarifyStep struct {
	Ambiguity float64
	Questions []*aiv1.Question
}

// TaskTransitionRec records a TransitionTask call.
type TaskTransitionRec struct {
	TaskID, To, Actor, Reason, GateHash string
	Token                               int64
	// GatesPassedBefore: whether the latest EvaluateGates for this task said all gates passed with this hash.
	GatesPassedBefore bool
}

// InboxRec records an inbox item.
type InboxRec struct {
	ID, Kind, Action, TaskID, WorkItemID, Text string
	SideEffect                                 commonv1.SideEffectClass
	Package                                    map[string]any // approval package (RequestApproval)
}

type lease struct {
	holder  string
	token   int64
	expires time.Time
}

type graphSim struct {
	thread     string
	failReason string
	plan       *aiv1.WorkPlan
	status     string
	nodes      map[string]string // task → status
	outcome    map[string]string
	asked      map[string]int    // task → needs_input rounds answered
	kind       map[string]string // task → input kind of its open needs_input
	inbox      map[string]string // task → Inbox item the fake harness opened for its open needs_input
	tokens     map[string]int64
	hold       int
	advances   int
	violations []string
}

// World is the shared fake state.
type World struct {
	mu sync.Mutex

	// --- AI script
	Tier          commonv1.RiskTier
	MaxAutonomy   commonv1.AutonomyLevel
	ClarifyScript []ClarifyStep // consumed per round; when exhausted → ready (ambiguity 0.05)
	ReplayScores  []float64     // consumed per call; default 0.95
	Spec          *aiv1.SpecDraft
	Plan          *aiv1.WorkPlan
	NeedsInput    map[string]string // task → question asked once by the graph before leasing
	HoldUntil     map[string]int    // task → stays pending until the graph advanced this many times
	// NeedsInputKind: task → input kind the graph reports for its needs_input (approval | escalation | session_approval)
	NeedsInputKind map[string]string
	// NeedsInputInbox: task → the fake harness opens an Inbox escalation item for its needs_input (reported on the node)
	NeedsInputInbox map[string]bool
	// NeedsInputTimes: task → how many times it asks (default 1)
	NeedsInputTimes map[string]int
	// GraphAnswers records the resume answers per task
	GraphAnswers map[string][]map[string]any
	// task → its next "recovering" transition is refused with STALE_FENCING_TOKEN (the lease was superseded meanwhile)
	StaleOnRecover map[string]bool
	// task → its next "completed" transition is refused with STALE_FENCING_TOKEN and its lease dropped (the lease
	// lapsed while the workflow waited, e.g. for a design review)
	StaleOnComplete map[string]bool
	PauseOnce       map[string]bool // task → its first harness session pauses (runner lost): node re-requests a lease with outcome OUTCOME_PAUSED
	RunningPolls    int             // GetGraphRun reports "running" this many times after each run/resume
	GraphFailOnce   bool            // first RunFeatureGraph returns status "failed"
	GraphFailTimes  int             // the next N RunFeatureGraph calls return status "failed" (after GraphFailOnce)
	// GraphFailReason replaces the failed run's interrupt reason ("node crashed") when set.
	GraphFailReason string
	// TeamReviews: plan task → node outcomes reported for its successive runs (team supervisor: "team-review@1 {json}";
	// "" = plain READY). A verdict with `reopen` puts the supervisor in awaiting_members and its members back to pending
	// (wil-team-supervisor); the supervisor is re-requested once they completed again.
	TeamReviews map[string][]string
	// Reopened records the reopen map of every team-review verdict (supervisor → members → guidance).
	Reopened map[string][]map[string]any
	// PlanScript: PlanWork call n (0-based) returns PlanScript[n] when present, else Plan (re-planning tests).
	PlanScript []*aiv1.WorkPlan
	// SpecReplayKeys records the idempotency key of every spec_replay evidence (spec versions must never repeat).
	SpecReplayKeys []string
	// PlanRounds records the plan_round of every UpsertPlan.
	PlanRounds []int

	// --- platform script
	GateFailures map[string]int  // platform task id → failing evaluations before passing
	GateNotRun   map[string]bool // platform task id → G2 reported not_run while all_passed=true (lying platform)
	// ProofShortfall: platform task id → G3 blocked only by the proof level (documents proven at P2, tier asks P3);
	// once a `waive:G3` approval was requested for the task and WaiverGranted is set, G3 comes back waived.
	ProofShortfall map[string]bool
	WaiverGranted  bool
	GateFailReason string // replaces the failing gate's reason when set
	G1Pass         bool
	ReleasePass    bool
	// QA sign-off gate GQ (wil-qa-signoff): QAFail = GQ evaluations failing (open high bug) before passing;
	// QASignoff = the first GQ evaluation after the failures is blocked only on the missing qa_signoff approval.
	QAFail    int
	QASignoff bool
	// QAWait = GQ evaluations (after the failures) blocked only on "CI pending" + missing PR approvals (wil-qa-pr-wait).
	QAWait int
	// discovery (wil-discovery-signoff)
	DiscoveryGaps []string
	// DiscoveryGapCalls > 0: only the first N Discover calls report DiscoveryGaps (later briefs converge).
	DiscoveryGapCalls int
	DiscoverCalls     int
	// DiscoveryBriefs records every `discovery_brief` evidence (wil-g0-evaluation); G0 passes only when the latest one
	// is ready (none recorded ⇒ legacy histories: passes on the sign-off alone).
	DiscoveryBriefs []map[string]any
	Fail            map[string]error // method name → error returned
	FailTimes       map[string]int   // method name → number of failing calls (0 = every call)
	Calls           map[string]int   // method name → calls observed by fail()

	// --- deployments (ReleaseService fake, release.go)
	Rel *ReleaseWorld
	// --- projects (ProjectRunService fake, project.go)
	Prj *ProjectWorld

	// --- result pull request (WorkService.OpenResultPullRequest, wil-pull-request)
	// PullRequestReply answers every OpenResultPullRequest (nil ⇒ opened PR #7 on acme/app, created on the first call);
	// PullRequestCalls records the requests.
	PullRequestReply *platformv1.ResultPullRequest
	PullRequestCalls []*platformv1.ResultPullRequestRequest
	// --- result PR merge (WorkService.MergeResultPullRequest, wil-merge-result)
	// MergeReplies answer the MergeResultPullRequest calls in order (the last one repeats; empty ⇒ merged, sha
	// "m3rg3d…", at 2026-12-02T12:00:00Z); MergeCalls records the requests.
	MergeReplies []*platformv1.MergeResultPullRequestResponse
	// PreviewReplies answer the PrepareResultPreview calls in order (the last one repeats; empty ⇒ not configured).
	PreviewReplies []*platformv1.ResultPreviewResponse
	PreviewCalls   []*platformv1.ResultPreviewRequest
	MergeCalls     []*platformv1.MergeResultPullRequestRequest
	MergeSeenAt    []string // work item transitions made before the last merge call

	// --- recordings
	ClarifyCalls    int
	ClarifyAnswered [][]*aiv1.QA
	PlanCalls       int
	PlanRequests    []*aiv1.PlanWorkRequest
	Escalations     []*platformv1.EscalateRequest
	WorkItemTo      []string
	WorkItemReasons []string // "<to>:<reason>" per work-item transition
	TaskTransitions []TaskTransitionRec
	Inbox           []*InboxRec
	Events          []string
	EventPayloads   map[string][]map[string]any // event type → payloads (in order)
	Consolidations  int
	Upserts         int
	Claims          int
	GateEvals       map[string]int
	lastGates       map[string]*platformv1.GatesResult
	leases          map[string]*lease
	nextToken       int64
	graphs          map[string]*graphSim
	inboxSeq        int
}

// NewWorld returns a world with happy-path defaults for the tier.
func NewWorld(tier commonv1.RiskTier) *World {
	w := &World{
		Tier: tier, MaxAutonomy: commonv1.AutonomyLevel_AUTONOMY_LEVEL_L2, G1Pass: true, ReleasePass: true,
		NeedsInput: map[string]string{}, HoldUntil: map[string]int{}, NeedsInputKind: map[string]string{}, NeedsInputInbox: map[string]bool{}, NeedsInputTimes: map[string]int{}, GraphAnswers: map[string][]map[string]any{}, StaleOnRecover: map[string]bool{}, StaleOnComplete: map[string]bool{}, PauseOnce: map[string]bool{}, GateFailures: map[string]int{}, GateNotRun: map[string]bool{}, ProofShortfall: map[string]bool{}, Fail: map[string]error{}, FailTimes: map[string]int{}, Calls: map[string]int{},
		GateEvals: map[string]int{}, lastGates: map[string]*platformv1.GatesResult{}, leases: map[string]*lease{}, graphs: map[string]*graphSim{},
	}
	w.Spec = &aiv1.SpecDraft{
		Goal: "Users can reset their password", NonGoals: []string{"SSO"},
		Acceptance: []*commonv1.AcceptanceCriterion{
			{AcId: "AC-01", Statement: "reset email sent", VerificationMethods: []string{"unit_test"}, MinProofLevel: commonv1.ProofLevel_PROOF_LEVEL_P2},
			{AcId: "AC-02", Statement: "token expires", VerificationMethods: []string{"api_test"}, MinProofLevel: commonv1.ProofLevel_PROOF_LEVEL_P3},
		},
	}
	w.Plan = DefaultPlan(tier)
	w.Rel = NewReleaseWorld()
	w.Prj = NewProjectWorld("supervised")
	return w
}

// DefaultPlan: T-1 (backend) → T-2 (tests) for T0–T2; contract-first architect node + consensus for T3+.
func DefaultPlan(tier commonv1.RiskTier) *aiv1.WorkPlan {
	p := &aiv1.WorkPlan{PlanHash: "plan-hash-1", Tasks: []*aiv1.PlannedTask{
		{Id: "T-1", Role: commonv1.AgentRole_AGENT_ROLE_DEVELOPER, Title: "Implement reset", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE2, AcceptanceRefs: []string{"AC-01", "AC-02"}, OwnershipPaths: []string{"src/auth/**"}, Budget: &commonv1.Budget{Tokens: 400000, Usd: 8, WallClockSec: 3600, ToolCalls: 200}},
		{Id: "T-2", Role: commonv1.AgentRole_AGENT_ROLE_QA, Title: "E2E tests", DependsOn: []string{"T-1"}, SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, AcceptanceRefs: []string{"AC-02"}, OwnershipPaths: []string{"tests/e2e/**"}},
	}}
	if tier >= commonv1.RiskTier_RISK_TIER_T3 {
		p.ConsensusRequired = true
		p.Tasks = append([]*aiv1.PlannedTask{{Id: "T-0", Role: commonv1.AgentRole_AGENT_ROLE_ARCHITECT, Title: "API contract", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, AcceptanceRefs: []string{"AC-01"}, OwnershipPaths: []string{"docs/contracts/**"}, OutputContract: "contract://reset"}}, p.Tasks...)
		p.Tasks[1].DependsOn = []string{"T-0"}
	}
	return p
}

func (w *World) fail(method string) error {
	w.Calls[method]++
	if err, ok := w.Fail[method]; ok {
		if n := w.FailTimes[method]; n == 0 || w.Calls[method] <= n {
			return err
		}
	}
	return nil
}

// CallCount returns how many times a method was called (methods that go through fail()).
func (w *World) CallCount(method string) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.Calls[method]
}

// ---- snapshots for assertions -------------------------------------------------------------------------------

// Snapshot returns copies of the recordings under the lock.
func (w *World) Snapshot() (wi []string, tasks []TaskTransitionRec, inbox []InboxRec, events []string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, i := range w.Inbox {
		inbox = append(inbox, *i)
	}
	return append([]string{}, w.WorkItemTo...), append([]TaskTransitionRec{}, w.TaskTransitions...), inbox, append([]string{}, w.Events...)
}

// GraphViolations returns fencing violations observed by the fake harness side of the graph.
// GraphStatus returns the status of a graph thread ("" when unknown).
func (w *World) GraphStatus(thread string) string {
	w.mu.Lock()
	defer w.mu.Unlock()
	if g := w.graphs[thread]; g != nil {
		return g.status
	}
	return ""
}

func (w *World) GraphViolations() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []string
	for _, g := range w.graphs {
		out = append(out, g.violations...)
	}
	return out
}

// InboxByAction finds the last inbox item whose action/kind matches.
func (w *World) InboxByAction(prefix string) *InboxRec {
	w.mu.Lock()
	defer w.mu.Unlock()
	for i := len(w.Inbox) - 1; i >= 0; i-- {
		if strings.HasPrefix(w.Inbox[i].Action, prefix) || w.Inbox[i].Kind == prefix {
			c := *w.Inbox[i]
			return &c
		}
	}
	return nil
}

// ExpireLease forces a lease to expire now (simulates a lost worker).
func (w *World) ExpireLease(taskID string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if l := w.leases[taskID]; l != nil {
		l.expires = time.Now().Add(-time.Second)
	}
}

// ============================================================================ Intelligence

type Intelligence struct {
	aiv1.UnimplementedIntelligenceServiceServer
	W *World
}

// Discover: a converged brief unless DiscoveryGaps lists gaps.
func (s Intelligence) Discover(_ context.Context, _ *aiv1.DiscoverRequest) (*aiv1.DiscoveryBrief, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("Discover"); err != nil {
		return nil, err
	}
	s.W.DiscoverCalls++
	brief, _ := structpb.NewStruct(map[string]any{"problem": "users cannot reset their password without support", "success_metrics": []any{"support tickets -50%"}})
	gaps := s.W.DiscoveryGaps
	if s.W.DiscoveryGapCalls > 0 && s.W.DiscoverCalls > s.W.DiscoveryGapCalls {
		gaps = nil
	}
	return &aiv1.DiscoveryBrief{Brief: brief, Ready: len(gaps) == 0, Phase: "define", Gaps: gaps, RequiredTopics: []string{"problem", "users", "success_metrics"}}, nil
}

func (s Intelligence) AssessRisk(_ context.Context, _ *aiv1.AssessRiskRequest) (*aiv1.RiskAssessment, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("AssessRisk"); err != nil {
		return nil, err
	}
	return &aiv1.RiskAssessment{Tier: s.W.Tier, DecidedBy: commonv1.DecidedBy_DECIDED_BY_RULE, Reasons: []string{"fake"}, MaxAutonomy: s.W.MaxAutonomy}, nil
}

func (s Intelligence) Clarify(_ context.Context, r *aiv1.ClarifyRequest) (*aiv1.ClarifyResponse, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("Clarify"); err != nil {
		return nil, err
	}
	s.W.ClarifyCalls++
	s.W.ClarifyAnswered = append(s.W.ClarifyAnswered, r.GetAnswered())
	if len(s.W.ClarifyScript) == 0 {
		return &aiv1.ClarifyResponse{AmbiguityScore: 0.05, Threshold: 0.4, ReadyForSpec: true}, nil
	}
	st := s.W.ClarifyScript[0]
	s.W.ClarifyScript = s.W.ClarifyScript[1:]
	return &aiv1.ClarifyResponse{AmbiguityScore: st.Ambiguity, Threshold: 0.4, Questions: st.Questions, ReadyForSpec: len(st.Questions) == 0}, nil
}

func (s Intelligence) DraftSpec(_ context.Context, _ *aiv1.DraftSpecRequest) (*aiv1.SpecDraft, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("DraftSpec"); err != nil {
		return nil, err
	}
	return s.W.Spec, nil
}

func (s Intelligence) ReplaySpec(_ context.Context, _ *aiv1.ReplaySpecRequest) (*aiv1.ReplayResult, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if len(s.W.ReplayScores) > 0 {
		sc := s.W.ReplayScores[0]
		s.W.ReplayScores = s.W.ReplayScores[1:]
		var gaps []string
		if sc < 0.8 {
			gaps = []string{"which email provider?"}
		}
		return &aiv1.ReplayResult{Score: sc, Gaps: gaps}, nil
	}
	return &aiv1.ReplayResult{Score: 0.95}, nil
}

func (s Intelligence) PlanWork(_ context.Context, r *aiv1.PlanWorkRequest) (*aiv1.WorkPlan, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("PlanWork"); err != nil {
		return nil, err
	}
	s.W.PlanRequests = append(s.W.PlanRequests, r)
	n := s.W.PlanCalls
	s.W.PlanCalls++
	if n < len(s.W.PlanScript) && s.W.PlanScript[n] != nil {
		return s.W.PlanScript[n], nil
	}
	return s.W.Plan, nil
}

// ============================================================================ AgentGraph (LangGraph simulator)

type Graph struct {
	aiv1.UnimplementedAgentGraphServiceServer
	W *World
}

func (s Graph) RunFeatureGraph(_ context.Context, r *aiv1.RunGraphRequest) (*aiv1.GraphRun, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	thread := "thread-" + r.GetWorkItemId()
	g := s.W.graphs[thread]
	if g != nil && g.status == "cancelled" && g.plan.GetPlanHash() != r.GetPlan().GetPlanHash() {
		// like LangGraph (thread id = work item + plan hash): a re-plan starts a new thread
		thread += ":" + r.GetPlan().GetPlanHash()
		g = s.W.graphs[thread]
	}
	if g == nil {
		g = &graphSim{thread: thread, plan: r.GetPlan(), nodes: map[string]string{}, outcome: map[string]string{}, asked: map[string]int{}, kind: map[string]string{}, inbox: map[string]string{}, tokens: map[string]int64{}}
		for _, t := range r.GetPlan().GetTasks() {
			g.nodes[t.GetId()] = "pending"
		}
		s.W.graphs[thread] = g
	}
	if s.W.GraphFailOnce || s.W.GraphFailTimes > 0 {
		if s.W.GraphFailOnce {
			s.W.GraphFailOnce = false
		} else {
			s.W.GraphFailTimes--
		}
		g.status, g.failReason = "failed", s.W.GraphFailReason
		return g.run(), nil
	}
	s.W.advance(g)
	return g.run(), nil
}

func (s Graph) GetGraphRun(_ context.Context, r *aiv1.GraphRunRef) (*aiv1.GraphRun, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	g := s.W.graphs[r.GetThreadId()]
	if g == nil {
		return nil, fmt.Errorf("unknown thread %s", r.GetThreadId())
	}
	if g.hold > 0 {
		g.hold--
	}
	return g.run(), nil
}

func (s Graph) ResumeGraph(_ context.Context, r *aiv1.ResumeGraphRequest) (*aiv1.GraphRun, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	g := s.W.graphs[r.GetRef().GetThreadId()]
	if g == nil {
		return nil, fmt.Errorf("unknown thread %s", r.GetRef().GetThreadId())
	}
	in := r.GetInput().AsMap()
	if in["command"] == "cancel" {
		g.status = "cancelled"
		return g.run(), nil
	}
	for task, v := range asMap(in["leases"]) {
		l := asMap(v)
		tok := int64(toFloat(l["fencing_token"]))
		pid, _ := l["task_id"].(string)
		// fake harness: StartTask validates the fencing token against the platform (ValidateFencing)
		cur := s.W.leases[pid]
		if cur == nil || cur.token != tok || time.Now().After(cur.expires) {
			g.violations = append(g.violations, fmt.Sprintf("%s: harness started with stale token %d", task, tok))
		}
		g.tokens[task] = tok
		if s.W.PauseOnce[task] {
			delete(s.W.PauseOnce, task)
			g.nodes[task], g.outcome[task] = "lease_requested", "OUTCOME_PAUSED"
			continue
		}
		g.nodes[task] = "awaiting_verification"
		g.outcome[task] = "OUTCOME_READY_FOR_VERIFICATION"
		if q := s.W.TeamReviews[task]; len(q) > 0 {
			if q[0] != "" {
				g.outcome[task] = q[0]
			}
			s.W.TeamReviews[task] = q[1:]
		}
	}
	for task := range asMap(in["denied"]) {
		if g.nodes[task] == "lease_requested" {
			g.nodes[task] = "pending"
		}
	}
	for task := range asMap(in["revoked"]) {
		g.nodes[task] = "pending"
	}
	for task, v := range asMap(in["verdicts"]) {
		reopen := asMap(asMap(v)["reopen"])
		switch {
		case asMap(v)["verdict"] == "passed":
			g.nodes[task] = "completed"
		case len(reopen) > 0:
			if s.W.Reopened == nil {
				s.W.Reopened = map[string][]map[string]any{}
			}
			s.W.Reopened[task] = append(s.W.Reopened[task], reopen)
			g.nodes[task] = "awaiting_members"
			for m := range reopen {
				g.nodes[m] = "pending"
			}
		default:
			g.nodes[task] = "pending"
		}
	}
	for task, v := range asMap(in["answers"]) {
		if task == "_graph" {
			continue
		}
		s.W.GraphAnswers[task] = append(s.W.GraphAnswers[task], asMap(v))
		g.asked[task]++
		delete(g.inbox, task)
		if d, _ := asMap(v)["decision"].(string); d == "cancel" || (d == "rejected" && g.kind[task] == "approval") {
			g.nodes[task], g.status = "cancelled", "cancelled"
			return g.run(), nil
		}
		g.nodes[task] = "pending"
	}
	g.status = ""
	s.W.advance(g)
	g.hold = s.W.RunningPolls
	return g.run(), nil
}

// advance moves pending nodes whose deps are completed to lease_requested (or needs_input once).
func (w *World) advance(g *graphSim) {
	if g.status == "cancelled" {
		return
	}
	g.advances++
	done := func(id string) bool { return g.nodes[id] == "completed" }
	for _, t := range g.plan.GetTasks() {
		id := t.GetId()
		if g.nodes[id] == "awaiting_members" {
			ready := true
			for _, d := range t.GetDependsOn() {
				ready = ready && done(d)
			}
			if ready {
				g.nodes[id] = "lease_requested" // every reopened member completed again: re-run the supervisor
			}
			continue
		}
		if g.nodes[id] != "pending" {
			continue
		}
		ready := true
		for _, d := range t.GetDependsOn() {
			ready = ready && done(d)
		}
		if !ready || g.advances < w.HoldUntil[id] {
			continue
		}
		if q, ok := w.NeedsInput[id]; ok && g.asked[id] < max(1, w.NeedsInputTimes[id]) {
			g.nodes[id] = "needs_input"
			g.outcome[id] = q
			g.kind[id] = w.NeedsInputKind[id]
			if w.NeedsInputInbox[id] {
				g.inbox[id] = Inbox{W: w}.add("escalation", "escalation", "task-"+id, "", q, 0).GetInboxItemId()
			}
			continue
		}
		g.nodes[id] = "lease_requested"
	}
	all := true
	interrupted := false
	for _, t := range g.plan.GetTasks() {
		st := g.nodes[t.GetId()]
		all = all && st == "completed"
		if st == "lease_requested" || st == "awaiting_verification" || st == "needs_input" {
			interrupted = true
		}
	}
	switch {
	case all:
		g.status = "completed"
	case interrupted:
		g.status = "interrupted"
	default:
		g.status = "running"
	}
}

func (g *graphSim) run() *aiv1.GraphRun {
	st := g.status
	if g.hold > 0 && st != "cancelled" && st != "failed" {
		st = "running"
	}
	r := &aiv1.GraphRun{ThreadId: g.thread, Status: st}
	if st == "failed" {
		r.InterruptReason = "node crashed"
		if g.failReason != "" {
			r.InterruptReason = g.failReason
		}
	}
	ids := make([]string, 0, len(g.nodes))
	for _, t := range g.plan.GetTasks() {
		ids = append(ids, t.GetId())
	}
	for _, id := range ids {
		n := &aiv1.GraphNodeResult{TaskId: id, Status: g.nodes[id], Outcome: g.outcome[id], EvidenceIds: []string{"ev-" + id}}
		if g.nodes[id] == "needs_input" {
			n.InputKind, n.InboxItemId = g.kind[id], g.inbox[id]
		}
		if g.nodes[id] == "completed" {
			n.HeadCommit = "head-" + id
		}
		r.Nodes = append(r.Nodes, n)
	}
	return r
}

// ============================================================================ Memory

type Memory struct {
	aiv1.UnimplementedMemoryServiceServer
	W *World
}

func (s Memory) Consolidate(_ context.Context, _ *aiv1.ConsolidateRequest) (*aiv1.ConsolidateResponse, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("Consolidate"); err != nil {
		return nil, err
	}
	s.W.Consolidations++
	return &aiv1.ConsolidateResponse{JobId: fmt.Sprintf("job-%d", s.W.Consolidations), Patterns: 1}, nil
}

// ============================================================================ Work

type Work struct {
	platformv1.UnimplementedWorkServiceServer
	W *World
}

func (s Work) TransitionWorkItem(_ context.Context, r *platformv1.WorkItemTransition) (*commonv1.Error, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("TransitionWorkItem"); err != nil {
		return nil, err
	}
	if r.GetActorKind() != "orchestrator" {
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, Message: "actor"}, nil
	}
	s.W.WorkItemTo = append(s.W.WorkItemTo, r.GetTo())
	s.W.WorkItemReasons = append(s.W.WorkItemReasons, r.GetTo()+":"+r.GetReason())
	return &commonv1.Error{}, nil
}

func (s Work) UpsertPlan(_ context.Context, r *platformv1.UpsertPlanRequest) (*structpb.Struct, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	s.W.Upserts++
	if v, ok := r.GetDescriptor_().AsMap()["plan_round"].(float64); ok {
		s.W.PlanRounds = append(s.W.PlanRounds, int(v))
	} else {
		s.W.PlanRounds = append(s.W.PlanRounds, 0)
	}
	ids := map[string]any{}
	if tasks, ok := r.GetDescriptor_().AsMap()["tasks"].([]any); ok {
		for _, t := range tasks {
			id, _ := asMap(t)["id"].(string)
			ids[id] = "task-" + id
		}
	}
	return structpb.NewStruct(map[string]any{"plan_id": "plan-" + r.GetWorkItemId(), "task_ids": ids})
}

// releasing statuses drop the lease (contract requirement on the platform, see README).
var releasing = map[string]bool{"completed": true, "needs_fix": true, "escalated": true, "cancelled": true, "failed": true, "recovering": true}

func (s Work) TransitionTask(_ context.Context, r *platformv1.TaskTransition) (*commonv1.Error, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("TransitionTask"); err != nil {
		return nil, err
	}
	last := s.W.lastGates[r.GetTaskId()]
	passed := last != nil && last.GetAllPassed() && last.GetSummaryHash() == r.GetGateSummaryHash()
	s.W.TaskTransitions = append(s.W.TaskTransitions, TaskTransitionRec{TaskID: r.GetTaskId(), To: r.GetTo(), Actor: r.GetActorKind(), Reason: r.GetReason(), GateHash: r.GetGateSummaryHash(), Token: r.GetFencingToken(), GatesPassedBefore: passed})
	if r.GetTo() == "recovering" && s.W.StaleOnRecover[r.GetTaskId()] {
		delete(s.W.StaleOnRecover, r.GetTaskId())
		delete(s.W.leases, r.GetTaskId())
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_STALE_FENCING_TOKEN, Message: "stale fencing token (lease superseded)"}, nil
	}
	if r.GetTo() == "completed" && s.W.StaleOnComplete[r.GetTaskId()] {
		delete(s.W.StaleOnComplete, r.GetTaskId())
		delete(s.W.leases, r.GetTaskId())
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_STALE_FENCING_TOKEN, Message: "stale fencing token (lease expired)"}, nil
	}
	if r.GetTo() == "completed" && (r.GetActorKind() != "orchestrator" || r.GetGateSummaryHash() == "") {
		return &commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_POLICY_DENY, Message: "completed requires orchestrator + gate summary"}, nil
	}
	if releasing[r.GetTo()] {
		delete(s.W.leases, r.GetTaskId())
	}
	return &commonv1.Error{}, nil
}

func (s Work) ClaimTask(_ context.Context, r *platformv1.ClaimTaskRequest) (*platformv1.ClaimTaskResponse, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("ClaimTask"); err != nil {
		return nil, err
	}
	s.W.Claims++
	now := time.Now()
	ttl := time.Duration(r.GetTtlSec()) * time.Second
	if cur := s.W.leases[r.GetTaskId()]; cur != nil && now.Before(cur.expires) {
		if cur.holder != r.GetHolder() {
			return &platformv1.ClaimTaskResponse{Granted: false}, nil
		}
		cur.expires = now.Add(ttl) // same holder: renew, same token
		return &platformv1.ClaimTaskResponse{Granted: true, FencingToken: cur.token, ExpiresAt: cur.expires.UTC().Format(time.RFC3339Nano)}, nil
	}
	s.W.nextToken++
	l := &lease{holder: r.GetHolder(), token: s.W.nextToken, expires: now.Add(ttl)}
	s.W.leases[r.GetTaskId()] = l
	return &platformv1.ClaimTaskResponse{Granted: true, FencingToken: l.token, ExpiresAt: l.expires.UTC().Format(time.RFC3339Nano)}, nil
}

func (s Work) ValidateFencing(_ context.Context, r *platformv1.ValidateFencingRequest) (*platformv1.ValidateFencingResponse, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	cur := s.W.leases[r.GetTaskId()]
	return &platformv1.ValidateFencingResponse{Valid: cur != nil && cur.token == r.GetFencingToken() && time.Now().Before(cur.expires)}, nil
}

func (s Work) OpenResultPullRequest(_ context.Context, r *platformv1.ResultPullRequestRequest) (*platformv1.ResultPullRequest, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("OpenResultPullRequest"); err != nil {
		return nil, err
	}
	s.W.PullRequestCalls = append(s.W.PullRequestCalls, r)
	if s.W.PullRequestReply != nil {
		return s.W.PullRequestReply, nil
	}
	return &platformv1.ResultPullRequest{Opened: true, Number: 7, Url: "https://github.com/acme/app/pull/7", State: "open", Repo: "acme/app",
		Created: len(s.W.PullRequestCalls) == 1}, nil
}

func (s Work) MergeResultPullRequest(_ context.Context, r *platformv1.MergeResultPullRequestRequest) (*platformv1.MergeResultPullRequestResponse, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("MergeResultPullRequest"); err != nil {
		return nil, err
	}
	s.W.MergeCalls = append(s.W.MergeCalls, r)
	s.W.MergeSeenAt = append([]string{}, s.W.WorkItemTo...)
	if n := len(s.W.MergeReplies); n > 0 {
		i := len(s.W.MergeCalls) - 1
		if i >= n {
			i = n - 1
		}
		return s.W.MergeReplies[i], nil
	}
	return &platformv1.MergeResultPullRequestResponse{Merged: true, Sha: "m3rg3d0000000000000000000000000000000000", MergedAt: "2026-12-02T12:00:00Z", MergeMethod: "squash",
		Number: r.GetNumber(), Repo: r.GetRepo(), Url: "https://github.com/acme/app/pull/7"}, nil
}

func (s Work) PrepareResultPreview(_ context.Context, r *platformv1.ResultPreviewRequest) (*platformv1.ResultPreviewResponse, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("PrepareResultPreview"); err != nil {
		return nil, err
	}
	s.W.PreviewCalls = append(s.W.PreviewCalls, r)
	n := len(s.W.PreviewReplies)
	if n == 0 {
		return &platformv1.ResultPreviewResponse{Reason: "the preview runner is not configured on this platform"}, nil
	}
	i := len(s.W.PreviewCalls) - 1
	if i >= n {
		i = n - 1
	}
	return s.W.PreviewReplies[i], nil
}

// ============================================================================ Evidence

type Evidence struct {
	platformv1.UnimplementedEvidenceServiceServer
	W *World
}

func (s Evidence) Record(_ context.Context, r *platformv1.RecordEvidenceRequest) (*platformv1.EvidenceRef, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("Record"); err != nil {
		return nil, err
	}
	if m := r.GetEvidence().AsMap(); m["kind"] == "spec_replay" {
		s.W.SpecReplayKeys = append(s.W.SpecReplayKeys, fmt.Sprint(m["idempotency_key"]))
	} else if m["kind"] == "discovery_brief" {
		s.W.DiscoveryBriefs = append(s.W.DiscoveryBriefs, m)
	}
	return &platformv1.EvidenceRef{EvidenceId: fmt.Sprintf("ev-%d", len(s.W.Events)+1), EvidenceVersion: 1}, nil
}

func (s Evidence) EvaluateGates(_ context.Context, r *platformv1.GatesRequest) (*platformv1.GatesResult, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("EvaluateGates"); err != nil {
		return nil, err
	}
	gates := r.GetGates()
	res := &platformv1.GatesResult{}
	all := func(st string) {
		for _, g := range gates {
			res.Gates = append(res.Gates, &platformv1.GateResult{Gate: g, Status: st, ProofLevel: commonv1.ProofLevel_PROOF_LEVEL_P3})
		}
	}
	key := r.GetTaskId()
	if key == "" {
		key = "wi:" + strings.Join(gates, ",")
	}
	s.W.GateEvals[key]++
	n := s.W.GateEvals[key]
	switch {
	case r.GetTaskId() == "" && len(gates) == 1 && gates[0] == "G1":
		if s.W.G1Pass {
			all("passed")
			res.AllPassed, res.SummaryHash = true, fmt.Sprintf("g1-%d", n)
		} else {
			all("failed")
		}
	case r.GetTaskId() == "" && len(gates) == 1 && gates[0] == "G0":
		if k := len(s.W.DiscoveryBriefs); k > 0 && s.W.DiscoveryBriefs[k-1]["ready"] != true {
			all("blocked")
			res.Gates[0].Reasons = []string{"BLOCK discovery_brief has no valid pass (blocked:not_passed)", fmt.Sprintf("open discovery gaps: %v", s.W.DiscoveryBriefs[k-1]["gaps"])}
			break
		}
		all("passed")
		res.AllPassed, res.SummaryHash = true, fmt.Sprintf("g0-%d", n)
	case r.GetTaskId() == "" && len(gates) == 1 && gates[0] == "GQ":
		switch {
		case n <= s.W.QAFail:
			all("failed")
			res.Gates[0].Reasons = []string{"FAIL high bug f1 (reset link expires immediately) is open", "qa report: 1/1 task(s) completed"}
		case n <= s.W.QAFail+s.W.QAWait:
			all("blocked")
			res.Gates[0].Reasons = []string{"BLOCK CI pending on aaaaaaaaaaaa: build", "BLOCK pull request approvals missing: 1/2 on #7", "qa report: 1/1 task(s) completed"}
		case s.W.QASignoff && n == s.W.QAFail+s.W.QAWait+1:
			all("blocked")
			res.Gates[0].Reasons = []string{"BLOCK missing approved approval: qa_signoff", "qa report: 1/1 task(s) completed"}
		default:
			all("passed")
			res.Gates[0].Reasons = []string{"qa report: 1/1 task(s) completed"}
			res.AllPassed, res.SummaryHash = true, fmt.Sprintf("gq-%d", n)
		}
	case r.GetTaskId() == "":
		if s.W.ReleasePass {
			all("passed")
			res.AllPassed, res.SummaryHash = true, fmt.Sprintf("rel-%d", n)
		} else {
			all("passed")
			res.Gates[len(res.Gates)-1].Status = "failed"
		}
	case s.W.ProofShortfall[r.GetTaskId()]:
		all("passed")
		waived := false
		for _, it := range s.W.Inbox {
			if it.Action == "waive:G3" && it.TaskID == r.GetTaskId() && s.W.WaiverGranted {
				waived = true
			}
		}
		for _, g := range res.Gates {
			if g.Gate != "G3" {
				continue
			}
			if waived {
				g.Status, g.Reasons = "waived", []string{"BLOCK AC-01 insufficient_proof: proof P2 < required P3", "waiver_approval:ap_waive"}
			} else {
				g.Status, g.Reasons = "blocked", []string{"BLOCK AC-01 insufficient_proof: proof P2 < required P3", "BLOCK AC-02 insufficient_proof: proof P2 < required P3"}
			}
		}
		res.AllPassed, res.SummaryHash = waived, fmt.Sprintf("gs-%s-%d", r.GetTaskId(), n)
	case s.W.GateNotRun[r.GetTaskId()]:
		all("passed")
		for _, g := range res.Gates {
			if g.Gate == "G2" {
				g.Status = "not_run"
			}
		}
		res.AllPassed, res.SummaryHash = true, fmt.Sprintf("gs-%s-%d", r.GetTaskId(), n) // lying platform
	case n <= s.W.GateFailures[r.GetTaskId()]:
		all("passed")
		for _, g := range res.Gates {
			if g.Gate == "G3" || len(res.Gates) == 1 {
				g.Status, g.Reasons = "failed", []string{"AC-02 api_test failed"}
				if s.W.GateFailReason != "" {
					g.Reasons = []string{s.W.GateFailReason}
				}
			}
		}
		res.SummaryHash = fmt.Sprintf("gs-%s-%d", r.GetTaskId(), n)
	default:
		all("passed")
		res.AllPassed, res.SummaryHash = true, fmt.Sprintf("gs-%s-%d", r.GetTaskId(), n)
	}
	if r.GetTaskId() != "" {
		s.W.lastGates[r.GetTaskId()] = res
	}
	return res, nil
}

// ============================================================================ Inbox

type Inbox struct {
	platformv1.UnimplementedInboxServiceServer
	W *World
}

func (s Inbox) add(kind, action, task, wi, text string, se commonv1.SideEffectClass) *platformv1.InboxItemRef {
	s.W.inboxSeq++
	id := fmt.Sprintf("inbox-%d", s.W.inboxSeq)
	s.W.Inbox = append(s.W.Inbox, &InboxRec{ID: id, Kind: kind, Action: action, TaskID: task, WorkItemID: wi, Text: text, SideEffect: se})
	return &platformv1.InboxItemRef{InboxItemId: id}
}

func (s Inbox) Ask(_ context.Context, r *platformv1.AskRequest) (*platformv1.InboxItemRef, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("Ask"); err != nil {
		return nil, err
	}
	return s.add("question", "", r.GetTaskId(), "", r.GetQuestion(), 0), nil
}

func (s Inbox) RequestApproval(_ context.Context, r *platformv1.ApprovalRequest) (*platformv1.InboxItemRef, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	if err := s.W.fail("RequestApproval"); err != nil {
		return nil, err
	}
	ref := s.add("approval", r.GetAction(), r.GetTaskId(), r.GetWorkItemId(), "", r.GetSideEffectClass())
	s.W.Inbox[len(s.W.Inbox)-1].Package = r.GetPackage().AsMap()
	return ref, nil
}

func (s Inbox) Escalate(_ context.Context, r *platformv1.EscalateRequest) (*platformv1.InboxItemRef, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	s.W.Escalations = append(s.W.Escalations, r)
	return s.add("escalation", "escalation", r.GetTaskId(), "", r.GetReason(), 0), nil
}

// Questions returns the open question inbox items in creation order.
func (w *World) Questions() []InboxRec {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []InboxRec
	for _, i := range w.Inbox {
		if i.Kind == "question" {
			out = append(out, *i)
		}
	}
	return out
}

// ============================================================================ Events

type Events struct {
	platformv1.UnimplementedEventServiceServer
	W *World
}

func (s Events) Append(_ context.Context, e *commonv1.EventEnvelope) (*commonv1.EventEnvelope, error) {
	s.W.mu.Lock()
	defer s.W.mu.Unlock()
	s.W.Events = append(s.W.Events, e.GetEventType())
	if s.W.EventPayloads == nil {
		s.W.EventPayloads = map[string][]map[string]any{}
	}
	s.W.EventPayloads[e.GetEventType()] = append(s.W.EventPayloads[e.GetEventType()], e.GetPayload().AsMap())
	return e, nil
}

// LastEvent returns the payload of the last event of that type (nil when none).
func (w *World) LastEvent(t string) map[string]any {
	w.mu.Lock()
	defer w.mu.Unlock()
	if ps := w.EventPayloads[t]; len(ps) > 0 {
		return ps[len(ps)-1]
	}
	return nil
}

// HasEvent reports whether an event type was appended.
func (w *World) HasEvent(t string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, e := range w.Events {
		if e == t {
			return true
		}
	}
	return false
}

// ---- helpers ----------------------------------------------------------------------------------------------

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func toFloat(v any) float64 {
	f, _ := v.(float64)
	return f
}

// SortedKeys is a test helper.
func SortedKeys(m map[string]int) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
