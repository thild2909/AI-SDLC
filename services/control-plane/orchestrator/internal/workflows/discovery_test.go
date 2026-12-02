package workflows_test

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// T3: the discovery brief is signed off (G0) before clarification; changes requested re-run discovery with the comment.
func TestT3DiscoverySignoffBeforeClarify(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	h.signalAt(20*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "changes_requested", "comment": "who are the stakeholders?"})
	h.signalAt(40*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{}))

	require.Equal(t, 2, h.world.DiscoverCalls, "discovery re-ran after the change request")
	ds := h.world.InboxByAction("discovery_signoff:")
	require.NotNil(t, ds)
	require.True(t, h.world.HasEvent("discovery.completed"))
	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.NotContains(t, wi, "clarifying", "clarification waits for the G0 sign-off")
}

// Below T3 the brief is informational: no sign-off is requested.
func TestT1DiscoveryNeedsNoSignoff(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 1, h.world.DiscoverCalls)
	require.Nil(t, h.world.InboxByAction("discovery_signoff:"))
}

// wil-g0-evaluation: the brief of the sign-off round is recorded as `discovery_brief` evidence, G0 is evaluated by the
// platform after the approval, and the platform transition discovery → clarifying carries `g0_passed`.
func TestT3G0EvaluatedAfterSignoff(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	h.signalAt(30*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:architect", nil)
	h.signalAt(150*time.Minute, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "approved"})
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:cab", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.DiscoveryBriefs, 1)
	b := h.world.DiscoveryBriefs[0]
	require.Equal(t, true, b["ready"])
	require.Equal(t, "WI-1", b["work_item_id"])
	require.Equal(t, "T3", b["tier"])
	require.Equal(t, "discovery_brief:WI-1:1", b["idempotency_key"])
	require.Equal(t, 1, h.world.GateEvals["wi:G0"], "G0 evaluated once, after the sign-off")
	require.Contains(t, h.world.WorkItemReasons, "clarifying:g0_passed")
}

// A brief with open gaps blocks G0 even after the human approved it: the lifecycle escalates (retry / cancel); retry
// re-runs discovery with the gate's blockers + the comment as context and asks for a new sign-off; G0 then passes.
func TestT3G0BlockedOnGapsEscalatesThenRetries(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	h.world.DiscoveryGaps = []string{"users: who are the affected users?"}
	h.world.DiscoveryGapCalls = 1
	h.signalAt(20*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.signalAt(40*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "retry", "comment": "customers of the web shop"})
	h.signalAt(60*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.signalAt(2*time.Hour, model.SignalCancel, "user:po", map[string]any{"reason": "stop after G0"})
	res := h.run(input(model.Options{}))

	require.Equal(t, 2, h.world.DiscoverCalls, "discovery re-ran after the G0 escalation")
	require.Len(t, h.world.DiscoveryBriefs, 2)
	require.Equal(t, false, h.world.DiscoveryBriefs[0]["ready"])
	require.Equal(t, true, h.world.DiscoveryBriefs[1]["ready"])
	require.Equal(t, "discovery_brief:WI-1:2", h.world.DiscoveryBriefs[1]["idempotency_key"])
	require.Len(t, h.world.Escalations, 1)
	require.Contains(t, h.world.Escalations[0].GetReason(), "G0")
	require.Contains(t, h.world.Escalations[0].GetReason(), "discovery_brief")
	require.True(t, h.world.HasEvent("gate.g0_escalation_decided"))
	require.Equal(t, 3, h.world.GateEvals["wi:G0"], "after approval, re-check after retry, after the second approval")
	require.Contains(t, h.world.WorkItemReasons, "clarifying:g0_passed")
	require.NotEqual(t, model.StatusFailed, res.Status, res.Reason)
}

// Cancelling the G0 escalation settles the work item; clarification never starts.
func TestT3G0EscalationCancelled(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	h.world.DiscoveryGaps = []string{"success_metrics: how is success measured?"}
	h.signalAt(20*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.signalAt(40*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	require.Contains(t, res.Reason, "G0")
	wi, _, _, _ := h.world.Snapshot()
	require.NotContains(t, wi, "clarifying")
	require.Equal(t, 1, h.world.DiscoverCalls)
}

// Below T3 no brief is recorded and G0 is never evaluated.
func TestT1NoG0Evaluation(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Empty(t, h.world.DiscoveryBriefs)
	require.Zero(t, h.world.GateEvals["wi:G0"])
	require.Contains(t, h.world.WorkItemReasons, "clarifying:discovery_complete")
}
