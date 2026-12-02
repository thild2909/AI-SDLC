package workflows_test

import (
	"context"
	"errors"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	platformv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/platform/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
)

// ---- wil-pull-request

// pushingPublisher publishes like fakePublisher and reports the harness result push (MSN_HARNESS_RESULT_PUSH).
type pushingPublisher struct {
	fakePublisher
	pushErr string
}

func (p *pushingPublisher) PublishResult(ctx context.Context, in model.PublishResultIn) (model.PublishResultOut, error) {
	out, err := p.fakePublisher.PublishResult(ctx, in)
	if p.pushErr != "" {
		out.PushError, out.PushRemote = p.pushErr, "https://github.com/acme/app.git"
		return out, err
	}
	out.PushedBranch, out.PushRemote, out.DefaultBranch = "msn/wi-"+in.WorkItemID, "https://github.com/acme/app.git", "main"
	return out, err
}

func newPRHarness(t *testing.T, tier commonv1.RiskTier, pub activities.ResultPublisher) *harness {
	t.Helper()
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.SetTestTimeout(30 * time.Second)
	w := fakes.NewWorld(tier)
	clients, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	clients.Results = pub
	env.RegisterWorkflowWithOptions(workflows.WorkItemLifecycle, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
	env.RegisterActivity(activities.New(clients, nil))
	return &harness{t: t, env: env, world: w}
}

func TestPushedResultOpensPullRequestOnce(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.PullRequestCalls, 1)
	r := h.world.PullRequestCalls[0]
	require.Equal(t, "WI-1", r.GetWorkItemId())
	require.Equal(t, "msn/wi-WI-1", r.GetBranch())
	require.Equal(t, "https://github.com/acme/app.git", r.GetRemote())
	require.Equal(t, "main", r.GetBaseBranch())
	require.Equal(t, "merged", r.GetHeadCommit())
	require.Equal(t, "acme", r.GetScope().GetTenantId())
}

// The release approval package carries the pull request (T2: a human approves the release).
func TestReleaseApprovalPackageShowsPullRequest(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T2, &pushingPublisher{})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", map[string]any{"approved": true})
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:tech-lead", map[string]any{"decision": "approved"})
	h.env.RegisterDelayedCallback(func() {
		rel := h.world.InboxByAction("release:")
		require.NotNil(t, rel)
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:release-mgr", Data: map[string]any{"decision": "approved", "inbox_item_id": rel.ID}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	result, _ := h.world.InboxByAction("release:").Package["result"].(map[string]any)
	require.NotNil(t, result)
	require.Equal(t, "msn/wi-WI-1", result["pushed_branch"])
	require.Equal(t, map[string]any{"number": float64(7), "url": "https://github.com/acme/app/pull/7", "state": "open", "repo": "acme/app"}, result["pull_request"])
}

func TestResultNotPushedOpensNoPullRequest(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &fakePublisher{})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Empty(t, h.world.PullRequestCalls)
}

func TestResultPushFailureIsRecordedAndNeverBlocks(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{pushErr: "git push: permission denied"})
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Empty(t, h.world.PullRequestCalls)
	require.True(t, h.world.HasEvent("work_item.result_push_failed"))
}

func TestPullRequestFailureOrSkipNeverBlocks(t *testing.T) {
	h := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h.world.Fail["OpenResultPullRequest"] = errors.New("platform down")
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.True(t, h.world.HasEvent("work_item.pull_request_failed"))

	h2 := newPRHarness(t, commonv1.RiskTier_RISK_TIER_T1, &pushingPublisher{})
	h2.world.PullRequestReply = &platformv1.ResultPullRequest{SkippedReason: "pull request not opened (APPROVAL_REQUIRED: approval required)"}
	h2.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res2 := h2.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res2.Status, res2.Reason)
	require.Len(t, h2.world.PullRequestCalls, 1)
	require.False(t, h2.world.HasEvent("work_item.pull_request_failed"))
}
