package workflows_test

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/stretchr/testify/require"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

func reworkInput(from, feedback string) model.WorkItemInput {
	in := input(model.Options{})
	in.Rework = &model.ReworkInput{Round: 1, FromStatus: from, Feedback: feedback, RequestedBy: "user:rm"}
	return in
}

// The release reviewer asked for changes (item left in_progress): a rework run re-specifies with the feedback,
// re-plans under a new plan round and goes through execution and release again — it never re-enters intake.
func TestReworkAfterChangesRequestedRunsToDone(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:rm", map[string]any{"approved": true})
	res := h.run(reworkInput("in_progress", "add rate limiting to the reset endpoint"))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	for _, s := range []string{"discovery", "clarifying", "specified", "planned"} {
		require.NotContains(t, wi, s, "a rework run starts from in_progress")
	}
	require.Equal(t, []string{"verifying", "awaiting_approval", "releasing", "done"}, wi)
	require.Equal(t, []int{100}, h.world.PlanRounds, "the new plan supersedes the started one (plan round > 0)")
	require.True(t, h.world.HasEvent("work_item.rework_started"))
	found := false
	for _, qa := range h.world.ClarifyAnswered[0] {
		if qa.GetAnswer() == "add rate limiting to the reset endpoint" {
			found = true
		}
	}
	require.True(t, found, "the feedback is an answered change request for clarification / spec drafting")
}

// After a real rollback the item goes rolled_back → in_progress (rework) first.
func TestReworkAfterRollbackTransitionsBackToInProgress(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(reworkInput("rolled_back", "smoke test failed on /reset: fix the email template"))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "in_progress", wi[0], "rolled_back → in_progress (rework) is the first transition")
	require.Equal(t, "done", wi[len(wi)-1])
}
