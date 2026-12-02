package workflows

import (
	"fmt"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// SDLC stage gates (wil-stage-gates). Every stage ends with its deliverables and an explicit approval by the requester
// (the person who asked for the work item), in Supervised AND Autonomous mode, at every risk tier — no rule-based
// skip, and the platform's autopilot never decides them:
//
//	1 Requirements   spec:<wi>                 rejected ⇒ clarify + re-draft the spec with the feedback, ask again
//	2 Planning       plan:<wi>                 rejected ⇒ re-draft the spec + re-plan with the feedback, ask again
//	3/4 Design       design_review:<task>      rejected ⇒ the design task re-runs with the feedback, asked again
//	5 Development    development_review:<wi>   rejected ⇒ re-plan with the feedback, re-build, ask again
//	6 Testing & QA   qa_signoff:<wi>           rejected ⇒ re-plan with the feedback, re-build (5), re-test, ask again
//	7 Release        release:<wi>              rejected ⇒ re-plan with the feedback, re-build, re-test, ask again
//
// A change request loops until the requester approves (each round is a human decision, so the loop is bounded by
// people, not by MaxSpecAttempts / MaxPlanAttempts / MaxReplans). Builders depend on every design task (planner), so
// development never starts before stages 3–4 are approved.
const (
	changeStageGates  = "wil-stage-gates"
	versionStageGates = workflow.Version(1)

	developmentReviewAction = "development_review"
)

// stageTitles names the stages in approval packages and events.
var stageTitles = map[int]string{1: "Requirement Analysis", 2: "Product Planning & Specification", 3: "System Architecture & Design",
	4: "UI/UX Design", 5: "Development & Implementation", 6: "Testing & QA", 7: "Deployment & Release"}

// stageGates: every stage needs the requester's approval (this run started on wil-stage-gates).
func (s *lifecycle) stageGates() bool { return s.stageV >= versionStageGates }

// stagePackage adds the stage to an approval package, so the Inbox / Workspace show "Stage n · title" and route it to
// the requester.
func (s *lifecycle) stagePackage(stage int, pkg map[string]any) map[string]any {
	if !s.stageGates() {
		return pkg
	}
	pkg["stage"] = stage
	pkg["stage_title"] = stageTitles[stage]
	pkg["approver"] = "requester"
	if r := s.stageRound[stage]; r > 0 {
		pkg["revision"] = r
	}
	return pkg
}

// approvedStrict: only an explicit approval passes a stage gate (an unknown / empty decision is not an approval).
func approvedStrict(p model.SignalPayload) bool { return p.Decision() == "approved" }

// changeRequest records the requester's change request for a stage and returns its feedback text.
func (s *lifecycle) changeRequest(ctx workflow.Context, stage int, p model.SignalPayload) string {
	if s.stageRound == nil {
		s.stageRound = map[int]int{}
	}
	s.stageRound[stage]++
	fb := strings.TrimSpace(p.Str("comment"))
	if fb == "" {
		fb = "changes requested (no details given)"
	}
	s.emit(ctx, "stage.changes_requested", map[string]any{"stage": stage, "stage_title": stageTitles[stage], "round": s.stageRound[stage], "by": p.Actor, "feedback": fb})
	return fb
}

// stageReplan: a re-plan for the requester's change request at a stage ≥ 5 (does not spend the failure re-plan budget;
// the plan approval of stage 2 carries over).
func stageReplan(stage int, by, feedback string) *replanRequest {
	return &replanRequest{trigger: fmt.Sprintf("stage_%d_changes_requested", stage), reason: fmt.Sprintf("the requester asked for changes at stage %d (%s)", stage, stageTitles[stage]), by: by, guidance: feedback, stage: stage}
}

// developmentReview (stage 5): the integrated result (code, migrations, APIs, pull request, reviews) waits for the
// requester's approval; a change request re-plans with the feedback and builds again.
func (s *lifecycle) developmentReview(ctx workflow.Context) (*replanRequest, error) {
	if !s.stageGates() {
		return nil, nil
	}
	var tasks []map[string]any
	for _, id := range s.plan.TaskIDs() {
		if t := s.tasks[id]; t != nil {
			tasks = append(tasks, map[string]any{"task_id": t.PlatformID, "status": string(t.Status), "gate_summary_hash": t.GateSummary})
		}
	}
	prev := s.phase
	s.phase = model.PhaseAwaitDevelopmentReview
	inbox, err := s.requestApproval(ctx, developmentReviewAction+":"+s.in.WorkItemID, "SE0", "", s.stagePackage(5, map[string]any{
		"tier": string(s.tier), "plan_hash": s.plan.PlanHash, "tasks": tasks, "result": s.resultSummary(),
	}))
	if err != nil {
		return nil, err
	}
	p, err := s.awaitDecision(ctx, model.SignalApprovalDecided, inbox, "development review")
	if err != nil {
		return nil, err
	}
	s.phase = prev
	s.emit(ctx, "approval.decided", map[string]any{"action": developmentReviewAction, "stage": 5, "decision": p.Decision(), "by": p.Actor, "inbox_item_id": inbox})
	if approvedStrict(p) {
		return nil, nil
	}
	return stageReplan(5, p.Actor, s.changeRequest(ctx, 5, p)), nil
}

// redraftSpec (stage 2 change request): the spec is drafted again with the requester's feedback, replayed and checked
// (G1) without a new stage-1 round — the requester asked for the change while reviewing stage 2, whose package shows
// the revised acceptance criteria. A revision that fails G1 keeps the previous spec (the feedback still reaches the
// planner as a note).
func (s *lifecycle) redraftSpec(ctx workflow.Context, feedback string) error {
	in := s.in
	s.answered = append(s.answered, model.QA{QuestionID: fmt.Sprintf("stage-2-review-%d", s.stageRound[2]), Question: "Planning & specification review feedback", Answer: feedback})
	s.specVer++
	var spec model.Spec
	if err := workflow.ExecuteActivity(aiCtx(ctx), a.DraftSpec, model.DraftSpecIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Request: s.request(), Answered: s.answered, Tier: s.tier, SpecID: "SPEC-" + in.WorkItemID, Version: s.specVer}).Get(ctx, &spec); err != nil {
		return err
	}
	var replay model.ReplayOut
	if err := workflow.ExecuteActivity(aiCtx(ctx), a.ReplaySpec, model.ReplayIn{Scope: in.Scope, Spec: spec}).Get(ctx, &replay); err != nil {
		return err
	}
	var g1 domain.GateSummary
	if err := workflow.ExecuteActivity(platformCtx(ctx), a.EvaluateSpecGate, model.SpecGateIn{Scope: in.Scope, WorkItemID: in.WorkItemID, Tier: s.tier, Spec: spec, Replay: replay, Ambiguity: s.ambiguity}).Get(ctx, &g1); err != nil {
		return err
	}
	if replay.Score < domain.SpecReplayThreshold || len(spec.BlockingOpenQuestions()) > 0 || !domain.EvaluateGates(g1).Passed {
		s.emit(ctx, "spec.revision_kept_previous", map[string]any{"stage": 2, "replay_score": replay.Score, "gaps": replay.Gaps})
		return nil
	}
	s.spec = spec
	s.recordSpecDeliverable(ctx, deliverableApproved, replay, true)
	s.emit(ctx, "spec.revised", map[string]any{"stage": 2, "spec_id": spec.SpecID, "spec_version": spec.Version})
	return nil
}
