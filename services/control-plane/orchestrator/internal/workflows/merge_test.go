package workflows_test

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// ---- wil-merge-result: the result pull request is merged after the release approval, before releasing.

func TestResultPullRequestIsMergedAfterReleaseApproval(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T2, &pushingPublisher{})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", map[string]any{"approved": true})
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:tech-lead", map[string]any{"decision": "approved"})
	h.env.RegisterDelayedCallback(func() {
		rel := h.world.InboxByAction("release:")
		require.NotNil(t, rel)
		require.Empty(t, h.world.MergeCalls, "nothing is merged before the release approval")
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:release-mgr", Data: map[string]any{"decision": "approved", "inbox_item_id": rel.ID}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{MergeMethod: "rebase"}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.MergeCalls, 1)
	m := h.world.MergeCalls[0]
	require.Equal(t, "WI-1", m.GetWorkItemId())
	require.Equal(t, "acme/app", m.GetRepo())
	require.EqualValues(t, 7, m.GetNumber())
	require.Equal(t, "merged", m.GetHeadCommit())
	require.Equal(t, "rebase", m.GetMergeMethod())
	require.Equal(t, commonv1.RiskTier_RISK_TIER_T2, m.GetTier())
	require.Equal(t, "awaiting_approval", h.world.MergeSeenAt[len(h.world.MergeSeenAt)-1], "merged after the release approval, before releasing")
	wi, _, _, _ := h.world.Snapshot()
	require.True(t, inOrder(wi, "awaiting_approval", "releasing", "done"), "%v", wi)
	done := h.world.LastEvent("work_item.done")
	require.Equal(t, map[string]any{"sha": "m3rg3d0000000000000000000000000000000000", "at": "2026-12-02T12:00:00Z", "method": "squash"}, done["merged"])
}

func TestNoPullRequestSkipsTheMergeWithAReason(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &fakePublisher{})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Empty(t, h.world.MergeCalls)
	sk := h.world.LastEvent("work_item.result_merge_skipped")
	require.NotNil(t, sk)
	require.Contains(t, sk["reason"], "not pushed")
	require.Nil(t, h.world.LastEvent("work_item.done")["merged"])
}

func TestMergeSkippedByThePlatformNeverBlocks(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h.world.MergeReplies = []*platformv1.MergeResultPullRequestResponse{{Skipped: true, Reason: "tool gateway client not configured"}}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.MergeCalls, 1)
	require.Equal(t, "tool gateway client not configured", h.world.LastEvent("work_item.result_merge_skipped")["reason"])
}

func TestRefusedMergeEscalatesAndRetryMerges(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h.world.MergeReplies = []*platformv1.MergeResultPullRequestResponse{
		{Reason: "merge refused: CI failed on aaaaaaaaaaaa (build)", Conflict: true},
		{Merged: true, Sha: "abc123", MergedAt: "2026-12-02T13:00:00Z", MergeMethod: "squash"},
	}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "retry"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.MergeCalls, 2)
	require.True(t, h.world.HasEvent("work_item.result_merge_failed"))
	esc := h.world.Escalations[len(h.world.Escalations)-1]
	require.Contains(t, esc.GetReason(), "CI failed")
	require.ElementsMatch(t, []any{"retry", "cancel", "rework"}, esc.GetDiagnosis().AsMap()["options"])
	require.Equal(t, "abc123", h.world.LastEvent("work_item.done")["merged"].(map[string]any)["sha"])
}

func TestMergeConflictReworkSendsTheItemBack(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h.world.MergeReplies = []*platformv1.MergeResultPullRequestResponse{{Reason: "CONFLICT: Pull Request is not mergeable", Conflict: true}}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "rework", "comment": "rebase on main"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusChangesRequested, res.Status, res.Reason)
	require.Contains(t, res.Reason, "rebase on main")
	wi, _, _, _ := h.world.Snapshot()
	require.NotContains(t, wi, "releasing")
	require.Equal(t, "in_progress", wi[len(wi)-1])
}

func TestMergeFailureCancel(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h.world.MergeReplies = []*platformv1.MergeResultPullRequestResponse{{Reason: "pull request merge failed (APPROVAL_REQUIRED: SE2 needs approval)"}}
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "cancelled", wi[len(wi)-1])
}

// ---- wil-qa-pr-wait: GQ blocked only on CI pending / missing PR approvals is polled, not escalated.

func TestQAWaitsForCIAndPullRequestApprovals(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.QAWait = 3
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{QAPollInterval: time.Minute}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 4, h.world.GateEvals["wi:GQ"], "3 waiting evaluations, then passed")
	require.True(t, h.world.HasEvent("work_item.qa_waiting"))
	require.Nil(t, h.world.InboxByAction("escalation"), "waiting is not a failure")
}

func TestQAWaitIsBoundedThenEscalates(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.QAWait = 1000
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(10*time.Hour, model.SignalApprovalDecided, "user:qa", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{QAPollInterval: time.Hour, ApprovalTimeout: 3 * time.Hour}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	require.Contains(t, res.Reason, "CI pending")
	require.LessOrEqual(t, h.world.GateEvals["wi:GQ"], 6)
}
