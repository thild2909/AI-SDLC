// Package app wires configuration, Temporal, gRPC clients and servers (used by cmd/orchestrator and integration tests).
package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"time"

	orchestratorv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/orchestrator/v1"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/activities"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/config"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/model"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/server"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/telemetry"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/tracing"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/workflows"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"go.temporal.io/sdk/workflow"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
)

// Register registers the workflows and activities on a worker (or a test environment's registry).
func Register(r worker.Registry, acts *activities.Activities, sw *activities.Sweeper) {
	r.RegisterWorkflowWithOptions(workflows.WorkItemLifecycle, workflow.RegisterOptions{Name: model.WorkItemLifecycleName})
	r.RegisterWorkflowWithOptions(workflows.LeaseRecovery, workflow.RegisterOptions{Name: model.LeaseRecoveryName})
	r.RegisterWorkflowWithOptions(workflows.ReleaseWorkflow, workflow.RegisterOptions{Name: model.ReleaseWorkflowName})
	r.RegisterWorkflowWithOptions(workflows.RollbackWorkflow, workflow.RegisterOptions{Name: model.RollbackWorkflowName})
	r.RegisterWorkflowWithOptions(workflows.ProjectLifecycle, workflow.RegisterOptions{Name: model.ProjectWorkflowName})
	r.RegisterActivity(acts)
	if sw != nil {
		r.RegisterActivityWithOptions(sw.SweepLeases, activity.RegisterOptions{Name: "SweepLeases"})
	}
}

// DialClients dials the AI and platform gRPC endpoints with a per-call deadline interceptor. Calls to the platform
// carry `authorization: Bearer $MSN_GRPC_TOKEN` when it is set (required by the platform in staging/prod).
func DialClients(aiAddr, platformAddr string, callTimeout time.Duration) (activities.Clients, func(), error) {
	// otelgrpc client handler (only when tracing is on): the activity span's context propagates to ai / platform
	opts := append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithUnaryInterceptor(deadline(callTimeout))}, tracing.DialOptions()...)
	ai, err := grpc.NewClient(aiAddr, opts...)
	if err != nil {
		return activities.Clients{}, nil, fmt.Errorf("dial ai %s: %w", aiAddr, err)
	}
	plOpts := append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithChainUnaryInterceptor(deadline(callTimeout), bearer(os.Getenv("MSN_GRPC_TOKEN")))}, tracing.DialOptions()...)
	pl, err := grpc.NewClient(platformAddr, plOpts...)
	if err != nil {
		_ = ai.Close()
		return activities.Clients{}, nil, fmt.Errorf("dial platform %s: %w", platformAddr, err)
	}
	return activities.NewGRPCClients(ai, pl), func() { _ = ai.Close(); _ = pl.Close() }, nil
}

// DialResults dials the harness-runner for HarnessService.PublishResult (work item result publishing).
func DialResults(harnessAddr string, callTimeout time.Duration) (activities.ResultPublisher, func(), error) {
	opts := append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithChainUnaryInterceptor(deadline(callTimeout), bearer(os.Getenv("MSN_GRPC_TOKEN")))}, tracing.DialOptions()...)
	conn, err := grpc.NewClient(harnessAddr, opts...)
	if err != nil {
		return nil, nil, fmt.Errorf("dial harness %s: %w", harnessAddr, err)
	}
	return activities.NewHarnessResults(conn), func() { _ = conn.Close() }, nil
}

// bearer adds the shared service token to every outgoing call (no-op when the token is empty).
func bearer(token string) grpc.UnaryClientInterceptor {
	return func(ctx context.Context, method string, req, reply any, cc *grpc.ClientConn, invoker grpc.UnaryInvoker, opts ...grpc.CallOption) error {
		if token != "" {
			ctx = metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token)
		}
		return invoker(ctx, method, req, reply, cc, opts...)
	}
}

func deadline(d time.Duration) grpc.UnaryClientInterceptor {
	return func(ctx context.Context, method string, req, reply any, cc *grpc.ClientConn, invoker grpc.UnaryInvoker, opts ...grpc.CallOption) error {
		if _, ok := ctx.Deadline(); !ok && d > 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, d)
			defer cancel()
		}
		return invoker(ctx, method, req, reply, cc, opts...)
	}
}

// EnsureLeaseRecovery starts the LeaseRecovery cron workflow once (idempotent across workers).
func EnsureLeaseRecovery(ctx context.Context, c client.Client, taskQueue, cron string) error {
	if cron == "" {
		return nil
	}
	_, err := c.ExecuteWorkflow(ctx, client.StartWorkflowOptions{
		ID: model.LeaseRecoveryID, TaskQueue: taskQueue, CronSchedule: cron,
		WorkflowIDConflictPolicy: enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING,
	}, model.LeaseRecoveryName)
	var started *serviceerror.WorkflowExecutionAlreadyStarted
	if err != nil && !errors.As(err, &started) {
		return err
	}
	return nil
}

// RunWorker runs the Temporal worker until ctx is done.
func RunWorker(ctx context.Context, cfg config.Config, tc client.Client, m *telemetry.Metrics, log *slog.Logger) error {
	clients, closeFn, err := DialClients(cfg.AIAddr, cfg.PlatformAddr, cfg.CallTimeout)
	if err != nil {
		return err
	}
	defer closeFn()
	if cfg.HarnessAddr != "" {
		results, closeResults, err := DialResults(cfg.HarnessAddr, cfg.PublishTimeout)
		if err != nil {
			return err
		}
		defer closeResults()
		clients.Results = results
		// delegated child sessions (wil-delegation) run on the same harness; the child task is registered on the
		// platform by clients.DelegatedTasks (WorkService.AddDelegatedTask, wired in NewGRPCClients)
		hconn, err := grpc.NewClient(cfg.HarnessAddr, append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials()),
			grpc.WithChainUnaryInterceptor(bearer(os.Getenv("MSN_GRPC_TOKEN")))}, tracing.DialOptions()...)...)
		if err != nil {
			return fmt.Errorf("dial harness %s: %w", cfg.HarnessAddr, err)
		}
		defer hconn.Close()
		clients.Sessions = activities.NewHarnessSessions(hconn)
	} else {
		log.Warn("MSN_HARNESS_ADDR not set: work item results are not published (PublishResult reports not configured)")
		if cfg.Lifecycle.Delegation != nil && cfg.Lifecycle.Delegation.Enabled {
			log.Warn("MSN_WI_DELEGATION is on but MSN_HARNESS_ADDR is not set: delegation requests are refused")
		}
	}
	w := worker.New(tc, cfg.TaskQueue, worker.Options{})
	Register(w, activities.New(clients, m), &activities.Sweeper{Temporal: activities.TemporalClientPort{Client: tc, Namespace: cfg.TemporalNamespace}, Work: clients.Work, Grace: 5 * time.Second})
	if err := w.Start(); err != nil {
		return fmt.Errorf("start worker: %w", err)
	}
	defer w.Stop()
	if err := EnsureLeaseRecovery(ctx, tc, cfg.TaskQueue, cfg.LeaseRecoveryCron); err != nil {
		log.Warn("lease recovery cron not started", "error", err)
	}
	m.SetReady(true)
	log.Info("worker started", "task_queue", cfg.TaskQueue, "temporal", cfg.TemporalAddress)
	<-ctx.Done()
	m.SetReady(false)
	return nil
}

// NewGRPCServer builds the OrchestratorService gRPC server (+ standard health service).
func NewGRPCServer(tc server.TemporalAPI, cfg config.Config, m *telemetry.Metrics) *grpc.Server {
	g := grpc.NewServer(tracing.ServerOptions()...)
	orchestratorv1.RegisterOrchestratorServiceServer(g, &server.Server{Temporal: tc, TaskQueue: cfg.TaskQueue, Defaults: cfg.Lifecycle, ReleaseDefaults: cfg.Release, ProjectDefaults: cfg.Project, Observer: m})
	hs := health.NewServer()
	const svc = "msn.orchestrator.v1.OrchestratorService"
	hs.SetServingStatus(svc, servingStatus(m.TemporalUp()))
	m.OnTemporalChange(func(up bool) { hs.SetServingStatus(svc, servingStatus(up)) })
	healthpb.RegisterHealthServer(g, hs)
	return g
}

func servingStatus(up bool) healthpb.HealthCheckResponse_ServingStatus {
	if up {
		return healthpb.HealthCheckResponse_SERVING
	}
	return healthpb.HealthCheckResponse_NOT_SERVING
}

// TemporalHealth is the part of client.Client the health watch needs.
type TemporalHealth interface {
	CheckHealth(ctx context.Context, request *client.CheckHealthRequest) (*client.CheckHealthResponse, error)
}

// WatchTemporal checks the Temporal frontend every interval until ctx is done and records the result on m
// (/readyz, msn_orchestrator_temporal_up, gRPC health NOT_SERVING). Before this, the orchestrator reported ready
// forever after start: with Temporal gone every work item silently stayed where it was ("stuck tasks").
func WatchTemporal(ctx context.Context, tc TemporalHealth, m *telemetry.Metrics, interval time.Duration, log *slog.Logger) {
	check := func() {
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		_, err := tc.CheckHealth(cctx, &client.CheckHealthRequest{})
		if ctx.Err() != nil {
			return
		}
		if m.SetTemporalUp(err == nil) {
			if err != nil {
				log.Error("temporal unreachable: workflows and activities are stalled until it is back", "error", err)
			} else {
				log.Info("temporal reachable again: workflows resume")
			}
		}
	}
	check()
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			check()
		}
	}
}

// RunServer serves OrchestratorService on cfg.GRPCPort until ctx is done.
func RunServer(ctx context.Context, cfg config.Config, tc client.Client, m *telemetry.Metrics, log *slog.Logger) error {
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", cfg.GRPCPort))
	if err != nil {
		return err
	}
	g := NewGRPCServer(tc, cfg, m)
	go func() { <-ctx.Done(); g.GracefulStop() }()
	m.SetReady(true)
	log.Info("OrchestratorService listening", "addr", ln.Addr().String())
	return g.Serve(ln)
}
