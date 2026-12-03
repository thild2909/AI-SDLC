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

// wil-wait-lease-renewal v2: the lease of a design task held for its review (status verifying) is renewed while the
// workflow waits for the reviewer. Before, only `leased` tasks were renewed: a review longer than the lease TTL (90 s)
// let the lease lapse, TransitionTask(completed) was refused with STALE_FENCING_TOKEN and the whole work item failed
// and was cancelled (2026-12-03, threat model approved after 2 min 22 s).
func TestDesignTaskLeaseRenewedDuringReview(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	h.signalAt(30*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:architect", nil)
	var claimsAtReview int
	h.env.RegisterDelayedCallback(func() { claimsAtReview = h.world.CallCount("ClaimTask") }, 150*time.Minute)
	h.signalAt(4*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "approved"})
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:cab", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.NotNil(t, h.world.InboxByAction("design_review:"))
	require.Greater(t, h.world.CallCount("ClaimTask")-claimsAtReview, 100, "the reviewed task's lease must be renewed every TTL/3 during the 90 min review")
}

// wil-verify-lease-reclaim: a lease that lapsed anyway while the task waited (e.g. orchestrator down longer than the
// TTL during a deploy) no longer fails and cancels the work item: the task re-claims a lease under a NEW token and
// completes with the gates and the review it already passed.
func TestCompletionAfterLapsedLeaseReclaimsInsteadOfFailing(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.StaleOnComplete["task-T-1"] = true
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	t1 := transitionsOf(tasks, "task-T-1")
	require.Equal(t, []string{"completed", "completed"}, tos(t1), "refused once (stale), then completed")
	require.Greater(t, t1[1].Token, t1[0].Token, "the completion must use the NEW lease token")
	require.Equal(t, t1[0].GateHash, t1[1].GateHash, "the gates already passed are reused, not re-run")
}
