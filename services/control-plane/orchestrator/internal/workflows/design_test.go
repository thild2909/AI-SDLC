package workflows_test

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// wil-design-review: T3 contract task — the design is held for a human review; builders wait; changes requested ⇒
// the contract task is revised (needs_fix) and reviewed again before the developer starts.
func TestDesignReviewChangesRequestedThenApproved(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	// G0 discovery sign-off (wil-discovery-signoff)
	h.signalAt(30*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:architect", nil)
	h.signalAt(150*time.Minute, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "rejected", "comment": "add error codes to the contract"})
	h.signalAt(4*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "approved"})
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:cab", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	dr := h.world.InboxByAction("design_review:")
	require.NotNil(t, dr)
	require.Equal(t, "design_review:task-T-0", dr.Action)
	_, tasks, _, _ := h.world.Snapshot()
	t0 := tos(transitionsOf(tasks, "task-T-0"))
	require.Contains(t, t0, "needs_fix", "changes requested send the design back")
	require.Equal(t, "completed", t0[len(t0)-1])
	var order []string
	for _, r := range tasks {
		if r.To == "completed" {
			order = append(order, r.TaskID)
		}
	}
	require.Equal(t, []string{"task-T-0", "task-T-1", "task-T-2"}, order, "no builder completes before the reviewed design")
	require.Contains(t, h.world.Events, "design.reviewed")
}

// Below T2 (and for non-design tasks) there is no design review.
func TestNoDesignReviewBelowT2(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Nil(t, h.world.InboxByAction("design_review:"))
}
