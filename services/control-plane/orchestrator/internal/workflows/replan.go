package workflows

import (
	"errors"
	"fmt"
	"strings"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"go.temporal.io/sdk/workflow"
)

// Re-planning after execution failure (wil-replan). Repairs fix code; they cannot fix a plan that is wrong for the
// spec. When execution fails with a SPEC/plan-level attribution, or a human picks "replan" on an escalation, the
// orchestrator stops the old graph thread, cancels the old plan's open tasks, calls PlanWork again with the failure
// context (PlanWorkIn.Notes), re-seals and (per tier) re-approves the plan, and starts a new graph run. Bounded by
// Options.MaxReplans; once exhausted every trigger falls back to the pre-existing escalate path.

// replanRequest unwinds execute() to executeWithReplan. Only produced when s.canReplan().
type replanRequest struct {
	trigger  string // spec_attribution | graph_failed_spec_attribution | gate_spec_attribution | human_replan
	reason   string
	taskID   string
	by       string
	guidance string
	// stage > 0: the requester's change request at that SDLC stage (wil-stage-gates): no failure re-plan budget is
	// spent and the stage-2 plan approval carries over.
	stage int
}

func (r *replanRequest) Error() string { return "replan requested (" + r.trigger + "): " + r.reason }

func asReplan(err error) (*replanRequest, bool) {
	var r *replanRequest
	ok := errors.As(err, &r)
	return r, ok
}

// canReplan: the workflow runs the wil-replan version and the re-plan budget is not spent.
func (s *lifecycle) canReplan() bool {
	return s.replanV >= versionReplan && s.replans < s.opt.MaxReplans
}

// replanDecision: the escalation decision is "replan". Read raw (SignalPayload.Decision() normalizes unknown values
// to "" — which approval phases read as approved — and is left unchanged for determinism of running workflows).
func replanDecision(p model.SignalPayload) bool {
	return strings.EqualFold(strings.TrimSpace(p.Str("decision")), "replan")
}

// escalationOptions adds "replan" to an escalation's options while the re-plan budget lasts.
func (s *lifecycle) escalationOptions(base ...string) []string {
	out := append([]string{}, base...)
	if s.canReplan() {
		out = append(out, "replan")
	}
	return out
}

func (s *lifecycle) executeWithReplan(ctx workflow.Context) error {
	for {
		err := s.execute(ctx)
		rp, ok := asReplan(err)
		if !ok {
			return err
		}
		if err := s.replan(ctx, rp); err != nil {
			return err
		}
	}
}

// replan: stop the graph thread + cancel the old plan's open tasks, PlanWork with the failure context, critic, seal,
// approval (planWork), then back to in_progress for a new graph run.
func (s *lifecycle) replan(ctx workflow.Context, rp *replanRequest) error {
	if rp.stage == 0 {
		s.replans++
	}
	oldHash, oldThread := s.plan.PlanHash, s.threadID
	s.emit(ctx, "plan.replan_started", map[string]any{
		"replan": s.replans, "max_replans": s.opt.MaxReplans, "trigger": rp.trigger, "reason": rp.reason, "task_id": rp.taskID,
		"by": rp.by, "plan_hash": oldHash, "thread_id": oldThread,
	})
	s.stopExecution(ctx, fmt.Sprintf("re-plan %d: %s", s.replans, rp.reason), true)
	s.threadID = ""

	note := fmt.Sprintf("re-plan %d/%d of plan %s after %s", s.replans, s.opt.MaxReplans, oldHash, rp.trigger)
	if rp.taskID != "" {
		note += " on task " + rp.taskID
	}
	note += ": " + rp.reason
	if rp.guidance != "" {
		note += " | human guidance (" + rp.by + "): " + rp.guidance
	}
	s.replanNotes = append(s.replanNotes, note)

	s.carryPlan = rp.stage > 0
	err := s.planWork(ctx)
	s.carryPlan = false
	if err != nil {
		return err
	}
	if s.plan.PlanHash == oldHash {
		// the same plan maps to the same (now cancelled) graph thread and would fail the same way
		s.escalate(ctx, s.in.WorkItemID, "re-planning returned the unchanged plan "+oldHash, map[string]any{"trigger": rp.trigger, "reason": rp.reason})
		return stop(model.StatusFailed, "re-plan %d returned the unchanged plan %s (%s)", s.replans, oldHash, rp.reason)
	}
	s.phase = model.PhaseInProgress
	s.emit(ctx, "plan.replanned", map[string]any{"replan": s.replans, "previous_plan_hash": oldHash, "plan_hash": s.plan.PlanHash, "plan_id": s.planID})
	return nil
}
