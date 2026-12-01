//go:build integration

package integration

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/worker"
	"go.temporal.io/sdk/workflow"
)

func (s *stack) startRelease(dep string) *orchestratorv1.WorkflowRef {
	s.t.Helper()
	ref, err := s.orch.StartRelease(context.Background(), &orchestratorv1.StartReleaseRequest{Scope: &commonv1.TenantScope{TenantId: s.tenant, ProjectId: "p1", Principal: "user:rm"}, ReleaseId: "rel_1", DeploymentId: dep})
	require.NoError(s.t, err)
	require.Equal(s.t, model.ReleaseWorkflowID(s.tenant, dep), ref.GetWorkflowId())
	return ref
}

func (s *stack) releaseResult(ref *orchestratorv1.WorkflowRef) model.ReleaseResult {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	var res model.ReleaseResult
	require.NoError(s.t, s.tc.GetWorkflow(ctx, ref.GetWorkflowId(), ref.GetRunId()).Get(ctx, &res))
	return res
}

func (s *stack) replayRelease(ref *orchestratorv1.WorkflowRef) {
	s.t.Helper()
	r := worker.NewWorkflowReplayer()
	r.RegisterWorkflowWithOptions(workflows.ReleaseWorkflow, workflow.RegisterOptions{Name: model.ReleaseWorkflowName})
	require.NoError(s.t, r.ReplayWorkflowHistory(nil, s.history(ref)), "release workflow is not deterministic against its own history")
}

func TestIntegrationReleaseHappyPathViaGRPC(t *testing.T) {
	s := newStack(t, commonv1.RiskTier_RISK_TIER_T3, model.Options{})
	ref := s.startRelease("dep_ok")
	st := s.waitPhase(ref, model.RelPhaseApproval, model.SignalApprovalDecided)
	require.EqualValues(t, 2, st.GetDetail().AsMap()["required_approvals"])
	s.signal(ref, model.SignalApprovalDecided, "user:alice", map[string]any{"approved": true, "inbox_item_id": "q-dep_ok"})
	res := s.releaseResult(ref)
	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	tr, ev, _, _ := s.world.Rel.Snapshot()
	require.Equal(t, []string{"approved", "deploying", "verifying", "released"}, tr)
	require.Len(t, ev, 3)
	// no WorkItemLifecycle runs for WI-1 in this stack → the platform finalizes it
	require.Equal(t, [][]string{{"WI-1"}}, s.world.Rel.Finalized)
	require.NotEmpty(t, s.world.Rel.LogLines("dep_ok"))
	s.replayRelease(ref)
}

func TestIntegrationReleaseDeployFailureAutoRollback(t *testing.T) {
	s := newStack(t, commonv1.RiskTier_RISK_TIER_T1, model.Options{})
	s.world.Rel.AutoApprove = true
	s.world.Rel.SetConfig(map[string]any{"outcome": "fail_deploy"})
	ref := s.startRelease("dep_fail")
	res := s.releaseResult(ref)
	require.Equal(t, model.RelRolledBack, res.Status, res.Reason)
	tr, _, rb, fin := s.world.Rel.Snapshot()
	require.Equal(t, []string{"approved", "deploying", "failed", "rolled_back"}, tr)
	require.Equal(t, "automatic", rb[0].GetTrigger())
	require.True(t, fin[0].GetSucceeded())
	s.replayRelease(ref)

	// manual rollback after the run finished → RollbackWorkflow
	rref, err := s.orch.RequestRollback(context.Background(), &orchestratorv1.RollbackReleaseRequest{Scope: &commonv1.TenantScope{TenantId: s.tenant}, ReleaseId: "rel_1", DeploymentId: "dep_fail", Reason: "again", Actor: "user:sre"})
	require.NoError(t, err)
	require.Equal(t, model.RollbackWorkflowID(s.tenant, "dep_fail"), rref.GetWorkflowId())
	rres := s.releaseResult(rref)
	require.Equal(t, model.RelRolledBack, rres.Status, rres.Reason)
}

func TestIntegrationLocalProcessDriverAgainstHTTPServer(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"status":"ok","version":"1.4.0"}`))
	}))
	defer srv.Close()
	s := newStack(t, commonv1.RiskTier_RISK_TIER_T1, model.Options{})
	s.world.Rel.AutoApprove = true
	s.world.Rel.Plan.Production = false
	s.world.Rel.Plan.Driver = "local-process"
	s.world.Rel.SetConfig(map[string]any{
		"command": []any{"go", "version"}, "healthUrl": srv.URL + "/healthz", "timeoutSec": 60,
		"smoke":  []any{map[string]any{"name": "version", "url": srv.URL + "/version", "contains": "1.4.0"}},
		"canary": map[string]any{"windowSec": 2, "intervalSec": 1},
	})
	ref := s.startRelease("dep_local")
	res := s.releaseResult(ref)
	require.Equal(t, model.RelReleased, res.Status, res.Reason)
	found := false
	for _, l := range s.world.Rel.LogLines("dep_local") {
		if l.GetStream() == "stdout" && len(l.GetLine()) > 0 {
			found = true // `go version` output streamed from the real process
		}
	}
	require.True(t, found)
	_, ev, _, _ := s.world.Rel.Snapshot()
	require.Len(t, ev, 3)
	for _, e := range ev {
		require.True(t, e.GetPassed(), e.GetSummary())
	}
}
