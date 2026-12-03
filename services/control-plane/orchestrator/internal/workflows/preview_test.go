package workflows_test

import (
	"strings"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
)

// ---- wil-preview-gate: the development result must build and run in the preview sandbox before the requester
// reviews it (stage 5); a failed build goes back to the agents with the runner's log.

var (
	previewReady  = &platformv1.ResultPreviewResponse{Configured: true, CanRun: true, ChangeSetId: "cs-1", Commit: "merged", PreviewId: "pv1", Status: "ready", Framework: "vite", Url: "https://pv1.preview.example.dev/"}
	previewFailed = &platformv1.ResultPreviewResponse{Configured: true, CanRun: true, ChangeSetId: "cs-1", Commit: "merged", PreviewId: "pv0", Status: "failed",
		Error: "the build step failed (exit code 1)", Logs: "npm ERR! Missing script: \"build\""}
)

func newPreviewHarness(t *testing.T, replies ...*platformv1.ResultPreviewResponse) *harness {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &fakePublisher{})
	h.stageGates = true
	h.world.PreviewReplies = replies
	return h
}

func TestPreviewGateRunsTheResultBeforeTheDevelopmentReview(t *testing.T) {
	h := newPreviewHarness(t, previewReady)
	newRequester(h, nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.NotEmpty(t, h.world.PreviewCalls)
	c := h.world.PreviewCalls[0]
	require.Equal(t, "WI-1", c.GetWorkItemId())
	require.Equal(t, "merged", c.GetHeadCommit())
	require.True(t, c.GetStart())
	require.Contains(t, h.world.Events, "work_item.preview_ready")
	dev := h.world.InboxByAction("development_review:")
	require.NotNil(t, dev)
	pv, _ := dev.Package["result"].(map[string]any)["preview"].(map[string]any)
	require.Equal(t, "pv1", pv["preview_id"], "the development review shows the running preview")
	require.Equal(t, "cs-1", pv["change_set_id"])
}

func TestFailedPreviewBuildGoesBackToTheAgentsWithItsLog(t *testing.T) {
	h := newPreviewHarness(t, previewFailed, previewReady)
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "plan-hash-2", "b")}
	r := newRequester(h, nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, "plan-hash-2", res.PlanHash, "re-planned to fix the build")
	notes := replanContext(h.world.PlanRequests[1])
	require.NotEmpty(t, notes)
	last := notes[len(notes)-1]
	require.Contains(t, last, "does not build and run")
	require.Contains(t, last, "Missing script")
	require.Contains(t, h.world.Events, "work_item.preview_failed")
	require.Contains(t, h.world.Events, "work_item.preview_ready")
	require.GreaterOrEqual(t, r.seen[model.PhaseAwaitDevelopmentReview], 1)
	// the requester was not asked to review the broken build: one development review, after the fix
	n := 0
	for _, it := range h.world.Inbox {
		if strings.HasPrefix(it.Action, "development_review:") {
			n++
		}
	}
	require.Equal(t, 1, n)
}

func TestPreviewThatNeverRunsAsksTheRequester(t *testing.T) {
	h := newPreviewHarness(t, previewFailed)
	h.world.PlanScript = []*aiv1.WorkPlan{nil, replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "h2", "b"), replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "h3", "c"), replannedPlan(commonv1.RiskTier_RISK_TIER_T1, "h4", "d")}
	newRequester(h, nil)
	var answer func()
	answer = func() {
		if e := h.world.InboxByAction("escalation"); e != nil && strings.Contains(e.Text, "automatic fixes") {
			h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:alice", Data: map[string]any{"decision": "continue", "inbox_item_id": e.ID}})
			return
		}
		h.env.RegisterDelayedCallback(answer, 7*time.Minute)
	}
	h.env.RegisterDelayedCallback(answer, 7*time.Minute)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, "h4", res.PlanHash, "three automatic fix rounds")
	require.Contains(t, h.world.Events, "work_item.preview_waived")
}

func TestNoPreviewRunnerDoesNotBlock(t *testing.T) {
	h := newPreviewHarness(t) // fake platform: not configured
	newRequester(h, nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Contains(t, h.world.Events, "work_item.preview_skipped")
}
