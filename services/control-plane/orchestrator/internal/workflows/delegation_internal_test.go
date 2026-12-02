package workflows

import (
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/domain"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
)

// delegationProbe is what the test workflow observed while the first child was running.
type delegationProbe struct {
	Delegations     []model.DelegationState
	OpenOfParent    []string
	LeaseConflict   string
	Verdict         map[string]any
	ResultNodeHeads []string
}

// delegationTestWorkflow runs the REAL delegation code of the lifecycle (signal loop, validation, platform
// registration, lease, harness session, gates, settlement) on a lifecycle positioned in execution with T-1 leased.
func delegationTestWorkflow(ctx workflow.Context, in model.WorkItemInput, want int) (delegationProbe, error) {
	s := &lifecycle{in: in, opt: in.Options.WithDefaults(), phase: model.PhaseInProgress, status: model.StatusRunning, tier: domain.T2, tasks: map[string]*domain.TaskState{}}
	s.plan = domain.Plan{PlanHash: "ph-1", Tasks: []domain.PlannedTask{
		{ID: "T-1", Role: "developer", OwnershipPaths: []string{"src/auth/**"}, SideEffect: "SE2", Budget: &domain.Budget{Tokens: 100_000, USD: 4, WallClockSec: 3600}},
		{ID: "T-2", Role: "qa", DependsOn: []string{}, OwnershipPaths: []string{"src/auth/tests/**"}, SideEffect: "SE1"},
	}}
	s.tasks["T-1"] = &domain.TaskState{ID: "T-1", PlatformID: "task-T-1", Status: domain.TaskLeased, FencingToken: 7, MaxAttempts: 2}
	s.tasks["T-2"] = &domain.TaskState{ID: "T-2", PlatformID: "task-T-2", Status: domain.TaskPending, MaxAttempts: 2}
	s.delegV = workflow.GetVersion(ctx, changeDelegation, workflow.DefaultVersion, versionDelegation)
	if err := s.startDelegation(ctx); err != nil {
		return delegationProbe{}, err
	}
	var p delegationProbe
	if err := workflow.Await(ctx, func() bool {
		for _, d := range s.delegations {
			if d.Status == domain.DelegationRunning && d.Depth == 1 {
				return true
			}
		}
		return false
	}); err != nil {
		return p, err
	}
	p.OpenOfParent = s.openDelegationsOf("task-T-1")
	p.LeaseConflict = s.delegatedPathConflict(s.tasks["T-2"])
	v, err := s.verifyTask(ctx, s.tasks["T-1"], model.GraphNode{TaskID: "T-1"})
	if err != nil {
		return p, err
	}
	p.Verdict = v
	if err := workflow.Await(ctx, func() bool {
		if len(s.delegations) < want {
			return false
		}
		for _, d := range s.delegations {
			if domain.DelegationOpen(d.Status) {
				return false
			}
		}
		return true
	}); err != nil {
		return p, err
	}
	for _, d := range s.delegations {
		p.Delegations = append(p.Delegations, *d)
	}
	for _, n := range s.delegatedResultNodes() {
		p.ResultNodeHeads = append(p.ResultNodeHeads, n.TaskID)
	}
	return p, nil
}

func dreq(key, role, goal string, token int64, paths ...string) model.DelegationRequest {
	return model.DelegationRequest{TenantID: "acme", WorkItemID: "WI-1", ParentTaskID: "task-T-1", ParentFencingToken: token, IdempotencyKey: key, Role: role,
		Goal: goal, OwnershipPaths: paths, SideEffect: "SE1", Budget: domain.Budget{Tokens: 80_000, USD: 1},
		ContractJSON: `{"taskId":"","goal":"` + goal + `","role":"AGENT_ROLE_QA","acceptance":[{"acId":"T-1-D1-AC1","statement":"401 tested"}]}`, RequestedBy: "agent:developer:run-1"}
}

func TestDelegationLifecycleInTemporal(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.SetTestTimeout(30 * time.Second)
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T2)
	clients, stop := fakes.StartBufconn(w)
	defer stop()
	dt, sess := &fakes.DelegatedTasks{}, &fakes.Sessions{Delay: 300 * time.Millisecond}
	clients.DelegatedTasks, clients.Sessions = dt, sess
	env.RegisterWorkflow(delegationTestWorkflow)
	env.RegisterActivity(activities.New(clients, nil))
	env.RegisterDelayedCallback(func() {
		env.SignalWorkflow(model.SignalDelegateTask, dreq("k1", "qa", "write the login tests", 7, "src/auth/tests/unit/**"))
		env.SignalWorkflow(model.SignalDelegateTask, dreq("k1", "qa", "write the login tests", 7, "src/auth/tests/unit/**")) // duplicate
		env.SignalWorkflow(model.SignalDelegateTask, dreq("k2", "qa", "stale", 6, "src/auth/x/**"))
		env.SignalWorkflow(model.SignalDelegateTask, dreq("k3", "qa", "overlap", 7, "src/auth/tests/unit/a.ts"))
		env.SignalWorkflow(model.SignalDelegateTask, dreq("k4", "docs", "escalate the docs", 7, "src/auth/README.md"))
		env.SignalWorkflow(model.SignalDelegateTask, dreq("k5", "release", "ship", 7, "src/auth/y/**"))
	}, time.Millisecond)
	env.ExecuteWorkflow(delegationTestWorkflow, model.WorkItemInput{Scope: model.Scope{TenantID: "acme", ProjectID: "p1"}, WorkItemID: "WI-1",
		Options: model.Options{GraphPollInterval: 20 * time.Millisecond, Delegation: &model.DelegationOptions{Enabled: true}}}, 5)
	require.True(t, env.IsWorkflowCompleted())
	require.NoError(t, env.GetWorkflowError())
	var p delegationProbe
	require.NoError(t, env.GetWorkflowResult(&p))

	byKey := map[string]model.DelegationState{}
	for _, d := range p.Delegations {
		byKey[d.IdempotencyKey] = d
	}
	require.Len(t, p.Delegations, 5, "the duplicate request is not a second delegation")
	k1 := byKey["k1"]
	require.Equal(t, domain.DelegationCompleted, k1.Status, k1.Reason)
	require.Equal(t, "task-dg-1", k1.ChildTaskID)
	require.Equal(t, 1, k1.Depth)
	require.Equal(t, int64(50_000), k1.Budget.Tokens, "budget inherited: half of the parent's planned tokens")
	require.NotEmpty(t, k1.HeadCommit)
	require.NotEmpty(t, k1.GateSummary)
	require.Contains(t, byKey["k2"].Reason, "stale parent fencing token")
	require.Contains(t, byKey["k3"].Reason, "overlaps open sub-task")
	require.Contains(t, byKey["k5"].Reason, "cannot be delegated")
	require.Equal(t, domain.DelegationFailed, byKey["k4"].Status)
	require.Contains(t, byKey["k4"].Reason, "escalated")

	// while the child ran: the parent could not be verified and the child's paths were not leasable
	require.NotEmpty(t, p.OpenOfParent)
	require.Contains(t, p.LeaseConflict, "delegated to open sub-task")
	require.Equal(t, "rejected", p.Verdict["verdict"])
	require.Equal(t, []string{"task-dg-1"}, p.ResultNodeHeads)

	// the child ran under the orchestrator's lease with the orchestrator-set identity, scope and granted budget
	require.Len(t, sess.Started, 2)
	ct := sess.Started[0].GetContract()
	require.Equal(t, "task-dg-1", ct.GetTaskId())
	require.Equal(t, "WI-1", ct.GetWorkItemId())
	require.Equal(t, "acme", ct.GetScope().GetTenantId())
	require.Empty(t, ct.GetContractHash(), "the harness seals the child contract")
	require.Equal(t, []string{"src/auth/tests/unit/**"}, ct.GetOwnershipPaths())
	require.Equal(t, int64(50_000), ct.GetBudget().GetTokens())
	require.Greater(t, sess.Started[0].GetFencingToken(), int64(0))

	// platform: child completed by the orchestrator with the gate hash; the failed child was cancelled
	_, tasks, _, events := w.Snapshot()
	var completed, cancelled bool
	for _, tr := range tasks {
		if tr.TaskID == "task-dg-1" && tr.To == "completed" && tr.GatesPassedBefore {
			completed = true
		}
		if tr.TaskID == "task-dg-4" && tr.To == "cancelled" {
			cancelled = true
		}
	}
	require.True(t, completed, "child completion goes through gates (invariant 2)")
	require.True(t, cancelled)
	require.Contains(t, events, "task.delegated")
	require.Contains(t, events, "task.delegation_rejected")
	require.Contains(t, events, "delegation.completed")
	require.Len(t, dt.Added, 2)
}

func TestDelegationRefusedWhenDisabled(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T2)
	clients, stop := fakes.StartBufconn(w)
	defer stop()
	env.RegisterActivity(activities.New(clients, nil))
	wf := func(ctx workflow.Context, in model.WorkItemInput) ([]model.DelegationState, error) {
		s := &lifecycle{in: in, opt: in.Options.WithDefaults(), phase: model.PhaseInProgress, tasks: map[string]*domain.TaskState{}}
		s.delegV = versionDelegation
		if err := s.startDelegation(ctx); err != nil {
			return nil, err
		}
		_ = workflow.Await(ctx, func() bool { return len(s.delegations) == 1 })
		return []model.DelegationState{*s.delegations[0]}, nil
	}
	env.RegisterWorkflowWithOptions(wf, workflow.RegisterOptions{Name: "delegation-disabled"})
	env.RegisterDelayedCallback(func() { env.SignalWorkflow(model.SignalDelegateTask, dreq("k1", "qa", "x", 7, "src/a/**")) }, time.Millisecond)
	env.ExecuteWorkflow("delegation-disabled", model.WorkItemInput{Scope: model.Scope{TenantID: "acme"}, WorkItemID: "WI-1"})
	require.NoError(t, env.GetWorkflowError())
	var ds []model.DelegationState
	require.NoError(t, env.GetWorkflowResult(&ds))
	require.Equal(t, domain.DelegationRejected, ds[0].Status)
	require.Contains(t, ds[0].Reason, "not enabled")
}
