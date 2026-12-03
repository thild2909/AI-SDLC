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

	aiv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/ai/v1"
	commonv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/common/v1"
	harnessv1 "github.com/mindsupernova/msn-aisdlc/libs/go/contracts/msn/harness/v1"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/browserqa"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/clients"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/config"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/hooks"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/loop"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/relay"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/router"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/sandbox"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/service"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/state"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/tracing"
	"github.com/mindsupernova/msn-aisdlc/services/execution-plane/harness-runner/internal/visual"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"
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

	// ---- OpenTelemetry tracing: on only when OTEL_EXPORTER_OTLP_ENDPOINT is set; shutdown flushes pending spans
	shutdownTracing, err := tracing.Init(ctx, "harness-runner", cfg.Version)
	if err != nil {
		return err
	}
	defer func() {
		sctx, cancel := context.WithTimeout(context.Background(), tracing.ShutdownTimeout)
		defer cancel()
		if err := shutdownTracing(sctx); err != nil {
			log.Warn("trace flush failed", "err", err)
		}
	}()
	if tracing.Enabled() {
		log.Info("opentelemetry tracing enabled", "endpoint", os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
	}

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
	// The platform requires `authorization: Bearer $MSN_GRPC_TOKEN` in staging/prod; the tool gateway checks
	// MSN_TOOL_GATEWAY_GRPC_TOKEN when it is configured. Empty tokens send nothing.
	dial := func(addr, token string) (*grpc.ClientConn, error) {
		// otelgrpc client handler when tracing is on: tool calls / policy / guard / context carry the trace
		opts := append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials())}, tracing.DialOptions()...)
		if token != "" {
			opts = append(opts, grpc.WithChainUnaryInterceptor(bearerUnary(token)), grpc.WithChainStreamInterceptor(bearerStream(token)))
		}
		return grpc.NewClient(addr, opts...)
	}
	var conns clients.Conns
	for _, x := range []struct {
		addr  string
		token string
		dst   **grpc.ClientConn
	}{{cfg.PlatformAddr, os.Getenv("MSN_GRPC_TOKEN"), &conns.Platform}, {cfg.ToolsAddr, os.Getenv("MSN_TOOL_GATEWAY_GRPC_TOKEN"), &conns.Tools},
		{cfg.GuardAddr, "", &conns.Guard}, {cfg.AIAddr, "", &conns.AI}, {cfg.OrchestratorAddr, os.Getenv("MSN_GRPC_TOKEN"), &conns.Orchestrator}} {
		if x.addr == "" || x.addr == "off" {
			continue
		}
		c, err := dial(x.addr, x.token)
		if err != nil {
			return fmt.Errorf("dial %s: %w", x.addr, err)
		}
		defer c.Close()
		*x.dst = c
	}
	svcs := clients.FromConns(conns, cfg.RPCTimeout)

	// ---- sandbox
	egressEnv := sandbox.EgressEnvFromEnv()
	var driver sandbox.Driver
	switch cfg.SandboxDriver {
	case "docker":
		d, err := sandbox.NewDockerDriver(sandbox.DockerOptions{Runtime: cfg.DockerRuntime, ProxyNetwork: cfg.ProxyNetwork, PullMissing: cfg.PullImages, KillableExec: true,
			EgressCAFile: egressEnv.CAFile})
		if err != nil {
			return fmt.Errorf("docker: %w", err)
		}
		defer d.Close()
		driver = d
	case "kubernetes":
		k := cfg.K8s
		d, err := sandbox.NewKubernetesDriverFromConfig(sandbox.KubernetesOptions{Namespace: k.Namespace, RuntimeClass: k.RuntimeClass,
			EgressPolicy: k.EgressPolicy, WorkspaceClaim: k.WorkspaceClaim, WorkspaceRoot: cfg.WorkspaceRoot, ServiceAccount: k.ServiceAccount,
			ImagePullSecrets: k.ImagePullSecrets, PodStartTimeout: k.PodStartTimeout, KillableExec: true,
			EgressCAConfigMap: egressEnv.CAConfigMap, EgressProxyPolicy: egressEnv.ProxyPolicy}, k.Kubeconfig)
		if err != nil {
			return fmt.Errorf("kubernetes: %w", err)
		}
		driver = d
		if k.EgressPolicy == "" {
			log.Warn("MSN_HARNESS_K8S_EGRESS_POLICY=off: sandbox pods are created without checking the egress NetworkPolicy")
		}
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
	if err := wireSandboxSecurity(&mo, egressEnv, cfg.EgressProxyURL, log); err != nil {
		return err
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
	if disabled, refused := engine.Disable(cfg.DisabledHooks); len(disabled)+len(refused) > 0 {
		log.Info("hook kill switch applied", "disabled", disabled)
		if len(refused) > 0 {
			log.Warn("MSN_HARNESS_DISABLED_HOOKS: protected, fail-closed or unknown hooks are never disabled", "refused", refused)
		}
	}
	// cost/quality-aware routing: gateway prices/health/quality + adopted Loop C router weights (explainable, journaled)
	rcfg := router.Config{AllowedModels: cfg.AllowedModels, CostAware: cfg.RouterCostAware, RefreshTTL: cfg.RouterRefresh}
	if cfg.ModelGatewayURL != "" && cfg.ModelGatewayToken != "" {
		rcfg.ModelSource = clients.ModelGatewayCatalog{BaseURL: cfg.ModelGatewayURL, Token: cfg.ModelGatewayToken}
	}
	if conns.AI != nil {
		rcfg.WeightsSource = clients.AdoptedRouterWeights{C: aiv1.NewAdoptionServiceClient(conns.AI), Name: cfg.RouterWeights, Timeout: cfg.RPCTimeout}
	}
	rt := router.New(rcfg)
	minTier := commonv1.RiskTier(commonv1.RiskTier_value["RISK_TIER_"+cfg.EnsembleMinTier])
	if cfg.EnsembleEnabled && minTier == commonv1.RiskTier_RISK_TIER_UNSPECIFIED {
		return fmt.Errorf("MSN_HARNESS_ENSEMBLE_MIN_TIER: unknown tier %q", cfg.EnsembleMinTier)
	}
	if cfg.DelegationEnabled && conns.Orchestrator == nil {
		log.Warn("MSN_HARNESS_DELEGATION is on but MSN_HARNESS_ORCHESTRATOR_ADDR is empty: agent.delegate is refused")
	}
	var roleSchemas map[string]string
	if cfg.AgentRolesDir != "" {
		if roleSchemas, err = loop.LoadRoleOutputSchemas(cfg.AgentRolesDir); err != nil {
			return fmt.Errorf("MSN_HARNESS_AGENT_ROLES_DIR: %w", err)
		}
		if len(roleSchemas) == 0 {
			return fmt.Errorf("MSN_HARNESS_AGENT_ROLES_DIR %q: no role declares an output_schema (wrong directory?)", cfg.AgentRolesDir)
		}
		log.Info("role output schemas loaded", "dir", cfg.AgentRolesDir, "roles", len(roleSchemas))
	} else {
		// without the role → output_schema map no completion claim is schema-checked, agents are not told which fields
		// to return, and NO design / report artifact (ui-spec, data model, interface contract, threat model, test plan,
		// test report, …) is captured in harness_completion — the SDLC deliverables of those steps stay "Missing" and
		// builders never receive the reviewed designs.
		log.Warn("MSN_HARNESS_AGENT_ROLES_DIR is unset: role output schemas are off (no claim schema check, no design/report artifacts captured)")
	}
	var scm *service.SCM
	if cfg.SCM && cfg.WorkspaceRoot != "" {
		scm = &service.SCM{Root: cfg.WorkspaceRoot, Checkout: cfg.SCMCheckout, Push: cfg.ResultPush, PushPrefix: cfg.ResultPrefix, FixtureBundles: cfg.BenchFixturesDir}
	}
	svc := service.New(service.Options{SCM: scm, AllowUnhookedWrites: cfg.AllowUnhookedWrites, RunnerID: cfg.RunnerID, HarnessVersion: cfg.Version, MaxSessions: cfg.MaxSessions, AllowMock: cfg.AllowMock, ContractMock: cfg.MockScript == "contract", InitWorkspaceGit: cfg.WorkspaceGit,
		DefaultAdapter: cfg.DefaultAdapter, DefaultProfile: cfg.DefaultProfile, PolicyBundleHash: cfg.PolicyBundleHash, Images: cfg.Images,
		WorkspaceRoot: cfg.WorkspaceRoot, EgressProxyURL: cfg.EgressProxyURL, EgressDefaults: cfg.EgressDefaults, HookPublicURL: cfg.HookPublicURL,
		NativeApprovalWait: cfg.NativeApprovalWait, CandidateOverlayTenants: cfg.CandidateOverlayTenants,
		Relay:                &relay.Minter{GatewayURL: cfg.ModelGatewayURL, ServiceToken: cfg.ModelGatewayToken, PublicURL: cfg.ModelRelayPublicURL},
		CheckpointEveryTurns: cfg.CheckpointEvery, InterruptGrace: cfg.InterruptGrace, RoleOutputSchemas: roleSchemas,
		ContextReserveTokens: cfg.ContextReserveTokens, ContextShare: cfg.ContextShare,
		Ensemble: loop.EnsembleConfig{Enabled: cfg.EnsembleEnabled, MinTier: minTier, Roles: cfg.EnsembleRoles, Adapters: cfg.EnsembleAdapters},
		Delegation: loop.DelegationConfig{Enabled: cfg.DelegationEnabled, MaxPerSession: cfg.DelegationMax, MaxSE: cfg.DelegationMaxSE,
			BudgetShare: cfg.DelegationBudgetShare, PollInterval: cfg.DelegationPollInterval, WaitTimeout: cfg.DelegationWaitTimeout}},
		store, sm, mgr, svcs, rt, engine, service.DefaultExecutorFactory(cfg.ClaudeBin, cfg.CodexBin, cfg.AllowMock, cfg.AdapterPrices), log)

	// ---- gRPC
	lis, err := net.Listen("tcp", fmt.Sprintf(":%d", cfg.GRPCPort))
	if err != nil {
		return err
	}
	gs := grpc.NewServer(tracing.ServerOptions()...)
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
	// work item result download (git bundle of refs/heads/wi/<id>); the shared service token guards it when set
	mux.Handle("/v1/results/", svc.ResultBundleHandler(os.Getenv("MSN_GRPC_TOKEN")))
	// project deletion: sandboxes, task workspaces and integration repositories of the project's tasks / work items
	mux.Handle("/v1/purge", svc.PurgeHandler(os.Getenv("MSN_GRPC_TOKEN")))
	// browser.qa (Tool Gateway HttpPlaywrightRunner): Playwright + axe-core in an attested browser-qa sandbox; 412 when
	// no attested sandbox can be provided (no pinned MSN_HARNESS_IMAGE_BROWSER_QA, isolation below microvm, …)
	bqa := browserqa.NewRunner(browserqa.Runner{M: mgr, Image: cfg.Images[sandbox.BrowserQA], PolicyBundleHash: cfg.PolicyBundleHash,
		ProxyURL: cfg.EgressProxyURL, Log: log}, cfg.BrowserQAConcurrency)
	if svcs.Evidence != nil {
		bqa.Store = &browserqa.EvidenceStore{Evidence: svcs.Evidence}
	}
	if bqa.Baselines, err = visual.StoreFromEnv(); err != nil {
		return err
	}
	mux.Handle("/v1/browser-qa", browserqa.Handler(bqa, cfg.BrowserQAToken))
	// the same runner behind HarnessService.RunBrowserQa (Tool Gateway GrpcPlaywrightRunner); same bearer token
	svc.BrowserQA, svc.BrowserQAToken = bqa, cfg.BrowserQAToken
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

// bearerUnary / bearerStream add the service token to every outgoing call.
func bearerUnary(token string) grpc.UnaryClientInterceptor {
	return func(ctx context.Context, method string, req, reply any, cc *grpc.ClientConn, invoker grpc.UnaryInvoker, opts ...grpc.CallOption) error {
		return invoker(metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token), method, req, reply, cc, opts...)
	}
}

func bearerStream(token string) grpc.StreamClientInterceptor {
	return func(ctx context.Context, desc *grpc.StreamDesc, cc *grpc.ClientConn, method string, streamer grpc.Streamer, opts ...grpc.CallOption) (grpc.ClientStream, error) {
		return streamer(metadata.AppendToOutgoingContext(ctx, "authorization", "Bearer "+token), desc, cc, method, opts...)
	}
}
