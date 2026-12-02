// Command orchestrator runs the MSN orchestrator: `worker` (Temporal worker, task queue msn-orchestration),
// `server` (gRPC OrchestratorService facade on MSN_ORCHESTRATOR_PORT) or `all` (both, default).
// Health and Prometheus metrics are served on MSN_ORCHESTRATOR_METRICS_PORT (9464).
package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/app"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/config"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/telemetry"
	"github.com/mindsupernova/msn-aisdlc/services/control-plane/orchestrator/internal/tracing"
	"go.temporal.io/sdk/client"
	tlog "go.temporal.io/sdk/log"
)

func main() {
	mode := "all"
	if len(os.Args) > 1 {
		mode = os.Args[1]
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil)).With("service", "orchestrator", "mode", mode)
	if err := run(mode, log); err != nil {
		log.Error("orchestrator exited", "error", err)
		os.Exit(1)
	}
}

func run(mode string, log *slog.Logger) error {
	if mode != "worker" && mode != "server" && mode != "all" {
		return fmt.Errorf("usage: orchestrator [worker|server|all] (got %q)", mode)
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// OpenTelemetry tracing: on only when OTEL_EXPORTER_OTLP_ENDPOINT is set; shutdown flushes pending spans.
	shutdownTracing, err := tracing.Init(ctx, "orchestrator", "v1")
	if err != nil {
		return err
	}
	defer func() {
		sctx, cancel := context.WithTimeout(context.Background(), tracing.ShutdownTimeout)
		defer cancel()
		if err := shutdownTracing(sctx); err != nil {
			log.Warn("trace flush failed", "error", err)
		}
	}()
	if tracing.Enabled() {
		log.Info("opentelemetry tracing enabled", "endpoint", os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"))
	}
	interceptors, err := tracing.TemporalInterceptors()
	if err != nil {
		return fmt.Errorf("temporal tracing interceptor: %w", err)
	}

	tc, err := client.Dial(client.Options{HostPort: cfg.TemporalAddress, Namespace: cfg.TemporalNamespace, Logger: tlog.NewStructuredLogger(log), Interceptors: interceptors})
	if err != nil {
		return fmt.Errorf("temporal dial %s: %w", cfg.TemporalAddress, err)
	}
	defer tc.Close()

	m := telemetry.NewMetrics()
	go func() {
		if err := m.Serve(ctx, fmt.Sprintf(":%d", cfg.MetricsPort)); err != nil {
			log.Error("metrics endpoint failed", "error", err)
		}
	}()

	go app.WatchTemporal(ctx, tc, m, 10*time.Second, log)

	errc := make(chan error, 2)
	if mode == "worker" || mode == "all" {
		go func() { errc <- app.RunWorker(ctx, cfg, tc, m, log) }()
	}
	if mode == "server" || mode == "all" {
		go func() { errc <- app.RunServer(ctx, cfg, tc, m, log) }()
	}
	select {
	case <-ctx.Done():
		return nil
	case err := <-errc:
		return err
	}
}
