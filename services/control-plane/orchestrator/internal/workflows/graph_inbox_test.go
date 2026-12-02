package workflows_test

import (
	"context"
	"sync"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
)

// wil-graph-inbox-items: a harness escalation the harness already put in the Inbox is decided on THAT item — the
// orchestrator must not open a second ("graph interrupt") question, and the decision reaches the graph.
func TestHarnessEscalationDecidedOnItsOwnInboxItem(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = "agent stuck: tests cannot run"
	h.world.NeedsInputKind["T-1"] = model.InputKindEscalation
	h.world.NeedsInputInbox["T-1"] = true
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "retry", "comment": "use pytest -q"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Empty(t, h.world.Questions(), "no second question for a harness-opened Inbox item")
	ans := h.world.GraphAnswers["T-1"]
	require.Len(t, ans, 1)
	require.Equal(t, "retry", ans[0]["decision"])
	require.Equal(t, "use pytest -q", ans[0]["comment"])
	require.Equal(t, 1, res.Tasks["T-1"].Attempt, "a harness escalation retry counts against the repair budget")
}

func TestHarnessEscalationCancelStopsTheWorkItem(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = "agent stuck"
	h.world.NeedsInputKind["T-1"] = model.InputKindEscalation
	h.world.NeedsInputInbox["T-1"] = true
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalApprovalDecided, "autopilot:user:ann", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	require.Equal(t, "cancel", h.world.GraphAnswers["T-1"][0]["decision"], "cancel must reach the graph (not be re-run as guidance)")
	require.Empty(t, h.world.Questions())
}

// Harness escalations answered "retry" are bounded: at the repair limit the orchestrator escalates once more.
func TestHarnessEscalationRetriesAreBoundedByTheRepairBudget(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = "agent stuck"
	h.world.NeedsInputKind["T-1"] = model.InputKindEscalation
	h.world.NeedsInputInbox["T-1"] = true
	h.world.NeedsInputTimes["T-1"] = 5
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalApprovalDecided, "autopilot:user:ann", map[string]any{"decision": "retry"})
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "autopilot:user:ann", map[string]any{"decision": "retry"})
	h.signalAt(4*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "cancel"}) // repair-limit escalation
	res := h.run(input(model.Options{RepairLoops: 2}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	require.Contains(t, res.Reason, "repair limit")
	require.Len(t, h.world.GraphAnswers["T-1"], 1, "the second retry hit the limit and was not handed to the graph")
	found := false
	for _, e := range h.world.Escalations {
		if e.GetTaskId() == "task-T-1" {
			found = true
		}
	}
	require.True(t, found, "repair-limit escalation targets the task")
}

// A graph gate approval (needs_human) is a real approval with the task's side-effect class, not a question.
func TestGateApprovalIsARealApproval(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = "Approve running T-1 (developer, SE2)"
	h.world.NeedsInputKind["T-1"] = model.InputKindApproval
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "approved"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Empty(t, h.world.Questions())
	a := h.world.InboxByAction("task:task-T-1")
	require.NotNil(t, a)
	require.Equal(t, commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE2, a.SideEffect)
	require.Equal(t, "approved", h.world.GraphAnswers["T-1"][0]["decision"])
}

// wil-wait-lease-renewal: a lease held by another task is renewed while the workflow waits for a decision.
func TestLeasesRenewedWhileWaitingForADecision(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.Plan.Tasks = append(h.world.Plan.Tasks, &aiv1.PlannedTask{Id: "T-3", Role: commonv1.AgentRole_AGENT_ROLE_DOCS, Title: "Docs", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, OwnershipPaths: []string{"docs/**"}})
	h.world.NeedsInput["T-3"] = "Which docs site?"
	h.world.NeedsInputKind["T-3"] = model.InputKindEscalation
	h.world.NeedsInputInbox["T-3"] = true
	h.world.HoldUntil["T-3"] = 2 // T-3 escalates only after T-1 got its lease
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	var claimsAtWait int
	h.env.RegisterDelayedCallback(func() {
		require.Len(t, h.queryLeases(), 1)
		claimsAtWait = h.world.CallCount("ClaimTask")
	}, 90*time.Minute)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:dev", map[string]any{"decision": "retry"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Greater(t, h.world.CallCount("ClaimTask")-claimsAtWait, 100, "T-1's lease must be renewed every TTL/3 during the 90 min wait")
}

// ---- wil-publish-result

type fakePublisher struct {
	mu  sync.Mutex
	got []model.PublishResultIn
}

func (p *fakePublisher) PublishResult(_ context.Context, in model.PublishResultIn) (model.PublishResultOut, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.got = append(p.got, in)
	return model.PublishResultOut{Published: true, Branch: "refs/heads/wi/" + in.WorkItemID, HeadCommit: "merged", BaseCommit: in.BaseCommit, ChangeSetID: "cs-1", Files: 2}, nil
}

func newPublishingHarness(t *testing.T, pub activities.ResultPublisher) *harness {
	t.Helper()
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.SetTestTimeout(30 * time.Second)
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T1)
	clients, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	clients.Results = pub
	env.RegisterWorkflowWithOptions(workflows.WorkItemLifecycle, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
	env.RegisterActivity(activities.New(clients, nil))
	return &harness{t: t, env: env, world: w}
}

func TestResultPublishedOnceEveryTaskIsVerified(t *testing.T) {
	pub := &fakePublisher{}
	h := newPublishingHarness(t, pub)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, pub.got, 1)
	in := pub.got[0]
	require.Equal(t, "WI-1", in.WorkItemID)
	require.Equal(t, "abc123", in.BaseCommit)
	require.Equal(t, []model.ResultHead{
		{TaskID: "T-1", PlatformID: "task-T-1", Role: "developer", HeadCommit: "head-T-1"},
		{TaskID: "T-2", PlatformID: "task-T-2", Role: "qa", HeadCommit: "head-T-2"},
	}, in.Heads)
	require.True(t, h.world.HasEvent("work_item.result_published"))
}

func TestResultPublishingNotConfiguredNeverBlocks(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.True(t, h.world.HasEvent("work_item.result_not_published"))
}

// failingPublisher refuses the first n publishes (e.g. a merge conflict between task heads), then publishes.
type failingPublisher struct {
	fakePublisher
	refuse int
}

func (p *failingPublisher) PublishResult(ctx context.Context, in model.PublishResultIn) (model.PublishResultOut, error) {
	p.mu.Lock()
	if p.refuse > 0 {
		p.refuse--
		p.got = append(p.got, in)
		p.mu.Unlock()
		return model.PublishResultOut{Reason: "merge conflict between head-T-1 and head-T-2 in src/a.go"}, nil
	}
	p.mu.Unlock()
	return p.fakePublisher.PublishResult(ctx, in)
}

// A configured publisher that cannot integrate the task heads blocks the release (wil-publish-blocking): a human
// decides retry | cancel; nothing is released without an integrated result.
func TestResultIntegrationFailureBlocksUntilRetry(t *testing.T) {
	pub := &failingPublisher{refuse: 1}
	h := newPublishingHarness(t, pub)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.env.RegisterDelayedCallback(func() {
		esc := h.world.InboxByAction("escalation")
		require.NotNil(t, esc, "the failed integration is escalated")
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:lead", Data: map[string]any{"decision": "retry", "inbox_item_id": esc.ID}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, pub.got, 2, "published again after Retry")
	require.True(t, h.world.HasEvent("work_item.result_not_published"))
	require.True(t, h.world.HasEvent("work_item.result_published"))
}

func TestResultIntegrationFailureCancelStopsRelease(t *testing.T) {
	pub := &failingPublisher{refuse: 5}
	h := newPublishingHarness(t, pub)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.env.RegisterDelayedCallback(func() {
		esc := h.world.InboxByAction("escalation")
		require.NotNil(t, esc)
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:lead", Data: map[string]any{"decision": "cancel", "inbox_item_id": esc.ID}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.NotContains(t, wi, "releasing")
	require.NotContains(t, wi, "done")
}
