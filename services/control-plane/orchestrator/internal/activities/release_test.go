package activities_test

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
	"github.com/stretchr/testify/require"
)

func relActs(t *testing.T) (*activities.Activities, *fakes.World) {
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T3)
	c, stop := fakes.StartBufconn(w)
	t.Cleanup(stop)
	a := activities.New(c, nil)
	a.Drivers = deploy.NewRegistry(deploy.Noop{Rec: &deploy.Recorder{}})
	a.Sleep = func(context.Context, time.Duration) error { return nil }
	return a, w
}

func TestPrepareReleaseRevalidatesTargetConfig(t *testing.T) {
	a, w := relActs(t)
	p, err := a.PrepareRelease(context.Background(), model.ReleaseRef{TenantID: "acme", ReleaseID: "rel_1", DeploymentID: "dep_1"})
	require.NoError(t, err)
	require.True(t, p.Ready)
	require.Equal(t, "dep_1", p.DeploymentID)
	require.Equal(t, "redeploy_previous", p.Rollback.Strategy)
	require.Len(t, p.WorkItems, 2)
	w.Rel.Plan.Driver = "kubernetes"
	p, err = a.PrepareRelease(context.Background(), model.ReleaseRef{TenantID: "acme", ReleaseID: "rel_1", DeploymentID: "dep_1"})
	require.NoError(t, err)
	require.False(t, p.Ready)
	require.Contains(t, p.Blockers[0], "unknown deployment driver")
}

// noTools is a command runner of a worker without any deployment CLI installed.
type noTools struct{}

func (noTools) LookPath(name string) (string, error) { return "", errors.New(name + ": not found") }
func (noTools) Run(context.Context, deploy.Cmd, deploy.Logger) (string, error) {
	return "", errors.New("must not run")
}

func TestPrepareReleaseBlocksNotConfiguredTargets(t *testing.T) {
	a, w := relActs(t)
	a.Drivers.Register(deploy.Docker{Runner: noTools{}})
	w.Rel.Plan.Driver = "docker"
	w.Rel.SetConfig(map[string]any{"image": "ghcr.io/acme/api", "containerName": "api"})
	p, err := a.PrepareRelease(context.Background(), model.ReleaseRef{TenantID: "acme", ReleaseID: "rel_1", DeploymentID: "dep_1"})
	require.NoError(t, err, "a missing tool is a blocker, never an activity error or a panic")
	require.False(t, p.Ready)
	require.Contains(t, p.Blockers[len(p.Blockers)-1], "not_configured: docker: docker binary not found")
}

func TestRunDeploymentFailureIsAResultAndLogsAreShipped(t *testing.T) {
	a, w := relActs(t)
	out, err := a.RunDeployment(context.Background(), model.RunDeploymentIn{TenantID: "acme", ReleaseID: "rel_1", DeploymentID: "dep_9", Driver: "noop", Config: `{"outcome":"fail_deploy","logLines":120}`, Mode: deploy.ModeDeploy, Version: "2"})
	require.NoError(t, err, "a failed deploy is not an activity error (never retried blindly)")
	require.False(t, out.OK)
	require.Contains(t, out.Error, "simulated deploy failure")
	lines := w.Rel.LogLines("dep_9")
	require.Equal(t, out.LogLines, len(lines))
	require.Greater(t, len(lines), 120, "batched in several AppendDeploymentLogs calls")
	require.Equal(t, int64(1), lines[0].GetSeq())
}

func TestRecordProductionEvidenceRefusesNotRun(t *testing.T) {
	a, w := relActs(t)
	_, err := a.RecordProductionEvidence(context.Background(), model.RecordEvidenceIn{TenantID: "acme", DeploymentID: "dep_1", Result: deploy.KindResult{Kind: "canary", NotRun: true}})
	require.Error(t, err)
	r, err := a.RecordProductionEvidence(context.Background(), model.RecordEvidenceIn{TenantID: "acme", DeploymentID: "dep_1", Result: deploy.KindResult{Kind: "smoke", Passed: true, Examined: 2, Total: 2, Observations: map[string]any{"checks": []any{}}, Summary: "2/2"}})
	require.NoError(t, err)
	require.Equal(t, "production_smoke", r.Method)
	require.Len(t, w.Rel.Evidence, 1)
	require.Equal(t, int32(2), w.Rel.Evidence[0].GetExamined())
}
