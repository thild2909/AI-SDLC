package workflows_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	historypb "go.temporal.io/api/history/v1"
	"go.temporal.io/sdk/worker"
	"go.temporal.io/sdk/workflow"
	"google.golang.org/protobuf/proto"
)

// Histories in testdata/ were recorded from real Temporal runs by the integration tests
// (MSN_WRITE_REPLAY_HISTORY=1 go test -tags integration ./internal/integration/...). Replaying them against the current
// code fails on any non-deterministic change that is not guarded by workflow.GetVersion.
func loadHistories(t *testing.T) map[string]*historypb.History {
	t.Helper()
	files, err := filepath.Glob(filepath.Join("testdata", "*.history.pb"))
	require.NoError(t, err)
	require.NotEmpty(t, files, "no recorded histories in testdata/")
	out := map[string]*historypb.History{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		require.NoError(t, err)
		h := &historypb.History{}
		require.NoError(t, proto.Unmarshal(b, h))
		out[filepath.Base(f)] = h
	}
	return out
}

func TestWorkflowDeterminismReplay(t *testing.T) {
	for name, h := range loadHistories(t) {
		t.Run(name, func(t *testing.T) {
			r := worker.NewWorkflowReplayer()
			r.RegisterWorkflowWithOptions(workflows.WorkItemLifecycle, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
			r.RegisterWorkflowWithOptions(workflows.ProjectLifecycle, workflow.RegisterOptions{Name: model.ProjectWorkflowName})
			require.NoError(t, r.ReplayWorkflowHistory(nil, h))
		})
	}
}

// A workflow that issues a different first command must be rejected by the replayer: proves the replay test has teeth.
func TestReplayDetectsNonDeterminism(t *testing.T) {
	var acts *activities.Activities
	broken := func(ctx workflow.Context, in model.WorkItemInput) (model.WorkItemResult, error) {
		ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{StartToCloseTimeout: 1})
		_ = workflow.ExecuteActivity(ctx, acts.Consolidate, model.ConsolidateIn{}).Get(ctx, nil)
		return model.WorkItemResult{}, nil
	}
	h := loadHistories(t)["t2_cancel.history.pb"]
	require.NotNil(t, h)
	r := worker.NewWorkflowReplayer()
	r.RegisterWorkflowWithOptions(broken, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
	require.Error(t, r.ReplayWorkflowHistory(nil, h))
}
