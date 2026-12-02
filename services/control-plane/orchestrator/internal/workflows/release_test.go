package workflows_test

import (
	"context"
	"errors"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/deploy"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/converter"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type relHarness struct {
	t       *testing.T
	env     *testsuite.TestWorkflowEnvironment
	world   *fakes.World
	rel     *fakes.ReleaseWorld
	rec     *deploy.Recorder
	signals []string // external signals (workflow ids)
	// rolledBack: workflow ids that received release_rolled_back
	rolledBack []string
}

func newRelHarness(t *testing.T) *relHarness {
	t.Helper()
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	env.SetTestTimeout(30 * time.Second)
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T3)
	clients, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	rec := &deploy.Recorder{}
	acts := activities.New(clients, nil)
	acts.Drivers = deploy.NewRegistry(deploy.LocalProcess{}, deploy.Noop{Rec: rec})
	acts.Sleep = func(context.Context, time.Duration) error { return nil }
	env.RegisterWorkflowWithOptions(workflows.ReleaseWorkflow, workflow.RegisterOptions{Name: model.ReleaseWorkflowName})
	env.RegisterWorkflowWithOptions(workflows.RollbackWorkflow, workflow.RegisterOptions{Name: model.RollbackWorkflowName})
	env.RegisterActivity(acts)
	h := &relHarness{t: t, env: env, world: w, rel: w.Rel, rec: rec}
	env.OnSignalExternalWorkflow(mock.Anything, mock.Anything, mock.Anything, model.SignalReleaseVerified, mock.Anything).Return(
		func(_ string, id, _ string, _ string, _ any) error { h.signals = append(h.signals, id); return nil })
	env.OnSignalExternalWorkflow(mock.Anything, mock.Anything, mock.Anything, model.SignalReleaseRolledBack, mock.Anything).Return(
		func(_ string, id, _ string, _ string, _ any) error {
			h.rolledBack = append(h.rolledBack, id)
			return nil
		})
	return h
}

func relInput() model.ReleaseInput {
	return model.ReleaseInput{Scope: model.Scope{TenantID: "acme", ProjectID: "p1", Principal: "user:rm"}, ReleaseID: "rel_1", DeploymentID: "dep_1"}
}

func (h *relHarness) signalAt(d time.Duration, name, actor string, data map[string]any) {
	h.env.RegisterDelayedCallback(func() { h.env.SignalWorkflow(name, model.SignalPayload{Actor: actor, Data: data}) }, d)
}

func (h *relHarness) run(wf string, in any) model.ReleaseResult {
	h.t.Helper()
	h.env.OnGetVersion("wil-stage-gates", workflow.DefaultVersion, 1).Return(workflow.DefaultVersion) // legacy gates
	h.env.ExecuteWorkflow(wf, in)
	require.True(h.t, h.env.IsWorkflowCompleted())
	require.NoError(h.t, h.env.GetWorkflowError())
	var res model.ReleaseResult
	require.NoError(h.t, h.env.GetWorkflowResult(&res))
	return res
}

func evidenceKinds(h *relHarness) map[string]bool {
	_, ev, _, _ := h.rel.Snapshot()
	out := map[string]bool{}
	for _, e := range ev {
		out[e.GetKind()] = e.GetPassed()
	}
	return out
}

// ---------------------------------------------------------------------------------------------------------------

func TestReleaseHappyPathTwoPersonApproval(t *testing.T) {
	h := newRelHarness(t)
	h.signalAt(time.Hour, model.SignalApprovalDecided, "user:alice", map[string]any{"approved": true, "inbox_item_id": "q-dep_1"})
	res := h.run(model.ReleaseWorkflowName, relInput())

	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	tr, _, rb, _ := h.rel.Snapshot()
	require.Equal(t, []string{"approved", "deploying", "verifying", "released"}, tr)
	require.Empty(t, rb)
	require.Equal(t, map[string]bool{"smoke": true, "canary": true, "telemetry": true}, evidenceKinds(h))
	require.Len(t, res.EvidenceIDs, 3)
	require.Equal(t, []string{"wi-acme-WI-1"}, h.signals, "only items still releasing are notified (WI-2 is done)")
	runs := h.rec.Runs("dep_1")
	require.Len(t, runs, 1)
	require.Equal(t, deploy.ModeDeploy, runs[0].Mode)
	require.Equal(t, "1.4.0", runs[0].Version)
	lines := h.rel.LogLines("dep_1")
	require.NotEmpty(t, lines)
	for i := 1; i < len(lines); i++ {
		require.Greater(t, lines[i].GetSeq(), lines[i-1].GetSeq())
	}
}

func TestReleaseAutoApprovedByRule(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	h.rel.Plan.Production, h.rel.Plan.EnvironmentKind, h.rel.Plan.RequiredApprovals = false, "staging", 0
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	require.Equal(t, []string{"wi-acme-WI-1"}, h.signals, "non-production releases notify too (G5 smoke)")
}

func TestReleaseRejected(t *testing.T) {
	h := newRelHarness(t)
	h.signalAt(time.Hour, model.SignalApprovalDecided, "user:cab", map[string]any{"decision": "rejected", "comment": "freeze week"})
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelRejected, res.Status)
	require.Contains(t, res.Reason, "freeze week")
	tr, _, _, _ := h.rel.Snapshot()
	require.Equal(t, []string{"rejected"}, tr)
	require.Empty(t, h.rec.Runs(""), "nothing deployed")
}

func TestReleaseApprovalTimeoutExpires(t *testing.T) {
	h := newRelHarness(t)
	in := relInput()
	in.Options.ApprovalTimeout = 2 * time.Hour
	res := h.run(model.ReleaseWorkflowName, in)
	require.Equal(t, model.RelExpired, res.Status)
	tr, _, _, _ := h.rel.Snapshot()
	require.Equal(t, []string{"rejected"}, tr)
}

func TestReleaseTwoPersonRuleKeepsWaitingForSecondDistinctApprover(t *testing.T) {
	h := newRelHarness(t)
	h.rel.SetApproval("pending", "user:alice")
	h.signalAt(time.Hour, model.SignalApprovalDecided, "user:alice", map[string]any{"approved": true})
	h.env.RegisterDelayedCallback(func() {
		h.rel.SetApproval("approved", "user:alice", "USER:ALICE") // same person twice is not two persons
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:alice", Data: map[string]any{"approved": true}})
	}, 2*time.Hour)
	h.env.RegisterDelayedCallback(func() {
		v, err := h.env.QueryWorkflow(model.QueryDescribe)
		require.NoError(t, err)
		var d model.ReleaseDescribe
		require.NoError(t, v.Get(&d))
		require.Equal(t, model.RelPhaseApproval, d.Phase)
		require.Contains(t, d.PendingSignals, model.SignalApprovalDecided)
		require.Len(t, d.Ignored, 2)
		h.rel.SetApproval("approved", "user:alice", "user:bob")
		h.env.SignalWorkflow(model.SignalApprovalDecided, model.SignalPayload{Actor: "user:bob", Data: map[string]any{"approved": true}})
	}, 3*time.Hour)
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	tr, _, _, _ := h.rel.Snapshot()
	require.Equal(t, "approved", tr[0])
}

// The platform sends approval_decided once: when its record is unavailable or not final yet at that moment, the
// workflow re-reads GetReleaseApproval on a bounded backoff instead of waiting for a signal that never comes again.
func TestReleaseApprovalRepollsPlatformWithoutNewSignal(t *testing.T) {
	h := newRelHarness(t)
	h.rel.SetApproval("pending", "user:alice")
	h.rel.SetFail("GetReleaseApproval", status.Error(codes.InvalidArgument, "approval store unavailable")) // non-retryable
	h.signalAt(time.Hour, model.SignalApprovalDecided, "user:alice", map[string]any{"approved": true})
	h.env.RegisterDelayedCallback(func() { h.rel.SetFail("GetReleaseApproval", nil) }, time.Hour+2*time.Minute)
	h.env.RegisterDelayedCallback(func() { h.rel.SetApproval("approved", "user:alice", "user:bob") }, 2*time.Hour) // second approver, no new signal
	res := h.run(model.ReleaseWorkflowName, relInput())

	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	tr, _, _, _ := h.rel.Snapshot()
	require.Equal(t, []string{"approved", "deploying", "verifying", "released"}, tr)
	require.Greater(t, h.rel.ApprovalReads, 2, "the platform record is re-read without a new signal")
	require.Less(t, h.rel.ApprovalReads, 20, "bounded backoff, no busy polling")
}

func TestReleaseAgentApprovalIgnored(t *testing.T) {
	h := newRelHarness(t)
	in := relInput()
	in.Options.ApprovalTimeout = 3 * time.Hour
	h.signalAt(time.Hour, model.SignalApprovalDecided, "agent:release", map[string]any{"approved": true})
	res := h.run(model.ReleaseWorkflowName, in)
	require.Equal(t, model.RelExpired, res.Status, "an agent can never approve a deployment")
}

func TestReleaseDeployFailureRollsBackAutomatically(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	h.rel.SetConfig(map[string]any{"outcome": "fail_deploy"})
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelRolledBack, res.Status, res.Reason)
	require.Contains(t, res.Reason, "deploy failed")
	tr, ev, rb, fin := h.rel.Snapshot()
	require.Equal(t, []string{"approved", "deploying", "failed", "rolled_back"}, tr)
	require.Empty(t, ev, "no verification after a failed deploy")
	require.Len(t, rb, 1)
	require.Equal(t, "automatic", rb[0].GetTrigger())
	require.True(t, fin[0].GetSucceeded())
	runs := h.rec.Runs("")
	require.Len(t, runs, 2)
	require.Equal(t, deploy.ModeRollback, runs[1].Mode)
	require.Equal(t, "1.3.2", runs[1].Version, "rollback redeploys the previous release")
	require.NotEmpty(t, h.rel.LogLines("dep_rb_dep_1"), "rollback logs go to the rollback deployment")
	require.Empty(t, h.signals)
	require.Equal(t, []string{model.WorkflowID("acme", "WI-1")}, h.rolledBack, "the included work item's lifecycle learns its release was rolled back")
}

func TestReleaseVerifyFailedAutoRollback(t *testing.T) {
	for _, outcome := range []string{"fail_smoke", "fail_canary", "fail_health"} {
		t.Run(outcome, func(t *testing.T) {
			h := newRelHarness(t)
			h.rel.AutoApprove = true
			h.rel.SetConfig(map[string]any{"outcome": outcome, "healthTimeoutSec": 2, "healthIntervalSec": 1, "canary": map[string]any{"windowSec": 0}})
			res := h.run(model.ReleaseWorkflowName, relInput())
			require.Equal(t, model.RelRolledBack, res.Status, res.Reason)
			require.Contains(t, res.Reason, "verification failed")
			tr, _, rb, _ := h.rel.Snapshot()
			require.Equal(t, []string{"approved", "deploying", "verifying", "failed", "rolled_back"}, tr)
			require.Len(t, rb, 1)
			kinds := evidenceKinds(h)
			require.False(t, kinds["smoke"] && kinds["canary"] && kinds["telemetry"], "the failure is recorded as evidence")
			if outcome == "fail_health" {
				require.Equal(t, map[string]bool{"smoke": false}, kinds, "canary/telemetry not run are never recorded")
			}
		})
	}
}

func TestReleaseRollbackFailureAndNoPlan(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	h.rel.SetConfig(map[string]any{"outcome": "fail_deploy"})
	h.rel.RollbackStrategy = "none"
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelFailed, res.Status)
	require.Contains(t, res.Reason, "no rollback plan")
	_, _, _, fin := h.rel.Snapshot()
	require.False(t, fin[0].GetSucceeded())

	h2 := newRelHarness(t)
	h2.rel.AutoApprove = true
	h2.rel.SetConfig(map[string]any{"outcome": "fail_rollback"}) // deploy ok, but make verification fail via smoke? fail_rollback only affects rollback
	res = h2.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelReleased, res.Status, "fail_rollback does not affect a healthy deploy")
}

func TestRollbackStartFailureMarksFailedAndEscalates(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	h.rel.SetFail("StartRollback", status.Error(codes.InvalidArgument, "rollback plan corrupt"))
	h.env.SetOnActivityStartedListener(func(info *activity.Info, _ context.Context, _ converter.EncodedValues) {
		if info.ActivityType.Name == "VerifyDeployment" {
			h.env.SignalWorkflow(model.SignalRollback, model.SignalPayload{Actor: "user:sre", Data: map[string]any{"reason": "error spike"}})
		}
	})
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelFailed, res.Status)
	require.Contains(t, res.Reason, "rollback could not start")
	tr, _, _, fin := h.rel.Snapshot()
	require.Equal(t, []string{"approved", "deploying", "verifying", "failed"}, tr, "the platform must not keep showing `verifying`")
	require.Empty(t, fin)
	esc := h.world.InboxByAction("escalation")
	require.NotNil(t, esc, "a release that cannot be rolled back pages a human")
	require.Equal(t, "dep_1", esc.TaskID)
	require.Contains(t, esc.Text, "rollback could not start")
}

func TestFinishRollbackFailureIsReportedAndEscalated(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	h.rel.SetConfig(map[string]any{"outcome": "fail_deploy"})
	h.rel.SetFail("FinishRollback", status.Error(codes.InvalidArgument, "rollback record locked"))
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelRolledBack, res.Status, "the target was rolled back")
	require.Contains(t, res.Reason, "rollback result not recorded")
	require.NotNil(t, h.world.InboxByAction("escalation"))
}

func TestManualRollbackSignalDuringVerification(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	h.env.SetOnActivityStartedListener(func(info *activity.Info, _ context.Context, _ converter.EncodedValues) {
		if info.ActivityType.Name == "VerifyDeployment" {
			h.env.SignalWorkflow(model.SignalRollback, model.SignalPayload{Actor: "user:sre", Data: map[string]any{"reason": "error spike on dashboard"}})
		}
	})
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelRolledBack, res.Status, res.Reason)
	_, ev, rb, _ := h.rel.Snapshot()
	require.Len(t, rb, 1)
	require.Equal(t, "manual", rb[0].GetTrigger())
	require.Equal(t, "user:sre", rb[0].GetRequestedBy())
	require.Equal(t, "error spike on dashboard", rb[0].GetReason())
	require.Len(t, ev, 3, "verification evidence is still recorded")
	require.Empty(t, h.signals, "a rolled back release never notifies work items")
}

func TestRollbackWorkflowManual(t *testing.T) {
	h := newRelHarness(t)
	res := h.run(model.RollbackWorkflowName, model.RollbackInput{Scope: model.Scope{TenantID: "acme"}, ReleaseID: "rel_1", DeploymentID: "dep_1", Reason: "bad release", Actor: "user:sre"})
	require.Equal(t, model.RelRolledBack, res.Status, res.Reason)
	_, _, rb, fin := h.rel.Snapshot()
	require.Equal(t, "manual", rb[0].GetTrigger())
	require.True(t, fin[0].GetSucceeded())
	require.Equal(t, "rb_dep_1", res.RollbackID)
	runs := h.rec.Runs("dep_rb_dep_1")
	require.Len(t, runs, 1)
	require.Equal(t, deploy.ModeRollback, runs[0].Mode)

	h2 := newRelHarness(t)
	h2.rel.RollbackStrategy = "undeploy"
	h2.rel.SetConfig(map[string]any{"outcome": "succeed"})
	res = h2.run(model.RollbackWorkflowName, model.RollbackInput{Scope: model.Scope{TenantID: "acme"}, ReleaseID: "rel_1", DeploymentID: "dep_1", Actor: "user:sre"})
	require.Equal(t, model.RelRolledBack, res.Status, res.Reason)
	require.Equal(t, deploy.ModeUndeploy, h2.rec.Runs("")[0].Mode)
}

func TestReleaseFreezeWindowDurableTimer(t *testing.T) {
	h := newRelHarness(t)
	h.rel.AutoApprove = true
	start := time.Now()
	h.env.SetStartTime(start)
	h.rel.FrozenOnce = start.Add(3 * time.Hour).UTC().Format(time.RFC3339)
	var describedFrozen bool
	h.env.RegisterDelayedCallback(func() {
		v, _ := h.env.QueryWorkflow(model.QueryDescribe)
		var d model.ReleaseDescribe
		_ = v.Get(&d)
		describedFrozen = d.Phase == model.RelPhaseFrozen
	}, time.Hour)
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	require.True(t, describedFrozen)
	require.Equal(t, 2, h.rel.Prepares, "pre-checks re-run after the freeze")
	require.True(t, h.env.Now().Sub(start) >= 3*time.Hour)

	h2 := newRelHarness(t)
	h2.rel.FrozenOnce = time.Now().Add(72 * time.Hour).UTC().Format(time.RFC3339)
	h2.env.SetStartTime(time.Now())
	res = h2.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelFailed, res.Status)
	require.Contains(t, res.Reason, "freeze window")
}

func TestReleasePreChecksAndCancel(t *testing.T) {
	h := newRelHarness(t)
	h.rel.Plan.Ready, h.rel.Plan.Blockers = false, []string{"WI-9 gates not passed (G3 failed)"}
	res := h.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelFailed, res.Status)
	require.Contains(t, res.Reason, "WI-9")
	tr, _, _, _ := h.rel.Snapshot()
	require.Equal(t, []string{"failed"}, tr)

	h2 := newRelHarness(t)
	h2.rel.SetConfig(map[string]any{"unexpected": true}) // driver re-validates the target config
	res = h2.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelFailed, res.Status)
	require.Contains(t, res.Reason, "unknown field")

	h3 := newRelHarness(t)
	h3.signalAt(time.Hour, model.SignalCancel, "user:rm", map[string]any{"reason": "wrong version"})
	res = h3.run(model.ReleaseWorkflowName, relInput())
	require.Equal(t, model.RelCancelled, res.Status)
	require.Equal(t, "wrong version", res.Reason)
	tr, _, _, _ = h3.rel.Snapshot()
	require.Equal(t, []string{"cancelled"}, tr)
}

func TestReleaseFinalizesWorkItemsWithoutLifecycle(t *testing.T) {
	var suite testsuite.WorkflowTestSuite
	env := suite.NewTestWorkflowEnvironment()
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T3)
	clients, stop := fakes.StartBufconn(w)
	defer stop()
	acts := activities.New(clients, nil)
	acts.Drivers = deploy.NewRegistry(deploy.Noop{Rec: &deploy.Recorder{}})
	acts.Sleep = func(context.Context, time.Duration) error { return nil }
	env.RegisterWorkflowWithOptions(workflows.ReleaseWorkflow, workflow.RegisterOptions{Name: model.ReleaseWorkflowName})
	env.RegisterActivity(acts)
	env.OnSignalExternalWorkflow(mock.Anything, mock.Anything, mock.Anything, model.SignalReleaseVerified, mock.Anything).Return(errors.New("workflow not found"))
	w.Rel.AutoApprove = true
	env.ExecuteWorkflow(model.ReleaseWorkflowName, relInput())
	require.NoError(t, env.GetWorkflowError())
	var res model.ReleaseResult
	require.NoError(t, env.GetWorkflowResult(&res))
	require.Equal(t, model.RelReleased, res.Status)
	require.Equal(t, [][]string{{"WI-1"}}, w.Rel.Finalized)
}

// ---------------------------------------------------------------- WorkItemLifecycle ⇄ ReleaseWorkflow (G6 gap)

func TestT3LifecycleWaitsForReleaseVerifiedThenDone(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T3)
	// G0 discovery sign-off (wil-discovery-signoff)
	h.signalAt(30*time.Minute, model.SignalApprovalDecided, "user:po", map[string]any{"decision": "approved"})
	h.world.ReleasePass = false // G6 needs production evidence that only a deployment records
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:architect", nil)
	h.signalAt(150*time.Minute, model.SignalApprovalDecided, "user:lead", map[string]any{"decision": "approved"}) // design review of T-0's contract (wil-design-review)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:cab", map[string]any{"approved": true})
	h.env.RegisterDelayedCallback(func() {
		d := h.describe()
		require.Equal(t, model.PhaseReleasing, d.Phase)
		require.Contains(t, d.PendingSignals, model.SignalReleaseVerified)
		// a staging deployment: gates still fail → keeps waiting
		h.env.SignalWorkflow(model.SignalReleaseVerified, model.SignalPayload{Actor: model.ReleaseActor, Data: map[string]any{"release_id": "rel_1", "production": false}})
	}, 24*time.Hour)
	h.env.RegisterDelayedCallback(func() {
		require.Equal(t, model.PhaseReleasing, h.describe().Phase)
		h.world.SetReleasePass(true) // production smoke/canary/telemetry recorded by the ReleaseWorkflow
		h.env.SignalWorkflow(model.SignalReleaseVerified, model.SignalPayload{Actor: model.ReleaseActor, Data: map[string]any{"release_id": "rel_2", "production": true}})
	}, 48*time.Hour)
	res := h.run(input(model.Options{}))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, fullPath, wi)
	require.True(t, h.world.HasEvent("work_item.awaiting_release"))
	require.True(t, h.world.HasEvent("work_item.release_verified"))
}

// Nothing was deployed before the timeout: that is not a rollback (wil-release-pending). The item stays `releasing`
// (a later verified deployment finalizes it) and a human is paged.
func TestT2LifecycleReleaseWaitTimesOutToReleasePending(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.ReleasePass = false
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:rm", map[string]any{"approved": true})
	res := h.run(input(model.Options{ReleaseVerifyTimeout: 7 * 24 * time.Hour}))
	require.Equal(t, model.StatusReleasePending, res.Status, res.Reason)
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "releasing", wi[len(wi)-1], "the item is not rolled back")
	require.NotContains(t, wi, "rolled_back")
	require.NotNil(t, h.world.InboxByAction("escalation"))
	require.True(t, h.world.HasEvent("work_item.release_pending"))
}

// A deployment of a release containing the item was rolled back: the item really is rolled back (rework possible).
func TestT2LifecycleReleaseRolledBackSignal(t *testing.T) {
	h := newHarness(t, commonv1.RiskTier_RISK_TIER_T2)
	h.world.ReleasePass = false
	h.signalAt(time.Hour, model.SignalSpecApproved, "user:po", nil)
	h.signalAt(2*time.Hour, model.SignalPlanApproved, "user:lead", nil)
	h.signalAt(3*time.Hour, model.SignalApprovalDecided, "user:rm", map[string]any{"approved": true})
	h.signalAt(24*time.Hour, model.SignalReleaseRolledBack, model.ReleaseActor, map[string]any{"release_id": "rel_1", "deployment_id": "dep_1", "reason": "smoke failed"})
	res := h.run(input(model.Options{ReleaseVerifyTimeout: 7 * 24 * time.Hour}))
	require.Equal(t, model.StatusRolledBack, res.Status, res.Reason)
	require.Contains(t, res.Reason, "smoke failed")
	wi, _, _, _ := h.world.Snapshot()
	require.Equal(t, "rolled_back", wi[len(wi)-1])
}
