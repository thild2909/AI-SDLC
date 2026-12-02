package workflows_test

import (
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// requester plays the requester: every 20 minutes it decides whatever stage gate the workflow waits for. `reject`
// lists, per phase, how many rounds are sent back with feedback before the stage is approved.
type requester struct {
	h      *harness
	reject map[string]int
	seen   map[string]int
}

func (r *requester) tick() {
	d := r.h.describe()
	signal, phase := model.SignalApprovalDecided, d.Phase
	switch phase {
	case model.PhaseAwaitSpecApproval:
		signal = model.SignalSpecApproved
	case model.PhaseAwaitPlanApproval:
		signal = model.SignalPlanApproved
	case model.PhaseAwaitDevelopmentReview, model.PhaseAwaitQASignoff, model.PhaseAwaitReleaseApproval:
	default:
		phase = ""
		for _, p := range d.PendingSignals {
			if p == model.SignalApprovalDecided { // a design review during execution
				phase = "design_review"
			}
		}
	}
	if phase != "" {
		r.seen[phase]++
		data := map[string]any{"decision": "approved"}
		if r.seen[phase] <= r.reject[phase] {
			data = map[string]any{"decision": "rejected", "comment": "please change " + phase}
		}
		r.h.env.SignalWorkflow(signal, model.SignalPayload{Actor: "user:alice", Data: data})
	}
	r.h.env.RegisterDelayedCallback(r.tick, 20*time.Minute)
}

func newRequester(h *harness, reject map[string]int) *requester {
	r := &requester{h: h, reject: reject, seen: map[string]int{}}
	h.env.RegisterDelayedCallback(r.tick, 20*time.Minute)
	return r
}

// At T0 (where the legacy gates approve everything by rule) every stage still waits for the requester, and a change
// request at stages 1, 5 and 7 loops (revise → ask again) instead of moving on or stopping the run.
func TestStageGatesEveryStageNeedsTheRequesterAtT0(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T0)
	h.stageGates = true
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T0, "plan-hash-2", "b"), replannedPlan(commonv1.RiskTier_RISK_TIER_T0, "plan-hash-3", "c")}
	r := newRequester(h, map[string]int{model.PhaseAwaitSpecApproval: 1, model.PhaseAwaitDevelopmentReview: 1, model.PhaseAwaitReleaseApproval: 1})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 2, r.seen[model.PhaseAwaitSpecApproval], "rejected once, approved once")
	require.Equal(t, 1, r.seen[model.PhaseAwaitPlanApproval])
	require.GreaterOrEqual(t, r.seen[model.PhaseAwaitDevelopmentReview], 3, "rejected, approved, and asked again after the stage-7 rework")
	require.GreaterOrEqual(t, r.seen[model.PhaseAwaitQASignoff], 2, "re-tested after the stage-7 rework")
	require.Equal(t, 2, r.seen[model.PhaseAwaitReleaseApproval])
	for _, a := range []string{"spec:", "plan:", "development_review:", "qa_signoff:", "release:"} {
		require.NotNil(t, h.world.InboxByAction(a), "missing stage gate %s", a)
	}
	require.Equal(t, "plan-hash-3", res.PlanHash)
	notes := replanContext(h.world.PlanRequests[1])
	require.NotEmpty(t, notes)
	require.Contains(t, notes[len(notes)-1], "please change "+model.PhaseAwaitDevelopmentReview)
	require.Contains(t, h.world.Events, "stage.changes_requested")
	wi, _, _, _ := h.world.Snapshot()
	require.True(t, inOrder(wi, "verifying", "awaiting_approval", "in_progress", "verifying", "awaiting_approval", "releasing", "done"), "%v", wi)
}

// A stage-2 change request revises the spec and the plan, then asks the requester again (no MaxPlanAttempts stop).
func TestStageGatesPlanChangeRequestRevisesAndAsksAgain(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.stageGates = true
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b"), replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-3", "c")}
	r := newRequester(h, map[string]int{model.PhaseAwaitPlanApproval: 2})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 3, r.seen[model.PhaseAwaitPlanApproval])
	require.Equal(t, 3, h.world.PlanCalls)
	require.Contains(t, h.world.Events, "spec.revised")
	notes := replanContext(h.world.PlanRequests[2])
	require.Contains(t, notes[len(notes)-1], "please change "+model.PhaseAwaitPlanApproval)
}
