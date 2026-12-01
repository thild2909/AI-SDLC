//go:build integration

// Integration tests: real Temporal (docker compose, localhost:7233), a real worker, the real gRPC OrchestratorService
// facade, and in-process fake AI/platform gRPC servers on ephemeral TCP ports.
//
//	go test -tags integration ./internal/integration/...
//	MSN_WRITE_REPLAY_HISTORY=1 go test -tags integration ./internal/integration/...  (refresh workflows/testdata)
package integration

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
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

type stack struct {
	t      *testing.T
	world  *fakes.World
	tc     client.Client
	orch   orchestratorv1.OrchestratorServiceClient
	queue  string
	tenant string
}

func temporalAddr() string {
	if a := os.Getenv("MSN_TEMPORAL_ADDRESS"); a != "" {
		return a
	}
	return "localhost:7233"
}

func newStack(t *testing.T, tier commonv1.RiskTier, opts model.Options) *stack {
	t.Helper()
	conn, err := net.DialTimeout("tcp", temporalAddr(), 3*time.Second)
	require.NoError(t, err, "Temporal must be running (deploy/local/compose.yaml)")
	_ = conn.Close()

	w := fakes.NewWorld(tier)
	aiAddr, plAddr, stopFakes, err := fakes.StartTCP(w)
	require.NoError(t, err)
	t.Cleanup(stopFakes)

	tc, err := client.Dial(client.Options{HostPort: temporalAddr(), Namespace: "default"})
	require.NoError(t, err)
	t.Cleanup(tc.Close)

	queue := fmt.Sprintf("msn-orchestration-it-%d", time.Now().UnixNano())
	clients, closeClients, err := app.DialClients(aiAddr, plAddr, 10*time.Second)
	require.NoError(t, err)
	t.Cleanup(closeClients)
	m := telemetry.NewMetrics()
	wk := worker.New(tc, queue, worker.Options{})
	app.Register(wk, activities.New(clients, m), &activities.Sweeper{Temporal: activities.TemporalClientPort{Client: tc, Namespace: "default"}, Work: clients.Work})
	require.NoError(t, wk.Start())
	t.Cleanup(wk.Stop)

	cfg := config.Config{TaskQueue: queue, Lifecycle: withPoll(opts).WithDefaults()}
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	g := app.NewGRPCServer(tc, cfg, m)
	go func() { _ = g.Serve(lis) }()
	t.Cleanup(g.Stop)
	cc, err := grpc.NewClient(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	require.NoError(t, err)
	t.Cleanup(func() { _ = cc.Close() })
	return &stack{t: t, world: w, tc: tc, orch: orchestratorv1.NewOrchestratorServiceClient(cc), queue: queue, tenant: fmt.Sprintf("it%d", time.Now().UnixNano()%1_000_000_000)}
}

func (s *stack) submit(wi string) *orchestratorv1.WorkflowRef {
	ref, err := s.orch.SubmitWorkItem(context.Background(), &orchestratorv1.SubmitWorkItemRequest{
		Scope: &commonv1.TenantScope{TenantId: s.tenant, ProjectId: "p1", Principal: "user:alice"}, WorkItemId: wi,
		Title: "Password reset", Description: "Users reset their password by email", RepoRef: "git://repo", BaseCommit: "abc",
	})
	require.NoError(s.t, err)
	return ref
}

func (s *stack) waitPhase(ref *orchestratorv1.WorkflowRef, phase, pending string) *orchestratorv1.WorkflowState {
	s.t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	var last *orchestratorv1.WorkflowState
	for time.Now().Before(deadline) {
		st, err := s.orch.Describe(context.Background(), ref)
		if err == nil {
			last = st
			if st.GetPhase() == phase && (pending == "" || contains(st.GetPendingSignals(), pending)) {
				return st
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	s.t.Fatalf("phase %s/%s not reached; last=%v", phase, pending, last)
	return nil
}

func (s *stack) signal(ref *orchestratorv1.WorkflowRef, name, actor string, data map[string]any) {
	s.t.Helper()
	p, err := structpb.NewStruct(data)
	require.NoError(s.t, err)
	e, err := s.orch.Signal(context.Background(), &orchestratorv1.SignalRequest{Ref: ref, Name: name, Payload: p, Actor: actor})
	require.NoError(s.t, err)
	require.Equal(s.t, commonv1.ErrorCode_ERROR_CODE_UNSPECIFIED, e.GetCode(), e.GetMessage())
}

func (s *stack) result(ref *orchestratorv1.WorkflowRef) model.WorkItemResult {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	var res model.WorkItemResult
	require.NoError(s.t, s.tc.GetWorkflow(ctx, ref.GetWorkflowId(), ref.GetRunId()).Get(ctx, &res))
	return res
}

func (s *stack) history(ref *orchestratorv1.WorkflowRef) *historypb.History {
	s.t.Helper()
	it := s.tc.GetWorkflowHistory(context.Background(), ref.GetWorkflowId(), ref.GetRunId(), false, 0)
	h := &historypb.History{}
	for it.HasNext() {
		e, err := it.Next()
		require.NoError(s.t, err)
		h.Events = append(h.Events, e)
	}
	return h
}

// replay re-executes the recorded history against the current workflow code (determinism check) and optionally
// stores it under workflows/testdata for the unit-level replay test.
func (s *stack) replay(ref *orchestratorv1.WorkflowRef, name string) {
	s.t.Helper()
	h := s.history(ref)
	r := worker.NewWorkflowReplayer()
	r.RegisterWorkflowWithOptions(workflows.WorkItemLifecycle, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
	require.NoError(s.t, r.ReplayWorkflowHistory(nil, h), "workflow code is not deterministic against its own history")
	if os.Getenv("MSN_WRITE_REPLAY_HISTORY") == "1" {
		b, err := proto.Marshal(h)
		require.NoError(s.t, err)
		require.NoError(s.t, os.WriteFile(filepath.Join("..", "workflows", "testdata", name+".history.pb"), b, 0o644))
	}
}

func withPoll(o model.Options) model.Options {
	if o.GraphPollInterval == 0 {
		o.GraphPollInterval = 50 * time.Millisecond
	}
	return o
}

var docsTask = &aiv1.PlannedTask{Id: "T-3", Role: commonv1.AgentRole_AGENT_ROLE_DOCS, Title: "Docs", SideEffectClass: commonv1.SideEffectClass_SIDE_EFFECT_CLASS_SE1, OwnershipPaths: []string{"docs/**"}}

func contains(xs []string, x string) bool {
	for _, y := range xs {
		if y == x {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------------------------------------------------------

func TestIntegrationT1HappyPathViaGRPC(t *testing.T) {
	s := newStack(t, commonv1.RiskTier_RISK_TIER_T1, model.Options{})
	s.world.RunningPolls = 3
	s.world.GateFailures["task-T-1"] = 1
	ref := s.submit("WI-1")
	again := s.submit("WI-1")
	require.Equal(t, ref.GetRunId(), again.GetRunId(), "SubmitWorkItem is idempotent")
	require.Equal(t, model.WorkflowID(s.tenant, "WI-1"), ref.GetWorkflowId())

	st := s.waitPhase(ref, model.PhaseAwaitSpecApproval, model.SignalSpecApproved)
	require.Equal(t, "T1", st.GetDetail().GetFields()["tier"].GetStringValue())
	s.signal(ref, model.SignalSpecApproved, "user:po", map[string]any{"approved": true})

	res := s.result(ref)
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	final, err := s.orch.Describe(context.Background(), ref)
	require.NoError(t, err)
	require.Equal(t, model.PhaseDone, final.GetPhase())
	require.Equal(t, model.StatusDone, final.GetStatus())

	wi, tasks, _, _ := s.world.Snapshot()
	require.Equal(t, []string{"discovery", "clarifying", "specified", "planned", "in_progress", "verifying", "awaiting_approval", "releasing", "done"}, wi)
	for _, r := range tasks {
		if r.To == "completed" {
			require.True(t, r.GatesPassedBefore)
			require.Equal(t, "orchestrator", r.Actor)
		}
	}
	require.Empty(t, s.world.GraphViolations())
	s.replay(ref, "t1_happy")
}

func TestIntegrationT2ApprovalsAndCancel(t *testing.T) {
	s := newStack(t, commonv1.RiskTier_RISK_TIER_T2, model.Options{})
	ref := s.submit("WI-2")
	s.waitPhase(ref, model.PhaseAwaitSpecApproval, model.SignalSpecApproved)
	e, err := s.orch.Signal(context.Background(), &orchestratorv1.SignalRequest{Ref: ref, Name: model.SignalSpecApproved, Actor: "agent:planner"})
	require.NoError(t, err)
	require.Equal(t, commonv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, e.GetCode())
	s.signal(ref, model.SignalSpecApproved, "user:po", map[string]any{"approved": true})
	s.waitPhase(ref, model.PhaseAwaitPlanApproval, model.SignalPlanApproved)
	s.signal(ref, model.SignalCancel, "user:po", map[string]any{"reason": "superseded"})

	res := s.result(ref)
	require.Equal(t, model.StatusCancelled, res.Status)
	require.Equal(t, "superseded", res.Reason)
	wi, _, _, _ := s.world.Snapshot()
	require.Equal(t, "cancelled", wi[len(wi)-1])
	s.replay(ref, "t2_cancel")
}

func TestIntegrationLeaseRecoverySweep(t *testing.T) {
	s := newStack(t, commonv1.RiskTier_RISK_TIER_T1, model.Options{LeaseTTLSeconds: 1}) // leases die quickly
	s.world.Plan.Tasks = append(s.world.Plan.Tasks, docsTask)
	s.world.NeedsInput["T-3"] = "Which docs site?"
	s.world.HoldUntil["T-3"] = 2
	ref := s.submit("WI-3")
	s.waitPhase(ref, model.PhaseAwaitSpecApproval, model.SignalSpecApproved)
	s.signal(ref, model.SignalSpecApproved, "user:po", nil)
	s.waitPhase(ref, model.PhaseInProgress, model.SignalAnswer) // T-1 leased, T-3 waits for a human

	time.Sleep(1500 * time.Millisecond) // past the recorded expiry; the platform lease (TTL 1s) is dead too
	var swept model.SweepOut
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) && swept.Expired == 0 { // visibility is eventually consistent
		run, err := s.tc.ExecuteWorkflow(context.Background(), client.StartWorkflowOptions{ID: fmt.Sprintf("lease-recovery-it-%d", time.Now().UnixNano()), TaskQueue: s.queue}, model.LeaseRecoveryName)
		require.NoError(t, err)
		require.NoError(t, run.Get(context.Background(), &swept))
		if swept.Expired == 0 {
			time.Sleep(500 * time.Millisecond)
		}
	}
	require.GreaterOrEqual(t, swept.Expired, 1, "sweeper must find the expired lease")
	s.signal(ref, model.SignalAnswer, "user:dev", map[string]any{"answer": "mkdocs"})

	res := s.result(ref)
	require.Equal(t, model.StatusDone, res.Status, res.Reason)
	_, tasks, _, _ := s.world.Snapshot()
	var t1 []string
	for _, r := range tasks {
		if r.TaskID == "task-T-1" {
			t1 = append(t1, r.To)
		}
	}
	require.Equal(t, []string{"recovering", "completed"}, t1)
	s.replay(ref, "t1_lease_recovery")
}
