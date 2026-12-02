//go:build integration

package integration

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/app"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/config"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/fakes"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/telemetry"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	"github.com/stretchr/testify/require"
	historypb "go.temporal.io/api/history/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"go.temporal.io/sdk/workflow"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/structpb"
)

// ProjectLifecycle end to end through StartProject (requester mode): PRD confirmation by the requester, backlog by
// policy, 4 stories delivered, release, delivery. Records workflows/testdata/project_requester.history.pb.
func TestIntegrationProjectRequesterViaGRPC(t *testing.T) {
	conn, err := net.DialTimeout("tcp", temporalAddr(), 3*time.Second)
	require.NoError(t, err, "Temporal must be running (deploy/local/compose.yaml)")
	_ = conn.Close()
	w := fakes.NewWorld(commonv1.RiskTier_RISK_TIER_T2)
	w.Prj = fakes.NewProjectWorld("requester")
	aiAddr, plAddr, stopFakes, err := fakes.StartTCP(w)
	require.NoError(t, err)
	t.Cleanup(stopFakes)
	tc, err := client.Dial(client.Options{HostPort: temporalAddr(), Namespace: "default"})
	require.NoError(t, err)
	t.Cleanup(tc.Close)
	queue := fmt.Sprintf("msn-orchestration-it-prj-%d", time.Now().UnixNano())
	clients, closeClients, err := app.DialClients(aiAddr, plAddr, 10*time.Second)
	require.NoError(t, err)
	t.Cleanup(closeClients)
	m := telemetry.NewMetrics()
	wk := worker.New(tc, queue, worker.Options{})
	app.Register(wk, activities.New(clients, m), nil)
	require.NoError(t, wk.Start())
	t.Cleanup(wk.Stop)
	cfg := config.Config{TaskQueue: queue, Lifecycle: model.Options{}.WithDefaults(), Project: model.ProjectOptions{PollInterval: 200 * time.Millisecond}.WithDefaults()}
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	g := app.NewGRPCServer(tc, cfg, m)
	go func() { _ = g.Serve(lis) }()
	t.Cleanup(g.Stop)
	cc, err := grpc.NewClient(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	require.NoError(t, err)
	t.Cleanup(func() { _ = cc.Close() })
	orch := orchestratorv1.NewOrchestratorServiceClient(cc)
	tenant := fmt.Sprintf("it%d", time.Now().UnixNano()%1_000_000_000)
	runID := fmt.Sprintf("prun_%d", time.Now().UnixNano())

	budget, _ := structpb.NewStruct(map[string]any{"wipLimit": 2, "maxUsd": 50})
	req := &orchestratorv1.StartProjectRequest{Scope: &commonv1.TenantScope{TenantId: tenant, ProjectId: "p1", Principal: "user:alice"}, RunId: runID, EpicWorkItemId: "EPIC-1",
		Title: "CRM", Request: "Build a CRM for customers, sales staff, opportunities and revenue reports", Mode: "requester", Budget: budget}
	ref, err := orch.StartProject(context.Background(), req)
	require.NoError(t, err)
	again, err := orch.StartProject(context.Background(), req)
	require.NoError(t, err)
	require.Equal(t, ref.GetRunId(), again.GetRunId(), "StartProject is idempotent")
	require.Equal(t, model.ProjectWorkflowID(tenant, runID), ref.GetWorkflowId())

	var prd *fakes.InboxRec
	require.Eventually(t, func() bool { prd = w.InboxByAction("project.prd"); return prd != nil }, 60*time.Second, 100*time.Millisecond)
	st, err := orch.Describe(context.Background(), ref)
	require.NoError(t, err)
	require.Equal(t, model.PrjPhaseAwaitPRD, st.GetPhase())
	p, _ := structpb.NewStruct(map[string]any{"inbox_item_id": prd.ID, "approved": true, "decision": "approved"})
	e, err := orch.Signal(context.Background(), &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalApprovalDecided, Payload: p, Actor: "user:alice"})
	require.NoError(t, err)
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED, e.GetCode(), e.GetMessage())

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	var res model.ProjectResult
	require.NoError(t, tc.GetWorkflow(ctx, ref.GetWorkflowId(), ref.GetRunId()).Get(ctx, &res))
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	require.Equal(t, 4, res.Delivered)

	// determinism against its own history (+ refresh the unit-level replay fixture)
	it := tc.GetWorkflowHistory(context.Background(), ref.GetWorkflowId(), ref.GetRunId(), false, 0)
	h := &historypb.History{}
	for it.HasNext() {
		ev, err := it.Next()
		require.NoError(t, err)
		h.Events = append(h.Events, ev)
	}
	r := worker.NewWorkflowReplayer()
	r.RegisterWorkflowWithOptions(workflows.ProjectLifecycle, workflow.RegisterOptions{Name: model.ProjectWorkflowName})
	require.NoError(t, r.ReplayWorkflowHistory(nil, h))
	if os.Getenv("MSN_WRITE_REPLAY_HISTORY") == "1" {
		b, err := proto.Marshal(h)
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(filepath.Join("..", "workflows", "testdata", "project_requester.history.pb"), b, 0o644))
	}
}
