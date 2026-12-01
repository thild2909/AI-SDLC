// Command harness-runner serves msn.harness.v1.HarnessService (gRPC, MSN_HARNESS_PORT 50061) with gRPC health,
// Prometheus metrics (MSN_HARNESS_METRICS_PORT 9464, incl. msn_harness_dispatch_backlog), the native hook endpoint
// for vendor hook shims (MSN_HARNESS_HOOK_PORT 8461) and graceful SIGTERM: stop accepting, checkpoint running
// sessions at the next turn boundary (interrupting vendor turns near the deadline), then exit.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/config"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/service"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/reflection"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})).With("service", "harness-runner")
	if err := run(log); err != nil {
		log.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx := context.Background()

	// ---- state store
	var store state.Store
	var ready func(context.Context) error = func(context.Context) error { return nil }
	if cfg.DatabaseURL == "" || cfg.DatabaseURL == "memory" {
		if !cfg.AllowMock {
			return errors.New("in-memory state store is dev-only: set MSN_DATABASE_URL (or MSN_HARNESS_ALLOW_MOCK=true)")
		}
		store = state.NewMemStore()
		log.Warn("using in-memory state store (dev only): sessions do not survive restarts")
	} else {
		pg, err := state.NewPgStore(ctx, cfg.DatabaseURL)
		if err != nil {
			return fmt.Errorf("postgres: %w", err)
		}
		defer pg.Close()
		store, ready = pg, pg.Ping
	}

	// ---- sibling services
	dial := func(addr string) (*grpc.ClientConn, error) {
		return grpc.NewClient(addr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	}
	var conns clients.Conns
	for _, x := range []struct {
		addr string
		dst  **grpc.ClientConn
	}{{cfg.PlatformAddr, &conns.Platform}, {cfg.ToolsAddr, &conns.Tools}, {cfg.GuardAddr, &conns.Guard}, {cfg.AIAddr, &conns.AI}} {
		if x.addr == "" || x.addr == "off" {
			continue
		}
		c, err := dial(x.addr)
		if err != nil {
			return fmt.Errorf("dial %s: %w", x.addr, err)
		}
		defer c.Close()
		*x.dst = c
	}
	svcs := clients.FromConns(conns, cfg.RPCTimeout)

	// ---- sandbox
	var driver sandbox.Driver
	switch cfg.SandboxDriver {
	case "docker":
		d, err := sandbox.NewDockerDriver(sandbox.DockerOptions{Runtime: cfg.DockerRuntime, ProxyNetwork: cfg.ProxyNetwork, PullMissing: cfg.PullImages, KillableExec: true})
		if err != nil {
			return fmt.Errorf("docker: %w", err)
		}
		defer d.Close()
		driver = d
	case "k8s":
		driver = &sandbox.K8sJobDriver{Namespace: "msn-sandboxes", RuntimeClass: "kata"}
	case "local":
		d, err := sandbox.NewLocalDriver(cfg.AllowUnisolated)
		if err != nil {
			return err
		}
		driver = d
		log.Warn("LOCAL UNISOLATED sandbox driver enabled (dev only): attestations carry isolation=none")
	case "fake":
		driver = sandbox.NewFakeDriver()
	}
	mo := sandbox.ManagerOptions{Driver: driver, AllowUnisolated: cfg.AllowUnisolated, AllowWeakerIsolation: cfg.AllowWeakerIsolation}
	if cfg.AttestationKey != "" {
		mo.Signer = sandbox.HMACSigner("harness-"+cfg.RunnerID, []byte(cfg.AttestationKey))
	} else {
		log.Warn("MSN_HARNESS_ATTESTATION_KEY not set: attestations are unsigned (digest-verified only)")
	}
	mgr := sandbox.NewManager(mo)

	// ---- harness core
	sm := &state.Manager{Store: store, Now: time.Now, IDs: func(p string) string { return p + "_" + randID() }}
	if cfg.ValidateLease && svcs.Work != nil {
		if lv, ok := svcs.Work.(state.LeaseValidator); ok {
			sm.Lease, sm.LeaseCacheTTL = lv, 5*time.Second
		}
	}
	reg := hooks.NewRegistry()
	loop.RegisterDefaultHooks(reg)
	_, manifest := reg.Manifest()
	engine := hooks.NewEngine(reg, hooks.Profile(cfg.HookProfile))
	rt := router.New(router.Config{AllowedModels: cfg.AllowedModels})
	svc := service.New(service.Options{RunnerID: cfg.RunnerID, HarnessVersion: cfg.Version, MaxSessions: cfg.MaxSessions, AllowMock: cfg.AllowMock, ContractMock: cfg.MockScript == "contract", InitWorkspaceGit: cfg.WorkspaceGit,
		DefaultAdapter: cfg.DefaultAdapter, DefaultProfile: cfg.DefaultProfile, PolicyBundleHash: cfg.PolicyBundleHash, Images: cfg.Images,
		WorkspaceRoot: cfg.WorkspaceRoot, EgressProxyURL: cfg.EgressProxyURL, EgressDefaults: cfg.EgressDefaults, HookPublicURL: cfg.HookPublicURL,
		CheckpointEveryTurns: cfg.CheckpointEvery, InterruptGrace: cfg.InterruptGrace},
		store, sm, mgr, svcs, rt, engine, service.DefaultExecutorFactory(cfg.ClaudeBin, cfg.CodexBin, cfg.AllowMock, nil), log)

	// ---- gRPC
	lis, err := net.Listen("tcp", fmt.Sprintf(":%d", cfg.GRPCPort))
	if err != nil {
		return err
	}
	gs := grpc.NewServer()
	harnessv1.RegisterHarnessServiceServer(gs, svc)
	// operator read models + resume requests (console "Harness"); tenant-scoped, executes nothing
	harnessv1.RegisterHarnessAdminServiceServer(gs, service.NewAdmin(svc))
	hs := health.NewServer()
	healthpb.RegisterHealthServer(gs, hs)
	reflection.Register(gs)
	hs.SetServingStatus("", healthpb.HealthCheckResponse_SERVING)
	hs.SetServingStatus(harnessv1.HarnessService_ServiceDesc.ServiceName, healthpb.HealthCheckResponse_SERVING)
	hs.SetServingStatus(harnessv1.HarnessAdminService_ServiceDesc.ServiceName, healthpb.HealthCheckResponse_SERVING)

	// ---- metrics + probes
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.HandlerFor(svc.Metrics.Registry, promhttp.HandlerOpts{}))
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) })
	mux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		cctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := ready(cctx); err != nil {
			http.Error(w, "not ready: "+err.Error(), http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte("ready"))
	})
	ms := &http.Server{Addr: fmt.Sprintf(":%d", cfg.MetricsPort), Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	hk := &http.Server{Addr: fmt.Sprintf(":%d", cfg.HookPort), Handler: hooks.HTTPHandler(svc), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second}

	errc := make(chan error, 3)
	go func() { errc <- gs.Serve(lis) }()
	go func() { errc <- ms.ListenAndServe() }()
	go func() { errc <- hk.ListenAndServe() }()
	log.Info("harness-runner listening", "grpc", cfg.GRPCPort, "metrics", cfg.MetricsPort, "hooks", cfg.HookPort, "driver", driver.Name(),
		"isolation", string(driver.Isolation()), "hooks_manifest", manifest, "runner", cfg.RunnerID)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, os.Interrupt)
	select {
	case s := <-sig:
		log.Info("shutdown requested", "signal", s.String(), "grace", cfg.ShutdownGrace)
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("server failed", "err", err)
		}
	}
	// stop accepting: readiness goes NOT_SERVING, new StartTask/Resume get UNAVAILABLE
	hs.SetServingStatus("", healthpb.HealthCheckResponse_NOT_SERVING)
	hs.SetServingStatus(harnessv1.HarnessService_ServiceDesc.ServiceName, healthpb.HealthCheckResponse_NOT_SERVING)
	deadline := time.Now().Add(cfg.ShutdownGrace)
	paused, unfinished := svc.Drain(deadline)
	log.Info("drained", "paused_sessions", paused, "unfinished_sessions", unfinished)
	svc.Wait(time.Until(deadline) + time.Second)
	done := make(chan struct{})
	go func() { gs.GracefulStop(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		gs.Stop()
	}
	sctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = hk.Shutdown(sctx)
	_ = ms.Shutdown(sctx)
	return nil
}

func randID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
