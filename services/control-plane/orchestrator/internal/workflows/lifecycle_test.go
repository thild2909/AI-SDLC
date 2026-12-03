package workflows_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type harness struct {
	t     *testing.T
	env   *testsuite.TestWorkflowEnvironment
	world *fakes.World
	// stageGates runs the wil-stage-gates version (requester approval at every stage); the other tests pin the legacy
	// tier-based gates they were written for.
	stageGates bool
}

func newHarness(t *testing.T, tier commonv1.RiskTier) *harness {
	t.Helper()
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.SetTestTimeout(30 * time.Second)
	w := fakes.NewWorld(tier)
	clients, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	env.RegisterWorkflowWithOptions(workflows.WorkItemLifecycle, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
	env.RegisterActivity(activities.New(clients, nil))
	return &harness{t: t, env: env, world: w}
}

func input(opts model.Options) model.WorkItemInput {
	if opts.GraphPollInterval == 0 {
		opts.GraphPollInterval = 10 * time.Millisecond
	}
	return model.WorkItemInput{
		Scope: model.Scope{TenantID: "acme", ProjectID: "p1", Principal: "user:alice"}, WorkItemID: "WI-1",
		Title: "Password reset", Description: "Users reset their password by email", RepoRef: "git://repo", BaseCommit: "abc123",
		TouchedPaths: []string{"src/auth/reset.ts"}, Options: opts,
	}
}

func (h *harness) signalAt(d time.Duration, name, actor string, data map[string]any) {
	h.env.RegisterDelayedCallback(func() { h.env.SignalWorkflow(name, model.SignalPayload{Actor: actor, Data: data}) }, d)
}

func (h *harness) run(in model.WorkItemInput) model.WorkItemResult {
	h.t.Helper()
	if !h.stageGates {
		h.env.OnGetVersion("wil-stage-gates", workflow.DefaultVersion, 1).Return(workflow.DefaultVersion)
	}
	h.env.ExecuteWorkflow(model.WorkItemLifecycleName, in)
	require.True(h.t, h.env.IsWorkflowCompleted())
	require.NoError(h.t, h.env.GetWorkflowError())
	var res model.WorkItemResult
	require.NoError(h.t, h.env.GetWorkflowResult(&res))
	h.assertCompletionInvariant()
	return res
}

func (h *harness) describe() model.DescribeState {
	h.t.Helper()
	v, err := h.env.QueryWorkflow(model.QueryDescribe)
	require.NoError(h.t, err)
	var d model.DescribeState
	require.NoError(h.t, v.Get(&d))
	return d
}

// assertCompletionInvariant: every `completed` task transition was made by the orchestrator, carries a gate summary
// hash, and that hash is the latest EvaluateGates result for the task with all_passed (invariant 2/3).
func (h *harness) assertCompletionInvariant() {
	_, tasks, _, _ := h.world.Snapshot()
	for _, r := range tasks {
		if r.To != "completed" {
			continue
		}
		require.Equal(h.t, "orchestrator", r.Actor, "completed by non-orchestrator: %+v", r)
		require.NotEmpty(h.t, r.GateHash, "completed without gate summary: %+v", r)
		require.True(h.t, r.GatesPassedBefore, "completed without passing gates: %+v", r)
	}
	require.Empty(h.t, h.world.GraphViolations(), "harness ran with a stale fencing token")
}

func transitionsOf(recs []fakes.TaskTransitionRec, task string) []fakes.TaskTransitionRec {
	var out []fakes.TaskTransitionRec
	for _, r := range recs {
		if r.TaskID == task {
			out = append(out, r)
		}
	}
	return out
}

func tos(recs []fakes.TaskTransitionRec) []string {
	var out []string
	for _, r := range recs {
		out = append(out, r.To)
	}
	return out
}

var fullPath = []string{"discovery", "clarifying", "specified", "planned", "in_progress", "verifying", "awaiting_approval", "releasing", "done"}

// ---------------------------------------------------------------------------------------------------------------

func TestHappyPathT1AutoPlanApproval(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:alice", map[string]any{"approved": true})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, domain.T1, res.Tier)
	wi, tasks, inbox, _ := h.world.Snapshot()
	require.Equal(t, fullPath, wi)
	require.Nil(t, h.world.InboxByAction("plan:"), "T1 plan approval is automatic")
	require.Nil(t, h.world.InboxByAction("release:"), "T1 SE2 release needs no human approval")
	require.NotNil(t, h.world.InboxByAction("spec:"))
	require.Len(t, inbox, 1)
	require.Equal(t, []string{"completed"}, tos(transitionsOf(tasks, "task-T-1")))
	require.Equal(t, []string{"completed"}, tos(transitionsOf(tasks, "task-T-2")))
	require.Equal(t, domain.TaskCompleted, res.Tasks["T-1"].Status)
	require.Equal(t, "task-T-1", res.Tasks["T-1"].PlatformID)
	require.Equal(t, 1, h.world.Consolidations)
	for _, e := range []string{"risk.assessed", "approval.decided", "graph.started", "task.completed", "work_item.done"} {
		require.True(t, h.world.HasEvent(e), "missing event %s", e)
	}
	d := h.describe()
	require.Equal(t, model.PhaseDone, d.Phase)
	require.Empty(t, d.PendingSignals)
}

func TestT2HumanSpecPlanReleaseApprovals(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.RunningPolls = 2                                                                                // exercise AwaitGraph polling
	h.signalAt(30*time.Minute, model.SignalSpecApproved, "agent:planner", map[string]any{"approved": true}) // ignored
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", map[string]any{"approved": true})
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:tech-lead", map[string]any{"decision": "approved"})
	h.env.RegisterDelayedCallback(func() {
		d := h.describe()
		require.Contains(t, d.PendingSignals, model.SignalApprovalDecided)
		require.Equal(t, model.PhaseAwaitReleaseApproval, d.Phase)
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:release-mgr", Data: map[string]any{"decision": "approved"}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	for _, a := range []string{"spec:", "plan:", "release:"} {
		require.NotNil(t, h.world.InboxByAction(a), "missing approval %s", a)
	}
	require.Equal(t, commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE2, h.world.InboxByAction("release:").SideEffect)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, fullPath, wi)
	d := h.describe()
	require.Len(t, d.Ignored, 1)
	require.Equal(t, "agent:planner", d.Ignored[0].Actor)
}

// More blocking questions than the per-round cap (4): the overflow is asked next round, never dropped
// (wil-question-carryover). Round 2's Clarify says "ready", yet the carried blocking questions still get asked.
func TestClarificationOverflowCarriedToNextRound(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	var qs []*aiv1.Question
	for i := 1; i <= 6; i++ {
		qs = append(qs, &aiv1.Question{QuestionId: fmt.Sprintf("q%d", i), Text: fmt.Sprintf("Question %d?", i), Blocking: true})
	}
	h.world.ClarifyScript = []fakes.ClarifyStep{{Ambiguity: 0.7, Questions: qs}}
	for i := 1; i <= 6; i++ {
		h.signalAt(time.Hour+time.Duration(i)*time.Minute, model.SignalAnswer, "user:po", map[string]any{"question_id": fmt.Sprintf("q%d", i), "answer": fmt.Sprintf("a%d", i)})
	}
	h.signalAt(3*time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Len(t, h.world.Questions(), 6, "q5 and q6 are asked in round 2")
	got := map[string]bool{}
	for _, qa := range h.world.ClarifyAnswered[len(h.world.ClarifyAnswered)-1] {
		got[qa.GetQuestionId()] = true
	}
	for i := 1; i <= 6; i++ {
		require.True(t, got[fmt.Sprintf("q%d", i)], "q%d answered", i)
	}
}

func TestClarificationLoopWithAnswers(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.ClarifyScript = []fakes.ClarifyStep{
		{Ambiguity: 0.7, Questions: []*aiv1.Question{{QuestionId: "q1", Text: "Which channel?", Blocking: true}, {QuestionId: "q2", Text: "Expiry?", Recommended: "15m"}}},
		{Ambiguity: 0.5, Questions: []*aiv1.Question{{QuestionId: "q3", Text: "Rate limit?"}}},
	}
	h.signalAt(time.Hour, model.SignalAnswer, "user:po", map[string]any{"question_id": "q2", "answer": "15 minutes"})
	h.signalAt(time.Hour+time.Minute, model.SignalAnswer, "user:po", map[string]any{"answer": "email"}) // unkeyed → q1
	h.env.RegisterDelayedCallback(func() {
		d := h.describe()
		require.Equal(t, model.PhaseClarifying, d.Phase)
		require.Equal(t, 2, d.ClarifyRounds)
		require.Contains(t, d.PendingSignals, model.SignalAnswer)
		require.InDelta(t, 0.5, d.Ambiguity, 1e-9)
		h.env.SignalWorkflow(model.SignalAnswer, model.SignalPayload{Actor: "user:po", Data: map[string]any{"question_id": "q3", "answer": "5/hour"}})
	}, 2*time.Hour)
	h.signalAt(3*time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 3, h.world.ClarifyCalls)
	last := h.world.ClarifyAnswered[2]
	require.Len(t, last, 3)
	got := map[string]string{}
	for _, qa := range last {
		got[qa.GetQuestionId()] = qa.GetAnswer()
	}
	require.Equal(t, map[string]string{"q1": "email", "q2": "15 minutes", "q3": "5/hour"}, got)
	require.Len(t, h.world.Questions(), 3)
}

func TestGateFailureNeedsFixRetryPass(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateFailures["task-T-1"] = 1
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	t1 := transitionsOf(tasks, "task-T-1")
	require.Equal(t, []string{"needs_fix", "completed"}, tos(t1))
	require.Greater(t, t1[1].Token, t1[0].Token, "repair must run under a NEW fencing token")
	require.Equal(t, 1, res.Tasks["T-1"].Attempt)
	require.True(t, h.world.HasEvent("task.needs_fix"))
}

func TestRepeatedFailureEscalatesThenCancel(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateFailures["task-T-1"] = 100
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{RepairLoops: 2}))

	require.Equal(t, model.StatusCancelled, res.Status)
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"needs_fix", "needs_fix", "escalated", "cancelled"}, tos(transitionsOf(tasks, "task-T-1")))
	require.NotNil(t, h.world.InboxByAction("escalation"))
	require.Equal(t, 1, h.world.Consolidations, "lessons of a cancelled item that executed work are consolidated (wil-terminal-consolidate)")
	require.True(t, h.world.HasEvent("memory.consolidated"))
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "cancelled", wi[len(wi)-1])
	require.NotContains(t, tos(tasks), "completed")
}

func TestRepeatedFailureEscalatesThenHumanRetryPasses(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateFailures["task-T-1"] = 2
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "retry", "comment": "mock the mailer"})
	res := h.run(input(model.Options{RepairLoops: 2}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"needs_fix", "needs_fix", "escalated", "ready", "completed"}, tos(transitionsOf(tasks, "task-T-1")))
}

func TestCancellationWhileAwaitingSpecApproval(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.signalAt(time.Hour, model.SignalCancel, "user:po", map[string]any{"reason": "deprioritised"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status)
	require.Equal(t, "deprioritised", res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"discovery", "clarifying", "cancelled"}, wi)
	require.True(t, h.world.HasEvent("work_item.cancelled"))
}

func TestCancellationMidRunCompensatesLeasesAndGraph(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	// parallel tasks: T-1 gets a lease while T-3 blocks on a human question
	h.world.Plan.Tasks = append(h.world.Plan.Tasks, &aiv1.PlannedTask{Id: "T-3", Role: commonv1.AgentRole_AGENT_ROLE_DOCS, Title: "Docs", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, OwnershipPaths: []string{"docs/**"}})
	h.world.NeedsInput["T-3"] = "Which docs site?"
	h.world.HoldUntil["T-3"] = 2
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.env.RegisterDelayedCallback(func() {
		d := h.describe()
		require.Len(t, h.queryLeases(), 1)
		require.Equal(t, model.PhaseInProgress, d.Phase)
		require.Contains(t, d.PendingSignals, model.SignalAnswer)
		h.env.SignalWorkflow(model.SignalCancel, model.SignalPayload{Actor: "user:po", Data: map[string]any{"reason": "stop"}})
	}, 5*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusCancelled, res.Status)
	_, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"cancelled"}, tos(transitionsOf(tasks, "task-T-1")), "leased task released on cancel")
	require.Equal(t, domain.TaskCancelled, res.Tasks["T-2"].Status)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "cancelled", wi[len(wi)-1])
	require.True(t, h.world.HasEvent("work_item.cancelled"))
}

func TestApprovalTimeoutEscalatesThenExpires(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	res := h.run(input(model.Options{ApprovalTimeout: time.Hour, EscalationTimeout: 2 * time.Hour}))

	require.Equal(t, model.StatusExpired, res.Status)
	require.NotNil(t, h.world.InboxByAction("escalation"), "timeout must escalate")
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "rejected", wi[len(wi)-1], "expired spec approval rejects the work item (never auto-approved)")
}

func TestApprovalTimeoutEscalatesThenLateApprovalProceeds(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.signalAt(90*time.Minute, model.SignalSpecApproved, "user:po", nil) // after the 1h timeout, within escalation
	res := h.run(input(model.Options{ApprovalTimeout: time.Hour, EscalationTimeout: 2 * time.Hour}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.NotNil(t, h.world.InboxByAction("escalation"))
}

func TestNoTaskCompletedWithoutPassingGates(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GateNotRun["task-T-1"] = true // platform says all_passed but G2 is not_run
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(5*time.Hour, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "cancel"})
	res := h.run(input(model.Options{RepairLoops: 1}))

	require.Equal(t, model.StatusCancelled, res.Status)
	_, tasks, _, _ := h.world.Snapshot()
	for _, r := range tasks {
		require.NotEqual(t, "completed", r.To, "not_run must never count as passed")
	}
	require.Contains(t, res.Tasks["T-1"].LastFailure, "G2")
}

func TestClarificationTimeoutEscalatesAndExpires(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.ClarifyScript = []fakes.ClarifyStep{{Ambiguity: 0.9, Questions: []*aiv1.Question{{QuestionId: "q1", Text: "What?", Blocking: true}}}}
	res := h.run(input(model.Options{AnswerTimeout: time.Hour, EscalationTimeout: time.Hour}))

	require.Equal(t, model.StatusExpired, res.Status)
	require.NotNil(t, h.world.InboxByAction("escalation"))
}

func TestGraphNeedsInputInterruptAnswered(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.NeedsInput["T-1"] = "Use SES or SMTP?"
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalAnswer, "user:dev", map[string]any{"answer": "SES"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	qs := h.world.Questions()
	require.Len(t, qs, 1)
	require.Equal(t, "task-T-1", qs[0].TaskID)
	require.Equal(t, "Use SES or SMTP?", qs[0].Text)
}

func TestLeaseExpiredSignalRecoversWithNewToken(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.Plan.Tasks = append(h.world.Plan.Tasks, &aiv1.PlannedTask{Id: "T-3", Role: commonv1.AgentRole_AGENT_ROLE_DOCS, Title: "Docs", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, OwnershipPaths: []string{"docs/**"}})
	h.world.NeedsInput["T-3"] = "Which docs site?"
	h.world.HoldUntil["T-3"] = 2 // T-3 asks its question only after T-1 got its lease
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.env.RegisterDelayedCallback(func() {
		leases := h.queryLeases()
		require.Len(t, leases, 1)
		require.Equal(t, "acme", leases[0].TenantID)
		h.world.ExpireLease("task-T-1")
		h.env.SignalWorkflow(model.SignalLeaseExpired, model.LeaseExpiredSignal{TaskID: "T-1", FencingToken: leases[0].FencingToken})
		h.env.SignalWorkflow(model.SignalAnswer, model.SignalPayload{Actor: "user:dev", Data: map[string]any{"answer": "mkdocs"}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	t1 := transitionsOf(tasks, "task-T-1")
	require.Equal(t, []string{"recovering", "completed"}, tos(t1))
	require.Greater(t, t1[1].Token, t1[0].Token, "recovery must issue a NEW fencing token")
}

// wil-lease-recovery-stale: the platform refuses the recovery transition (the old lease was superseded / is gone);
// the workflow must still treat the task as recovering and continue under a NEW token instead of keeping the dead one.
func TestLeaseRecoveryRefusedAsStaleStillRecovers(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.Plan.Tasks = append(h.world.Plan.Tasks, &aiv1.PlannedTask{Id: "T-3", Role: commonv1.AgentRole_AGENT_ROLE_DOCS, Title: "Docs", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, OwnershipPaths: []string{"docs/**"}})
	h.world.NeedsInput["T-3"] = "Which docs site?"
	h.world.HoldUntil["T-3"] = 2
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.env.RegisterDelayedCallback(func() {
		leases := h.queryLeases()
		require.Len(t, leases, 1)
		h.world.ExpireLease("task-T-1")
		h.world.StaleOnRecover["task-T-1"] = true
		h.env.SignalWorkflow(model.SignalLeaseExpired, model.LeaseExpiredSignal{TaskID: "T-1", FencingToken: leases[0].FencingToken})
		h.env.SignalWorkflow(model.SignalAnswer, model.SignalPayload{Actor: "user:dev", Data: map[string]any{"answer": "mkdocs"}})
	}, 3*time.Hour)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	t1 := transitionsOf(tasks, "task-T-1")
	require.Equal(t, []string{"recovering", "completed"}, tos(t1))
	require.Greater(t, t1[1].Token, t1[0].Token, "after a refused recovery the task must continue under a NEW fencing token")
}

func TestPausedHarnessSessionResumesUnderNewToken(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.PauseOnce["T-1"] = true // the runner executing T-1 is lost mid-task: the graph re-requests the lease
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := h.world.Snapshot()
	t1 := transitionsOf(tasks, "task-T-1")
	require.Equal(t, []string{"recovering", "completed"}, tos(t1))
	require.Greater(t, t1[1].Token, t1[0].Token, "a resumed session must run under a NEW, larger fencing token")
}

func (h *harness) queryLeases() []model.LeaseView {
	v, err := h.env.QueryWorkflow(model.QueryLeases)
	require.NoError(h.t, err)
	var out []model.LeaseView
	require.NoError(h.t, v.Get(&out))
	return out
}

func TestPolicyDenyIsNotRetriedAndFailsClosed(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	st, _ := status.New(codes.PermissionDenied, "denied").WithDetails(&commonv1.Error{Code: commonv1.ErrorCode_ERROR_CODE_POLICY_DENY, Message: "tenant policy", Retryable: true})
	h.world.Fail["AssessRisk"] = st.Err()
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusFailed, res.Status)
	require.Contains(t, res.Reason, "ERROR_CODE_POLICY_DENY")
	require.Equal(t, 1, h.world.CallCount("AssessRisk"), "POLICY_DENY must not be retried even when flagged retryable")
}

func TestTransientErrorsAreRetried(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.Fail["Clarify"] = status.Error(codes.Unavailable, "ai restarting")
	h.world.FailTimes["Clarify"] = 2
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 3, h.world.CallCount("Clarify"))
}

func TestReleaseRejectedRequestsChanges(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:rm", map[string]any{"decision": "changes_requested", "comment": "add rollback note"})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusChangesRequested, res.Status)
	require.Contains(t, res.Reason, "add rollback note")
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "in_progress", wi[len(wi)-1], "changes requested keeps the item for rework (not cancelled)")
	require.Equal(t, "cancelled", h.world.GraphStatus(res.ThreadID), "the graph thread is released")
}

// Pre-production release gates fail at T1: nothing was deployed, so nothing is rolled back (wil-release-pending) —
// the item stays `releasing` and a human is paged.
func TestReleaseVerificationFailureKeepsReleasingAndEscalates(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.ReleasePass = false
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusReleasePending, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "releasing", wi[len(wi)-1])
	require.NotContains(t, wi, "done")
	require.NotContains(t, wi, "rolled_back")
	require.NotNil(t, h.world.InboxByAction("escalation"))
}

func TestT3PlanMustBeContractFirstWithConsensus(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	// G0 discovery sign-off (wil-discovery-signoff)
	h.signalAt(30*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.world.Plan = fakes.DefaultPlan(commonv1.RiskTier_RISK_TIER_T2) // no contract node, no consensus
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusFailed, res.Status)
	require.Contains(t, res.Reason, "contract-first")
	require.Contains(t, res.Reason, "consensus")
	require.Equal(t, 2, h.world.PlanCalls, "bounded re-planning")
	require.Equal(t, 0, h.world.Upserts, "an invalid plan is never sealed")
	wi, _, _, _ := h.world.Snapshot()
	// `specified → rejected` is not a platform transition (only clarifying → rejected): the item is cancelled
	require.Equal(t, "cancelled", wi[len(wi)-1], "a critic-rejected plan must not leave the work item `specified`")
	require.True(t, h.world.HasEvent("work_item.failed"))
}

func TestHumanPlanRejectionSettlesWorkItem(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", map[string]any{"decision": "rejected", "comment": "wrong split"})
	res := h.run(input(model.Options{MaxPlanAttempts: 1}))

	require.Equal(t, model.StatusRejected, res.Status)
	wi, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, []string{"discovery", "clarifying", "specified", "cancelled"}, wi)
	require.Empty(t, tasks, "nothing was leased")
	for _, ts := range res.Tasks {
		require.Equal(t, domain.TaskCancelled, ts.Status)
	}
	require.True(t, h.world.HasEvent("work_item.rejected"))
}

// A failure while a task holds a lease (here: the platform refuses the completion transition) must release the
// lease, stop the graph thread and settle the work item — LeaseRecovery only sweeps RUNNING lifecycles.
func TestFailureMidExecutionReleasesTasksGraphAndWorkItem(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.Fail["TransitionTask"] = status.Error(codes.InvalidArgument, "task record locked") // non-retryable
	h.world.FailTimes["TransitionTask"] = 1
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusFailed, res.Status)
	wi, tasks, _, _ := h.world.Snapshot()
	require.Equal(t, "cancelled", wi[len(wi)-1])
	require.Equal(t, []string{"cancelled"}, tos(transitionsOf(tasks, "task-T-1")), "the leased task is released")
	require.Equal(t, domain.TaskCancelled, res.Tasks["T-1"].Status)
	require.Equal(t, domain.TaskCancelled, res.Tasks["T-2"].Status)
	require.Equal(t, "cancelled", h.world.GraphStatus(res.ThreadID), "the LangGraph thread is stopped")
	require.NotNil(t, h.world.InboxByAction("escalation"))
	require.True(t, h.world.HasEvent("work_item.failed"))
}

func TestT3ContractFirstHappyPathSE4Release(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	// G0 discovery sign-off (wil-discovery-signoff)
	h.signalAt(30*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.world.Plan.Tasks[2].SideEffectClass = commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE4
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:architect", nil)
	h.signalAt(150*time.Minute, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "approved"}) // design review of T-0's contract (wil-design-review)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:cab", map[string]any{"approved": true})
	res := h.run(input(model.Options{}))

	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	rel := h.world.InboxByAction("release:")
	require.NotNil(t, rel)
	require.Equal(t, commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE4, rel.SideEffect)
	_, tasks, _, _ := h.world.Snapshot()
	// contract-first: the architect node completes before the developer node is leased
	order := []string{}
	for _, r := range tasks {
		if r.To == "completed" {
			order = append(order, r.TaskID)
		}
	}
	require.Equal(t, []string{"task-T-0", "task-T-1", "task-T-2"}, order)
}

func TestGraphFailureRestartsBounded(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GraphFailOnce = true
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
}

// wil-graph-process-restart: runs lost to AI-service restarts (deploys) resume without escalating; real failures still do.
func TestGraphProcessRestartsDoNotEscalate(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GraphFailTimes = 5
	h.world.GraphFailReason = "error: graph run stopped before completion (process restart?)"
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.NotContains(t, h.world.Events, "work_item.escalated", "process restarts must not escalate")
	require.Contains(t, h.world.Events, "graph.resumed_after_restart")
}

func TestRealGraphFailuresStillEscalate(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	h.world.GraphFailTimes = 3
	h.world.GraphFailReason = "T-1: failed (node crashed)"
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:dev", map[string]any{"decision": "retry"})
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Contains(t, h.world.Events, "work_item.escalated")
	require.NotContains(t, h.world.Events, "graph.resumed_after_restart")
}

func TestInvalidInputFailsFast(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T1)
	in := input(model.Options{})
	in.Title = ""
	h.env.ExecuteWorkflow(model.WorkItemLifecycleName, in)
	require.True(t, h.env.IsWorkflowCompleted())
	err := h.env.GetWorkflowError()
	require.Error(t, err)
	require.True(t, strings.Contains(err.Error(), "title"))
}
