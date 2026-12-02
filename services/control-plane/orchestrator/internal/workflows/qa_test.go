package workflows_test

import (
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// inOrder reports whether want appears in order (not necessarily adjacent) inside got.
func inOrder(got []string, want ...string) bool {
	i := 0
	for _, g := range got {
		if i < len(want) && g == want[i] {
			i++
		}
	}
	return i == len(want)
}

// wil-qa-signoff: T2 — GQ blocked only on the QA sign-off ⇒ a qa_signoff approval is requested, then release.
func TestQASignoffRequestedBeforeReleaseApproval(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.QASignoff = true
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "approved"})
	h.signalAt(4*time.Hour, model.SignalApprovalDecided, "user:rm", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	qa := h.world.InboxByAction("qa_signoff:")
	require.NotNil(t, qa, "QA sign-off approval requested")
	require.Equal(t, "qa_signoff:WI-1", qa.Action)
	require.NotNil(t, h.world.InboxByAction("release:"))
	wi, _, _, _ := h.world.Snapshot()
	require.True(t, inOrder(wi, "verifying", "awaiting_approval", "releasing", "done"), "%v", wi)
	require.Contains(t, h.world.Events, "work_item.qa_passed")
}

// A failing QA (open high bug) escalates; the human picks replan ⇒ verifying → in_progress (needs_fix), re-plan with
// the QA failures as context, execute again, GQ passes.
func TestQAFailureReplansAndReverifies(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.QAFail = 1
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b")}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "replan", "comment": "reset link must live 30 minutes"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 2, h.world.PlanCalls)
	notes := replanContext(h.world.PlanRequests[1])
	require.Len(t, notes, 1)
	require.Contains(t, notes[0], "qa_failed")
	require.Contains(t, notes[0], "high bug f1")
	require.Contains(t, notes[0], "reset link must live 30 minutes")
	require.Equal(t, "plan-hash-2", res.PlanHash)
	wi, _, _, _ := h.world.Snapshot()
	require.True(t, inOrder(wi, "verifying", "in_progress", "verifying", "awaiting_approval", "done"), "%v", wi)
	require.Contains(t, h.world.Events, "work_item.qa_failed")
}

func TestQAFailureRetryThenCancel(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.QAFail = 5
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "retry"})
	h.signalAt(4*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	require.Contains(t, res.Reason, "QA sign-off not reached")
	require.Equal(t, 2, h.world.GateEvals["wi:GQ"], "retry re-evaluates GQ")
	wi, _, _, _ := h.world.Snapshot()
	require.NotContains(t, wi, "awaiting_approval", "no release approval without the QA sign-off")
}

// A rejected QA sign-off escalates (retry | cancel; no replan budget here); retry re-evaluates GQ.
func TestQASignoffRejectedThenRetried(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.QASignoff = true
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "rejected", "comment": "AC-2 screenshot missing"})
	h.signalAt(4*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "retry"})
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:rm", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{MaxReplans: -1}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.NotNil(t, h.world.InboxByAction("escalation"))
}
