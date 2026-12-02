package workflows_test

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/stretchr/testify/require"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
)

// G1 not reached after MaxSpecAttempts: the escalation's Cancel is honoured — the work item is rejected only after the
// human decided (wil-spec-escalation-wait). Before, the workflow rejected at once and the escalation's buttons failed.
func TestSpecEscalationWaitsForHumanThenRejectsOnCancel(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.ReplayScores = []float64{0.1}
	h.signalAt(time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{MaxSpecAttempts: 1}))

	require.Equal(t, model.StatusRejected, res.Status)
	require.NotNil(t, h.world.InboxByAction("escalation"), "the dead end is escalated")
	require.True(t, h.world.HasEvent("spec.escalation_decided"), "the workflow waited for the human decision")
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "rejected", wi[len(wi)-1])
}

// Retry on the escalation runs one more spec round (gaps become blocking questions) and the lifecycle continues.
func TestSpecEscalationRetryRunsAnotherRound(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.ReplayScores = []float64{0.1} // first draft fails G1; later drafts use the default (passing) score
	h.signalAt(time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "retry"})
	// the replay gap ("which email provider?") comes back as a blocking clarification question
	h.signalAt(time.Hour+time.Minute, model.SignalAnswer, "user:po", map[string]any{"answer": "SendGrid"})
	h.signalAt(2*time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	res := h.run(input(model.Options{MaxSpecAttempts: 1}))

	require.NotEqual(t, model.StatusRejected, res.Status, res.Reason)
	require.True(t, h.world.HasEvent("spec.escalation_decided"))
	require.True(t, h.world.HasEvent("spec.approved"), "after Retry the spec passes G1 and is approved")
	wi, _, _, _ := h.world.Snapshot()
	require.Contains(t, wi, "specified", "the work item leaves clarifying instead of being rejected")
	require.NotContains(t, wi, "rejected")
	// the retry restarts the attempt counter, never the spec version (spec_replay evidence is keyed by version)
	require.GreaterOrEqual(t, len(h.world.SpecReplayKeys), 2)
	seen := map[string]bool{}
	for _, k := range h.world.SpecReplayKeys {
		require.False(t, seen[k], "spec_replay evidence %s recorded twice: %v", k, h.world.SpecReplayKeys)
		seen[k] = true
	}
}
