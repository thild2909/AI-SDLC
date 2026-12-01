package tracing

import (
	"context"
	"net"
	"testing"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
	"go.opentelemetry.io/otel/trace/noop"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
)

func reset(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		otel.SetTracerProvider(noop.NewTracerProvider())
		otel.SetTextMapPropagator(propagation.TraceContext{})
		enabled.Store(false)
	})
}

func TestInitIsNoopWithoutEndpoint(t *testing.T) {
	reset(t)
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
	otel.SetTracerProvider(noop.NewTracerProvider())
	shutdown, err := Init(context.Background(), "harness-runner", "test")
	if err != nil {
		t.Fatal(err)
	}
	if Enabled() || ServerOptions() != nil || DialOptions() != nil {
		t.Fatal("tracing must be off without OTEL_EXPORTER_OTLP_ENDPOINT")
	}
	if _, ok := otel.GetTracerProvider().(noop.TracerProvider); !ok {
		t.Fatal("global provider must stay the no-op provider")
	}
	if err := shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestInitEnabledWithEndpoint(t *testing.T) {
	reset(t)
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
	t.Setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")
	shutdown, err := Init(context.Background(), "harness-runner", "test")
	if err != nil {
		t.Fatal(err)
	}
	if !Enabled() || len(ServerOptions()) != 1 || len(DialOptions()) != 1 {
		t.Fatal("tracing must be on with OTEL_EXPORTER_OTLP_ENDPOINT")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_ = shutdown(ctx)
	if Enabled() {
		t.Fatal("shutdown must disable")
	}
}

func TestGRPCPropagation(t *testing.T) {
	reset(t)
	exp := tracetest.NewInMemoryExporter()
	tp := Install("harness-runner", exp)
	defer func() { _ = tp.Shutdown(context.Background()) }()
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer(ServerOptions()...)
	probe := healthpb.Health_ServiceDesc
	probe.ServiceName = "msn.test.v1.Probe" // health probes themselves are filtered out
	srv.RegisterService(&probe, health.NewServer())
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()
	cc, err := grpc.NewClient(lis.Addr().String(), append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials())}, DialOptions()...)...)
	if err != nil {
		t.Fatal(err)
	}
	defer cc.Close()
	ctx, parent := otel.Tracer("test").Start(context.Background(), "parent")
	if err := cc.Invoke(ctx, "/msn.test.v1.Probe/Check", &healthpb.HealthCheckRequest{}, &healthpb.HealthCheckResponse{}); err != nil {
		t.Fatal(err)
	}
	parent.End()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		for _, s := range exp.GetSpans() {
			if s.SpanKind == trace.SpanKindServer {
				if s.SpanContext.TraceID() != parent.SpanContext().TraceID() {
					t.Fatal("server span is not in the caller's trace")
				}
				return
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("no server span")
}
