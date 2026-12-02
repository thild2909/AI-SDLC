package workflows

// ProjectLifecycle — the project-level Master Orchestrator of "Human as Requester" (docs/modules/project-orchestrator.md).
//
//	intake → discovery / clarification (blocking business questions only, bounded rounds) → PRD draft → PRD
//	confirmation (business_critical, once) → backlog: features → stories (requester mode: accepted by policy; else
//	human) → estimate → delivery loop (stories scheduled by priority + dependencies under a WIP limit through the
//	platform intake; per-story outcome handling: bounded automatic rework, then escalation; dependency dead ends →
//	escalation) → project acceptance (rule over the backlog) → release (production = the requester's deployment
//	approval) → monitoring hookup → delivery package + notification.
//
// Stop conditions: requester cancel, token / USD budget, wall-clock deadline, max scheduler rounds (each asks the
// requester to extend or stop: business_critical/financial), PRD rejected, unanswered confirmations.
//
// The platform owns every durable effect (ProjectRunService.Step, idempotent): this workflow never edits work items
// directly, and it does not touch WorkItemLifecycle — the stories run their own lifecycle, the project observes them
// through the `stories` step. New behaviour of an existing history must be guarded by workflow.GetVersion.

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

type prjSignal struct {
	Name     string
	P        model.SignalPayload
	Consumed bool
}

type project struct {
	in           model.ProjectInput
	opt          model.ProjectOptions
	budget       model.ProjectBudget
	phase        string
	status       string
	reason       string
	pending      []string
	rounds       int
	clarify      int
	prdConfirmed bool
	stories      map[string]*model.ProjectStoryState
	order        []string
	signals      []*prjSignal
	ignored      []model.IgnoredSignalNote
	openInbox    []string
	cancelled    bool
	cancelBy     string
	cancelWhy    string
	stopWhy      string // the requester chose to stop from an escalation
	usageTokens  int64
	usageUSD     float64
	budgetAsks   int
	releaseID    string
	escalations  map[string]string // inbox item → story id ("" = project-level)
	questions    int
}

// statuses of a story that count as delivered for the project (T2+ stories wait in `releasing` for the project release)
func delivered(status string) bool { return status == "done" || status == "releasing" }

func storyDead(status string) bool {
	return status == "cancelled" || status == "rejected"
}

// ProjectLifecycle is the workflow function (registered as model.ProjectWorkflowName).
func ProjectLifecycle(ctx workflow.Context, in model.ProjectInput) (model.ProjectResult, error) {
	p := &project{in: in, opt: in.Options.WithDefaults(), budget: in.Budget.WithDefaults(), phase: model.PrjPhaseIntake, status: model.PrjStatusRunning,
		stories: map[string]*model.ProjectStoryState{}, escalations: map[string]string{}}
	if err := workflow.SetQueryHandler(ctx, model.QueryDescribe, func() (model.ProjectDescribe, error) { return p.describe(), nil }); err != nil {
		return model.ProjectResult{}, err
	}
	for _, name := range model.PublicSignals {
		name := name
		ch := workflow.GetSignalChannel(ctx, name)
		workflow.Go(ctx, func(gctx workflow.Context) {
			for {
				var sp model.SignalPayload
				ch.Receive(gctx, &sp)
				p.onSignal(name, sp)
			}
		})
	}

	err := p.run(ctx)
	status, reason := model.StatusDone, ""
	if err != nil {
		if t, ok := asTerminal(err); ok {
			status, reason = t.status, t.reason
		} else {
			status, reason = model.StatusFailed, err.Error()
		}
	}
	p.reason = reason
	finish := status
	switch status {
	case model.StatusDone, model.StatusCancelled, model.StatusFailed, model.PrjStatusStopped:
	default:
		finish = model.PrjStatusStopped
	}
	p.status = finish
	if finish != model.StatusDone {
		p.phase = finish
	}
	// the run is settled even when the workflow itself was cancelled
	fctx, cancel := workflow.NewDisconnectedContext(ctx)
	defer cancel()
	_, _ = p.step(bestEffortCtx(fctx), "finish", map[string]any{"status": finish, "reason": reason})
	res := model.ProjectResult{Status: finish, Phase: p.phase, Reason: reason, ReleaseID: p.releaseID}
	for _, s := range p.stories {
		res.Stories++
		if delivered(s.Status) {
			res.Delivered++
		}
	}
	return res, nil
}

func (p *project) describe() model.ProjectDescribe {
	d := model.ProjectDescribe{Phase: p.phase, Status: p.status, PendingSignals: append([]string{}, p.pending...), Mode: p.in.Mode, Rounds: p.rounds, ClarifyRounds: p.clarify,
		PRDConfirmed: p.prdConfirmed, OpenInboxItems: append([]string{}, p.openInbox...), Reason: p.reason, UsageTokens: p.usageTokens, UsageUSD: p.usageUSD}
	for _, id := range p.order {
		d.Stories = append(d.Stories, *p.stories[id])
	}
	return d
}

func (p *project) onSignal(name string, sp model.SignalPayload) {
	if name == model.SignalCancel {
		p.cancelled, p.cancelBy, p.cancelWhy = true, sp.Actor, sp.Str("reason")
		return
	}
	if !humanActor(sp.Actor) {
		p.ignored = append(p.ignored, model.IgnoredSignalNote{Name: name, Actor: sp.Actor, Reason: "answers and decisions require a human (or policy) actor"})
		return
	}
	p.signals = append(p.signals, &prjSignal{Name: name, P: sp})
}

func (p *project) find(inboxID string) *prjSignal {
	for _, s := range p.signals {
		if s.Consumed || inboxID == "" {
			continue
		}
		if s.P.Str("inbox_item_id") == inboxID || s.P.Str("escalated_inbox_item_id") == inboxID {
			return s
		}
	}
	return nil
}

func (p *project) closeInbox(id string) {
	out := p.openInbox[:0]
	for _, x := range p.openInbox {
		if x != id {
			out = append(out, x)
		}
	}
	p.openInbox = out
}

func (p *project) checkCancel() error {
	if p.stopWhy != "" {
		return stop(model.PrjStatusStopped, "%s", p.stopWhy)
	}
	if p.cancelled {
		by := p.cancelBy
		if by == "" {
			by = "the requester"
		}
		return stop(model.StatusCancelled, "cancelled by %s: %s", by, p.cancelWhy)
	}
	return nil
}

// ------------------------------------------------------------------------------------------------ platform calls

func (p *project) step(ctx workflow.Context, step string, input map[string]any) (map[string]any, error) {
	var out map[string]any
	err := workflow.ExecuteActivity(ctx, a.ProjectStep, model.ProjectStepIn{Scope: p.in.Scope, RunID: p.in.RunID, Step: step, Input: input}).Get(ctx, &out)
	if out == nil {
		out = map[string]any{}
	}
	return out, err
}

// setPhase records the phase (+ run status) on the platform run; best effort for the timeline.
func (p *project) setPhase(ctx workflow.Context, phase, status, note string, detail map[string]any) {
	if phase == p.phase && status == p.status && note == "" && detail == nil {
		return
	}
	p.phase, p.status = phase, status
	in := map[string]any{"phase": phase, "status": status}
	if note != "" {
		in["note"] = note
	}
	if detail != nil {
		in["detail"] = detail
	}
	if _, err := p.step(bestEffortCtx(ctx), "phase", in); err != nil {
		workflow.GetLogger(ctx).Warn("project phase update failed", "phase", phase, "error", err)
	}
}

// decision appends a policy decision to the platform decision log (best effort).
func (p *project) decision(ctx workflow.Context, d map[string]any) {
	if _, err := p.step(bestEffortCtx(ctx), "decision", d); err != nil {
		workflow.GetLogger(ctx).Warn("decision log failed", "error", err)
	}
}

type classified struct {
	DecisionClass string `json:"decisionClass"`
	Subtype       string `json:"subtype"`
	Rule          string `json:"rule"`
	Reversible    bool   `json:"reversible"`
	NeedsHuman    bool   `json:"needsHuman"`
	Reason        string `json:"reason"`
}

// classify asks the platform autonomy policy whether a project-level action needs the requester (and logs it).
func (p *project) classify(ctx workflow.Context, action string, evidence map[string]any) (classified, error) {
	out, err := p.step(platformCtx(ctx), "classify", map[string]any{"action": action, "evidence": evidence})
	if err != nil {
		return classified{NeedsHuman: true, Rule: "policy_unavailable_fail_closed"}, err
	}
	var c classified
	decode(out, &c)
	return c, nil
}

func (p *project) requestApproval(ctx workflow.Context, action string, se domain.SideEffect, pkg map[string]any) (string, error) {
	var inbox string
	err := workflow.ExecuteActivity(platformCtx(ctx), a.RequestApproval, model.ApprovalIn{
		Scope: p.in.Scope, WorkItemID: p.in.EpicWorkItemID, Action: action, SideEffect: se, Package: pkg, SLAMinutes: 24 * 60,
	}).Get(ctx, &inbox)
	if err == nil && inbox != "" {
		p.openInbox = append(p.openInbox, inbox)
	}
	return inbox, err
}

func (p *project) escalate(ctx workflow.Context, reason string, diagnosis map[string]any) string {
	var id string
	if err := workflow.ExecuteActivity(bestEffortCtx(ctx), a.Escalate, model.EscalateIn{Scope: p.in.Scope, TaskID: p.in.EpicWorkItemID, Reason: reason, Diagnosis: diagnosis}).Get(ctx, &id); err != nil {
		workflow.GetLogger(ctx).Warn("project escalation failed", "error", err)
		return ""
	}
	if id != "" {
		p.openInbox = append(p.openInbox, id)
	}
	return id
}

// awaitDecision waits for the signal answering an Inbox item. ok=false on timeout.
func (p *project) awaitDecision(ctx workflow.Context, signal, inboxID string, timeout time.Duration) (model.SignalPayload, bool, error) {
	p.pending = []string{signal}
	defer func() { p.pending = nil }()
	ok, err := workflow.AwaitWithTimeout(ctx, timeout, func() bool { return p.cancelled || p.find(inboxID) != nil })
	if err != nil {
		return model.SignalPayload{}, false, err
	}
	if err := p.checkCancel(); err != nil {
		return model.SignalPayload{}, false, err
	}
	if !ok {
		return model.SignalPayload{}, false, nil
	}
	s := p.find(inboxID)
	s.Consumed = true
	p.closeInbox(inboxID)
	return s.P, true, nil
}

func decode(m map[string]any, out any) {
	b, err := json.Marshal(m)
	if err == nil {
		_ = json.Unmarshal(b, out)
	}
}

func prdAICtx(ctx workflow.Context) workflow.Context { return aiCtx(ctx) }

// ------------------------------------------------------------------------------------------------ phases

func (p *project) run(ctx workflow.Context) error {
	p.setPhase(ctx, model.PrjPhaseIntake, model.PrjStatusRunning, "", map[string]any{"workflowStarted": true})
	answered, err := p.discover(ctx)
	if err != nil {
		return err
	}
	if err := p.confirmPRD(ctx, answered); err != nil {
		return err
	}
	if err := p.buildBacklog(ctx); err != nil {
		return err
	}
	p.setPhase(ctx, model.PrjPhaseEstimating, model.PrjStatusRunning, "", nil)
	if _, err := p.step(platformCtx(ctx), "estimate", nil); err != nil {
		workflow.GetLogger(ctx).Warn("estimate failed (scheduling continues)", "error", err)
	}
	if err := p.deliver(ctx); err != nil {
		return err
	}
	if err := p.accept(ctx); err != nil {
		return err
	}
	if err := p.release(ctx); err != nil {
		return err
	}
	p.setPhase(ctx, model.PrjPhaseMonitoring, model.PrjStatusRunning, "", map[string]any{"monitoring": map[string]any{"hooked": true, "release": p.releaseID, "note": "project environments are watched by the monitoring module (incidents → Inbox)"}})
	pkg := map[string]any{"rounds": p.rounds, "clarifyRounds": p.clarify, "questionsAsked": p.questions, "budgetExtensions": p.budgetAsks,
		"summary": fmt.Sprintf("%s: %d of %d stories delivered", p.in.Title, p.countDelivered(), len(p.stories))}
	if _, err := p.step(platformCtx(ctx), "deliver", map[string]any{"package": pkg}); err != nil {
		return err
	}
	p.emit(ctx, "project.delivery_ready", map[string]any{"run_id": p.in.RunID, "title": p.in.Title, "delivered": p.countDelivered(), "stories": len(p.stories)})
	p.setPhase(ctx, model.PrjPhaseDelivered, model.StatusDone, "delivery package ready", nil)
	return nil
}

func (p *project) emit(ctx workflow.Context, typ string, payload map[string]any) {
	_ = workflow.ExecuteActivity(bestEffortCtx(ctx), a.EmitEvent, model.EventIn{TenantID: p.in.Scope.TenantID, ProjectID: p.in.Scope.ProjectID, WorkItemID: p.in.EpicWorkItemID,
		Type: typ, Payload: payload, IdempotencyKey: typ + ":" + p.in.RunID, CorrelationID: p.in.RunID}).Get(ctx, nil)
}

func (p *project) countDelivered() int {
	n := 0
	for _, s := range p.stories {
		if delivered(s.Status) {
			n++
		}
	}
	return n
}

// discover: discovery brief, then bounded clarification rounds asking only blocking questions (business ones stay
// with the requester; in requester mode the platform autopilot answers technical ones by policy).
func (p *project) discover(ctx workflow.Context) ([]model.QA, error) {
	var answered []model.QA
	p.setPhase(ctx, model.PrjPhaseDiscovery, model.PrjStatusRunning, "", nil)
	base := model.ClarifyIn{Scope: p.in.Scope, WorkItemID: p.in.EpicWorkItemID, Request: p.in.Request, Tier: domain.T2}
	var brief model.DiscoverOut
	if err := workflow.ExecuteActivity(aiCtx(ctx), a.Discover, base).Get(ctx, &brief); err != nil {
		workflow.GetLogger(ctx).Warn("project discovery failed (clarification continues)", "error", err)
	} else {
		p.setPhase(ctx, model.PrjPhaseDiscovery, model.PrjStatusRunning, "", map[string]any{"discovery": map[string]any{"ready": brief.Ready, "gaps": brief.Gaps, "phase": brief.Phase}})
		// the epic's full discovery brief is a deliverable (prj-deliverables); the PRD confirmation is its sign-off
		p.recordDeliverable(ctx, deliverableDiscoveryBrief, 1, deliverableApproved, "product", briefDeliverable{DiscoverOut: brief, Round: 1, Tier: string(domain.T2)})
	}
	for p.clarify < p.opt.MaxClarifyRounds {
		if err := p.checkCancel(); err != nil {
			return nil, err
		}
		p.clarify++
		p.setPhase(ctx, model.PrjPhaseClarifying, model.PrjStatusRunning, "", nil)
		in := base
		in.Answered = answered
		var out model.ClarifyOut
		if err := workflow.ExecuteActivity(aiCtx(ctx), a.Clarify, in).Get(ctx, &out); err != nil {
			return nil, err
		}
		var blocking []model.Question
		for _, q := range out.Questions {
			if q.Blocking && len(blocking) < p.opt.MaxQuestions {
				blocking = append(blocking, q)
			} else {
				// non-blocking: assume the recommended option (recorded so the PRD shows the assumption)
				answered = append(answered, model.QA{QuestionID: q.QuestionID, Question: q.Text, Answer: assumption(q)})
			}
		}
		if out.ReadyForSpec || len(blocking) == 0 {
			break
		}
		var asked []model.AskedQuestion
		if err := workflow.ExecuteActivity(platformCtx(ctx), a.AskQuestions, model.AskIn{Scope: p.in.Scope, WorkItemID: p.in.EpicWorkItemID, Questions: blocking, SLAMinutes: 24 * 60}).Get(ctx, &asked); err != nil {
			return nil, err
		}
		p.questions += len(asked)
		for _, q := range asked {
			p.openInbox = append(p.openInbox, q.InboxItemID)
		}
		p.setPhase(ctx, model.PrjPhaseAwaitRequester, model.PrjStatusWaitingUser, fmt.Sprintf("%d question(s) for the requester", len(asked)), nil)
		for _, q := range asked {
			sp, ok, err := p.awaitDecision(ctx, model.SignalAnswer, q.InboxItemID, p.opt.AnswerTimeout)
			if err != nil {
				return nil, err
			}
			ans := sp.Str("answer")
			if !ok || ans == "" {
				ans = assumption(q.Question)
				p.closeInbox(q.InboxItemID)
				p.decision(ctx, map[string]any{"action": "project.question:" + q.Question.QuestionID, "decisionClass": "reversible_technical", "rule": "answer_timeout_assumed_recommended",
					"outcome": "auto_answered", "reversible": true, "inboxItemId": q.InboxItemID, "reason": "no answer before the timeout: the recommended option is assumed (changeable later)"})
			}
			answered = append(answered, model.QA{QuestionID: q.Question.QuestionID, Question: q.Question.Text, Answer: ans})
		}
	}
	return answered, nil
}

func assumption(q model.Question) string {
	if q.Recommended != "" {
		return "assumed: " + q.Recommended
	}
	if len(q.Options) > 0 {
		return "assumed: " + q.Options[0]
	}
	return "assumed: use the most common industry practice"
}

// confirmPRD drafts the PRD and asks the requester to confirm it once (business_critical / requirements & scope).
func (p *project) confirmPRD(ctx workflow.Context, answered []model.QA) error {
	for rev := 0; ; rev++ {
		if err := p.checkCancel(); err != nil {
			return err
		}
		p.setPhase(ctx, model.PrjPhasePRD, model.PrjStatusRunning, "", nil)
		var spec model.Spec
		if err := workflow.ExecuteActivity(prdAICtx(ctx), a.DraftSpec, model.DraftSpecIn{Scope: p.in.Scope, WorkItemID: p.in.EpicWorkItemID, Request: p.in.Request, Answered: answered,
			Tier: domain.T2, SpecID: "PRD-" + p.in.EpicWorkItemID, Version: int32(rev + 1)}).Get(ctx, &spec); err != nil {
			return err
		}
		var specMap map[string]any
		b, _ := json.Marshal(spec)
		_ = json.Unmarshal(b, &specMap)
		if _, err := p.step(platformCtx(ctx), "record_prd", map[string]any{"spec": specMap}); err != nil {
			return err
		}
		prd := prdDeliverable{Spec: spec, Title: p.in.Title, Request: p.in.Request, Mode: p.in.Mode, Answered: append([]model.QA{}, answered...), Assumptions: assumptionsOf(answered)}
		p.recordDeliverable(ctx, deliverablePRD, int(spec.Version), deliverableDraft, "product", prd)
		c, _ := p.classify(ctx, model.ProjectActionPRD, map[string]any{"spec_id": spec.SpecID, "version": spec.Version, "requirements": len(spec.Requirements), "acceptance": len(spec.Acceptance)})
		reqs := make([]string, 0, len(spec.Requirements))
		for _, r := range spec.Requirements {
			reqs = append(reqs, fmt.Sprintf("%s [%s] %s", r.ID, r.Kind, r.Text))
		}
		acs := make([]string, 0, len(spec.Acceptance))
		for _, ac := range spec.Acceptance {
			acs = append(acs, ac.ID+": "+ac.Stmt)
		}
		inbox, err := p.requestApproval(ctx, model.ProjectActionPRD+":"+p.in.EpicWorkItemID, "SE2", map[string]any{
			"kind": "prd_confirmation", "title": p.in.Title, "request": p.in.Request, "mode": p.in.Mode, "goal": spec.Goal, "requirements": reqs, "acceptance": acs,
			"non_goals": spec.NonGoals, "constraints": spec.Constraints, "assumptions": assumptionsOf(answered), "decision_class": c.DecisionClass, "subtype": c.Subtype, "rule": c.Rule,
			// the requester confirms the whole PRD: business rules, behaviours and open questions too, plus the typed spec
			"rules": spec.Rules, "behaviors": spec.Behaviors, "open_questions": spec.OpenQuestions, "spec": specMap,
			"note":    "Confirm the product scope once: in requester mode every story inside this scope proceeds without asking you again; only business-critical decisions come back to you.",
			"version": spec.Version,
		})
		if err != nil {
			return err
		}
		p.recordDeliverable(ctx, deliverablePRD, int(spec.Version), deliverableInReview, "product", prd)
		p.setPhase(ctx, model.PrjPhaseAwaitPRD, model.PrjStatusWaitingUser, "PRD waiting for the requester's confirmation", nil)
		sp, ok, err := p.awaitDecision(ctx, model.SignalApprovalDecided, inbox, p.opt.ApprovalTimeout)
		if err != nil {
			return err
		}
		if !ok {
			return stop(model.PrjStatusStopped, "the PRD was not confirmed within %s", p.opt.ApprovalTimeout)
		}
		switch d := sp.Decision(); d {
		case "approved":
			if _, err := p.step(platformCtx(ctx), "confirm_prd", map[string]any{"by": sp.Actor, "inboxItemId": inbox}); err != nil {
				return err
			}
			p.prdConfirmed = true
			p.recordDeliverable(ctx, deliverablePRD, int(spec.Version), deliverableApproved, "product", prd)
			return nil
		case "changes_requested", "rejected":
			comment := strings.TrimSpace(sp.Str("comment"))
			if d == "rejected" && comment == "" {
				return stop(model.StatusRejected, "the requester rejected the PRD")
			}
			if rev+1 >= p.opt.MaxPRDRevisions+1 {
				return stop(model.PrjStatusStopped, "the PRD was not confirmed after %d revision(s)", p.opt.MaxPRDRevisions)
			}
			answered = append(answered, model.QA{QuestionID: fmt.Sprintf("prd-feedback-%d", rev+1), Question: "Requester feedback on the PRD draft", Answer: comment})
		default:
			return stop(model.StatusRejected, "the requester did not confirm the PRD (%s)", d)
		}
	}
}

func assumptionsOf(qa []model.QA) []string {
	var out []string
	for _, x := range qa {
		if strings.HasPrefix(x.Answer, "assumed: ") {
			out = append(out, x.Question+" → "+strings.TrimPrefix(x.Answer, "assumed: "))
		}
	}
	return out
}

type proposal struct {
	ProposalID string `json:"proposalId"`
	Items      []struct {
		Ref      string `json:"ref"`
		Title    string `json:"title"`
		Priority string `json:"priority"`
	} `json:"items"`
	WorkItemID string `json:"-"`
}

type created struct {
	Created []struct {
		Ref        string `json:"ref"`
		WorkItemID string `json:"workItemId"`
	} `json:"created"`
}

// buildBacklog: epic → features → stories through the Product Agent's decomposition; accepted by policy in requester
// mode (reversible: the backlog stays editable) or by the requester (supervised).
func (p *project) buildBacklog(ctx workflow.Context) error {
	p.setPhase(ctx, model.PrjPhaseDecomposing, model.PrjStatusRunning, "", nil)
	features, err := p.decomposeLevel(ctx, []string{p.in.EpicWorkItemID}, "feature", p.opt.MaxFeatures, "features")
	if err != nil {
		return err
	}
	if len(features) == 0 {
		return stop(model.StatusFailed, "the PRD produced no feature")
	}
	stories, err := p.decomposeLevel(ctx, features, "story", p.opt.MaxStories, "stories")
	if err != nil {
		return err
	}
	if len(stories) == 0 {
		return stop(model.StatusFailed, "the features produced no story")
	}
	return nil
}

func (p *project) decomposeLevel(ctx workflow.Context, parents []string, level string, max int, label string) ([]string, error) {
	var props []proposal
	total := 0
	for _, parent := range parents {
		if err := p.checkCancel(); err != nil {
			return nil, err
		}
		out, err := p.step(aiCtx(ctx), "decompose", map[string]any{"workItemId": parent, "childLevel": level, "maxItems": max})
		if err != nil {
			return nil, err
		}
		var pr proposal
		decode(out, &pr)
		pr.WorkItemID = parent
		total += len(pr.Items)
		props = append(props, pr)
	}
	titles := []string{}
	for _, pr := range props {
		for _, it := range pr.Items {
			titles = append(titles, fmt.Sprintf("[%s] %s", it.Priority, it.Title))
		}
	}
	c, _ := p.classify(ctx, model.ProjectActionBacklog, map[string]any{"level": level, "items": total, "parents": len(parents)})
	if c.NeedsHuman {
		inbox, err := p.requestApproval(ctx, model.ProjectActionBacklog+":"+p.in.EpicWorkItemID+":"+level, "SE1", map[string]any{
			"kind": "backlog_acceptance", "level": level, "items": titles, "count": total, "decision_class": c.DecisionClass, "rule": c.Rule,
			"note": fmt.Sprintf("Accept the proposed %s (won't-have items are never created). Request changes to re-propose.", label),
		})
		if err != nil {
			return nil, err
		}
		p.setPhase(ctx, model.PrjPhaseAwaitBacklog, model.PrjStatusWaitingUser, fmt.Sprintf("%d %s waiting for acceptance", total, label), nil)
		sp, ok, err := p.awaitDecision(ctx, model.SignalApprovalDecided, inbox, p.opt.ApprovalTimeout)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, stop(model.PrjStatusStopped, "the %s were not accepted within %s", label, p.opt.ApprovalTimeout)
		}
		if sp.Decision() != "approved" {
			return nil, stop(model.StatusRejected, "the requester did not accept the %s: %s", label, sp.Str("comment"))
		}
		p.setPhase(ctx, model.PrjPhaseDecomposing, model.PrjStatusRunning, "", nil)
	}
	var ids []string
	for _, pr := range props {
		out, err := p.step(platformCtx(ctx), "accept", map[string]any{"workItemId": pr.WorkItemID, "proposalId": pr.ProposalID})
		if err != nil {
			return nil, err
		}
		var cr created
		decode(out, &cr)
		for _, x := range cr.Created {
			ids = append(ids, x.WorkItemID)
		}
	}
	return ids, nil
}

type storiesOut struct {
	Stories []model.ProjectStory `json:"stories"`
	Usage   struct {
		Tokens int64   `json:"tokens"`
		USD    float64 `json:"usd"`
	} `json:"usage"`
}

var priorityRank = map[string]int{"must": 0, "should": 1, "could": 2, "": 1}

// deliver: the scheduler loop. Stories are submitted by priority (must → should → could; won't never) once their
// dependencies are delivered, never more than the WIP limit in flight; finished-but-unsuccessful stories get bounded
// automatic rework with feedback, then an escalation to the requester (skip / stop).
func (p *project) deliver(ctx workflow.Context) error {
	p.setPhase(ctx, model.PrjPhaseDelivering, model.PrjStatusRunning, "", nil)
	includeShould := p.budget.IncludeShould == nil || *p.budget.IncludeShould
	deadlockEscalated := ""
	for {
		if err := p.checkCancel(); err != nil {
			return err
		}
		p.rounds++
		if err := p.checkBudget(ctx); err != nil {
			return err
		}
		raw, err := p.step(platformCtx(ctx), "stories", nil)
		if err != nil {
			return err
		}
		var so storiesOut
		decode(raw, &so)
		p.usageTokens, p.usageUSD = so.Usage.Tokens, so.Usage.USD
		byID := map[string]model.ProjectStory{}
		for _, s := range so.Stories {
			if s.Level != "story" {
				continue
			}
			byID[s.WorkItemID] = s
			st := p.stories[s.WorkItemID]
			if st == nil {
				st = &model.ProjectStoryState{WorkItemID: s.WorkItemID, Title: s.Title, Priority: s.Priority}
				p.stories[s.WorkItemID] = st
				p.order = append(p.order, s.WorkItemID)
			}
			st.Status = s.Status
			if s.Orchestration == "submitted" || s.Orchestration == "held_dependencies" {
				st.Submitted = true
			}
		}
		p.handleEscalationAnswers(ctx)

		// outcomes of the stories in flight
		for _, id := range p.order {
			st, s := p.stories[id], byID[id]
			if st.Skipped || delivered(st.Status) || !st.Submitted {
				continue
			}
			failedRun := (s.Status == "in_progress" && s.WorkflowStatus != "" && s.WorkflowStatus != model.StatusRunning) || s.Status == "rolled_back"
			switch {
			case failedRun && st.Reworks < p.budget.MaxReworkPerStory && !st.Escalated:
				st.Reworks++
				fb := fmt.Sprintf("Automatic rework %d/%d by the project orchestrator: the story's lifecycle ended '%s' (status %s). Address the reviewers' change requests and the failed checks, then deliver again within the confirmed PRD scope.",
					st.Reworks, p.budget.MaxReworkPerStory, s.WorkflowStatus, s.Status)
				if _, err := p.step(platformCtx(ctx), "rework", map[string]any{"workItemId": id, "feedback": fb}); err != nil {
					workflow.GetLogger(ctx).Warn("automatic rework failed", "story", id, "error", err)
					st.Note = "rework failed: " + err.Error()
					continue
				}
				p.decision(ctx, map[string]any{"action": "story.rework:" + id, "workItemId": id, "decisionClass": "reversible_technical", "rule": "bounded_automatic_rework",
					"outcome": "auto_resolved", "reversible": true, "reason": fb, "evidence": map[string]any{"workflowStatus": s.WorkflowStatus, "round": st.Reworks}})
			case (failedRun || storyDead(s.Status)) && !st.Escalated:
				st.Escalated = true
				why := fmt.Sprintf("Story %s (%s) could not be delivered: status %s, lifecycle %s, after %d automatic rework(s).", id, st.Title, s.Status, s.WorkflowStatus, st.Reworks)
				inbox := p.escalate(ctx, why, map[string]any{"options": []string{"skip", "retry", "cancel"}, "recommended": "skip", "story": id, "kind": "story_outcome",
					"help": "approve = go on without this story (or retry when it can be reworked), reject = stop the project"})
				if inbox != "" {
					p.escalations[inbox] = id
				}
				p.decision(ctx, map[string]any{"action": "story.escalation:" + id, "workItemId": id, "decisionClass": "business_critical", "subtype": "requirements", "rule": "rework_budget_exhausted",
					"outcome": "asked_user", "reversible": true, "inboxItemId": inbox, "reason": why})
			}
		}

		// scheduling
		inflight := 0
		for _, id := range p.order {
			st := p.stories[id]
			if st.Submitted && !st.Skipped && !delivered(st.Status) && !storyDead(st.Status) {
				inflight++
			}
		}
		cands := []string{}
		for _, id := range p.order {
			st := p.stories[id]
			if st.Submitted || st.Skipped || !p.scheduled(st, includeShould) || delivered(st.Status) || storyDead(st.Status) {
				continue
			}
			ready := true
			for _, dep := range byID[id].DependsOn {
				if d, ok := p.stories[dep]; ok && !delivered(d.Status) {
					ready = false
				}
			}
			if ready {
				cands = append(cands, id)
			}
		}
		sort.SliceStable(cands, func(i, j int) bool {
			return priorityRank[p.stories[cands[i]].Priority] < priorityRank[p.stories[cands[j]].Priority]
		})
		for _, id := range cands {
			if inflight >= p.budget.WipLimit {
				break
			}
			out, err := p.step(platformCtx(ctx), "submit", map[string]any{"workItemId": id})
			if err != nil {
				return err
			}
			o, _ := out["orchestration"].(string)
			if o == "submitted" || o == "held_dependencies" {
				p.stories[id].Submitted = true
				inflight++
			} else {
				p.stories[id].Note = fmt.Sprintf("submit: %s %v", o, out["error"])
			}
		}

		// completion / dead ends
		remaining, blocked := 0, []string{}
		for _, id := range p.order {
			st := p.stories[id]
			if !p.scheduled(st, includeShould) || st.Skipped || delivered(st.Status) {
				continue
			}
			remaining++
			if !st.Submitted || storyDead(st.Status) {
				blocked = append(blocked, id)
			}
		}
		if remaining == 0 {
			return nil
		}
		if inflight == 0 && len(blocked) == remaining && p.openEscalations() == 0 {
			key := strings.Join(blocked, ",")
			if key != deadlockEscalated {
				deadlockEscalated = key
				why := fmt.Sprintf("%d stor(ies) cannot start: their dependencies were not delivered (%s).", len(blocked), key)
				inbox := p.escalate(ctx, why, map[string]any{"options": []string{"skip", "cancel"}, "recommended": "skip", "kind": "dependency_deadlock", "stories": blocked,
					"help": "approve = re-plan without these stories, reject = stop the project"})
				if inbox != "" {
					p.escalations[inbox] = "deps:" + key
				}
				p.decision(ctx, map[string]any{"action": "project.replan", "decisionClass": "business_critical", "subtype": "requirements", "rule": "dependency_deadlock",
					"outcome": "asked_user", "reversible": true, "inboxItemId": inbox, "reason": why})
			}
		}
		status := model.PrjStatusRunning
		phase := model.PrjPhaseDelivering
		if p.openEscalations() > 0 {
			status, phase = model.PrjStatusWaitingUser, model.PrjPhaseAwaitRequester
		}
		p.setPhase(ctx, phase, status, "", nil)
		if p.stopWhy != "" {
			continue
		}
		if _, err := workflow.AwaitWithTimeout(ctx, p.opt.PollInterval, func() bool { return p.cancelled || p.answeredEscalation() }); err != nil {
			return err
		}
	}
}

func (p *project) scheduled(st *model.ProjectStoryState, includeShould bool) bool {
	switch st.Priority {
	case "wont":
		return false
	case "should", "could":
		return includeShould
	}
	return true
}

func (p *project) openEscalations() int { return len(p.escalations) }

func (p *project) answeredEscalation() bool {
	for id := range p.escalations {
		if p.find(id) != nil {
			return true
		}
	}
	return false
}

// handleEscalationAnswers applies the requester's decisions on story / dependency escalations.
func (p *project) handleEscalationAnswers(ctx workflow.Context) {
	ids := make([]string, 0, len(p.escalations))
	for id := range p.escalations {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, inbox := range ids {
		s := p.find(inbox)
		if s == nil {
			continue
		}
		s.Consumed = true
		target := p.escalations[inbox]
		delete(p.escalations, inbox)
		p.closeInbox(inbox)
		d := s.P.Decision()
		if d == "" {
			d = strings.ToLower(s.P.Str("answer"))
		}
		if d == "rejected" || d == "cancel" {
			p.stopWhy = fmt.Sprintf("stopped by %s from an escalation: %s", s.P.Actor, s.P.Str("comment"))
			continue
		}
		if strings.HasPrefix(target, "deps:") {
			for _, id := range strings.Split(strings.TrimPrefix(target, "deps:"), ",") {
				if st := p.stories[id]; st != nil {
					st.Skipped, st.Note = true, "skipped by the requester (dependency dead end)"
				}
			}
			continue
		}
		st := p.stories[target]
		if st == nil {
			continue
		}
		if d == "retry" && st.Status != "cancelled" && st.Status != "rejected" {
			st.Escalated, st.Reworks = false, 0
			continue
		}
		st.Skipped, st.Note = true, "skipped by the requester after escalation"
	}
	_ = ctx
}

// checkBudget: token / USD budget, wall-clock deadline and scheduler rounds. Exceeding one asks the requester
// (business_critical / financial) to extend or stop.
func (p *project) checkBudget(ctx workflow.Context) error {
	reason := ""
	switch {
	case p.budget.MaxUSD > 0 && p.usageUSD >= p.budget.MaxUSD:
		reason = fmt.Sprintf("USD budget reached (%.2f of %.2f)", p.usageUSD, p.budget.MaxUSD)
	case p.budget.MaxTokens > 0 && p.usageTokens >= p.budget.MaxTokens:
		reason = fmt.Sprintf("token budget reached (%d of %d)", p.usageTokens, p.budget.MaxTokens)
	case p.rounds > p.budget.MaxRounds:
		reason = fmt.Sprintf("maximum scheduler rounds reached (%d)", p.budget.MaxRounds)
	case p.budget.DeadlineAt != "":
		if dl, err := time.Parse(time.RFC3339, p.budget.DeadlineAt); err == nil && !workflow.Now(ctx).Before(dl) {
			reason = "deadline reached (" + p.budget.DeadlineAt + ")"
		}
	}
	if reason == "" {
		return nil
	}
	p.budgetAsks++
	c, _ := p.classify(ctx, model.ProjectActionBudget, map[string]any{"reason": reason, "usd": p.usageUSD, "tokens": p.usageTokens, "rounds": p.rounds})
	inbox, err := p.requestApproval(ctx, fmt.Sprintf("%s:%s:%d", model.ProjectActionBudget, p.in.EpicWorkItemID, p.budgetAsks), "SE3", map[string]any{
		"kind": "budget_extension", "reason": reason, "usage": map[string]any{"usd": p.usageUSD, "tokens": p.usageTokens, "rounds": p.rounds}, "budget": p.budget,
		"decision_class": c.DecisionClass, "subtype": c.Subtype, "rule": c.Rule,
		"note": "Approve to extend the exceeded limit by 50% (or send maxUsd / maxTokens / deadlineHours), reject to stop the project here.",
	})
	if err != nil {
		return err
	}
	p.setPhase(ctx, model.PrjPhaseAwaitRequester, model.PrjStatusWaitingUser, reason, nil)
	sp, ok, err := p.awaitDecision(ctx, model.SignalApprovalDecided, inbox, p.opt.ApprovalTimeout)
	if err != nil {
		return err
	}
	if !ok || sp.Decision() != "approved" {
		return stop(model.PrjStatusStopped, "stopped at a budget limit: %s", reason)
	}
	num := func(k string) float64 {
		if v, ok := sp.Data[k].(float64); ok {
			return v
		}
		return 0
	}
	switch {
	case p.budget.MaxUSD > 0 && p.usageUSD >= p.budget.MaxUSD:
		if v := num("maxUsd"); v > p.budget.MaxUSD {
			p.budget.MaxUSD = v
		} else {
			p.budget.MaxUSD *= 1.5
		}
	case p.budget.MaxTokens > 0 && p.usageTokens >= p.budget.MaxTokens:
		if v := int64(num("maxTokens")); v > p.budget.MaxTokens {
			p.budget.MaxTokens = v
		} else {
			p.budget.MaxTokens += p.budget.MaxTokens / 2
		}
	case p.rounds > p.budget.MaxRounds:
		p.budget.MaxRounds += p.budget.MaxRounds/2 + 1
	default:
		h := num("deadlineHours")
		if h <= 0 {
			h = 24
		}
		p.budget.DeadlineAt = workflow.Now(ctx).Add(time.Duration(h * float64(time.Hour))).UTC().Format(time.RFC3339)
	}
	p.setPhase(ctx, model.PrjPhaseDelivering, model.PrjStatusRunning, "budget extended by "+sp.Actor, nil)
	return nil
}

type acceptanceOut struct {
	Passed    bool     `json:"passed"`
	MustTotal int      `json:"mustTotal"`
	MustDone  int      `json:"mustDone"`
	Uncovered []string `json:"uncovered"`
	Notes     []string `json:"notes"`
}

// accept: project acceptance by rule over the backlog (every must story delivered, every feature covered); a failed
// rule asks the requester (accept anyway / stop).
func (p *project) accept(ctx workflow.Context) error {
	p.setPhase(ctx, model.PrjPhaseAcceptance, model.PrjStatusRunning, "", nil)
	includeShould := p.budget.IncludeShould == nil || *p.budget.IncludeShould
	raw, err := p.step(platformCtx(ctx), "acceptance", map[string]any{"includeShould": includeShould})
	if err != nil {
		return err
	}
	var ao acceptanceOut
	decode(raw, &ao)
	if ao.Passed {
		p.decision(ctx, map[string]any{"action": model.ProjectActionAcceptance, "decisionClass": "reversible_technical", "rule": "acceptance_rule_traceability", "outcome": "auto_resolved",
			"reversible": true, "reason": fmt.Sprintf("all %d must stories delivered, every feature covered", ao.MustTotal), "evidence": raw})
		return nil
	}
	why := fmt.Sprintf("Project acceptance rule not met: %d/%d must stories delivered; uncovered features: %s. %s", ao.MustDone, ao.MustTotal, strings.Join(ao.Uncovered, "; "), strings.Join(ao.Notes, " "))
	inbox, err := p.requestApproval(ctx, model.ProjectActionAcceptance+":"+p.in.EpicWorkItemID, "SE2", map[string]any{"kind": "project_acceptance", "reason": why, "acceptance": raw,
		"note": "Approve to accept the project as delivered (it will be released), reject to stop it."})
	if err != nil {
		return err
	}
	p.setPhase(ctx, model.PrjPhaseAwaitRequester, model.PrjStatusWaitingUser, why, nil)
	sp, ok, err := p.awaitDecision(ctx, model.SignalApprovalDecided, inbox, p.opt.ApprovalTimeout)
	if err != nil {
		return err
	}
	if !ok || sp.Decision() != "approved" {
		return stop(model.PrjStatusStopped, "the project was not accepted: %s", why)
	}
	p.setPhase(ctx, model.PrjPhaseAcceptance, model.PrjStatusRunning, "accepted by "+sp.Actor, nil)
	return nil
}

type releaseOut struct {
	Status      string `json:"status"`
	ReleaseID   string `json:"releaseId"`
	Environment string `json:"environment"`
	Kind        string `json:"environmentKind"`
	Reason      string `json:"reason"`
}

// release: one release of the delivered stories to the project's production environment. The deployment approval of
// production is the requester's (business_critical / production release), asked by the deployments module.
func (p *project) release(ctx workflow.Context) error {
	p.setPhase(ctx, model.PrjPhaseReleasing, model.PrjStatusRunning, "", nil)
	ids := []string{}
	for _, id := range p.order {
		if delivered(p.stories[id].Status) {
			ids = append(ids, id)
		}
	}
	raw, err := p.step(platformCtx(ctx), "release", map[string]any{"workItemIds": ids})
	if err != nil {
		return err
	}
	var ro releaseOut
	decode(raw, &ro)
	if ro.Status != "submitted" {
		p.setPhase(ctx, model.PrjPhaseReleasing, model.PrjStatusRunning, "release "+ro.Status+": "+ro.Reason, nil)
		return nil
	}
	p.releaseID = ro.ReleaseID
	cls, sub := "reversible_technical", ""
	if ro.Kind == "production" {
		cls, sub = "business_critical", "production_release"
	}
	p.decision(ctx, map[string]any{"action": "deploy:" + ro.ReleaseID + ":" + ro.Environment, "decisionClass": cls, "subtype": sub, "rule": "release_via_deployments_approval",
		"outcome": "asked_user", "reversible": ro.Kind != "production", "reason": "the release goes through the deployments approval of " + ro.Environment, "evidence": raw})
	p.setPhase(ctx, model.PrjPhaseReleasing, model.PrjStatusWaitingUser, "release "+ro.ReleaseID+" waiting for its deployment approval / rollout on "+ro.Environment, nil)
	deadline := workflow.Now(ctx).Add(p.opt.ReleaseTimeout)
	for {
		if err := p.checkCancel(); err != nil {
			return err
		}
		out, err := p.step(platformCtx(ctx), "release_status", map[string]any{"releaseId": ro.ReleaseID})
		if err != nil {
			return err
		}
		st, _ := out["status"].(string)
		switch st {
		case "released", "done", "deployed", "verified":
			p.setPhase(ctx, model.PrjPhaseReleasing, model.PrjStatusRunning, "release "+ro.ReleaseID+" "+st, nil)
			return nil
		case "failed", "rolled_back", "rejected", "cancelled":
			p.setPhase(ctx, model.PrjPhaseReleasing, model.PrjStatusRunning, "release "+ro.ReleaseID+" ended "+st+" (see Deployments)", nil)
			return nil
		}
		if !workflow.Now(ctx).Before(deadline) {
			p.setPhase(ctx, model.PrjPhaseReleasing, model.PrjStatusRunning, "release "+ro.ReleaseID+" still "+st+" after "+p.opt.ReleaseTimeout.String(), nil)
			return nil
		}
		if _, err := workflow.AwaitWithTimeout(ctx, p.opt.PollInterval, func() bool { return p.cancelled }); err != nil {
			return err
		}
	}
}
