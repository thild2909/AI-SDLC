package tracing

import (
	"context"
	"net"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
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
	shutdown, err := Init(context.Background(), "orchestrator", "test")
	require.NoError(t, err)
	require.False(t, Enabled())
	require.Nil(t, ServerOptions())
	require.Nil(t, DialOptions())
	ics, err := TemporalInterceptors()
	require.NoError(t, err)
	require.Nil(t, ics)
	_, isNoop := otel.GetTracerProvider().(noop.TracerProvider)
	require.True(t, isNoop, "global provider must stay the no-op provider")
	_, span := otel.Tracer("x").Start(context.Background(), "s")
	require.False(t, span.SpanContext().IsValid())
	require.NoError(t, shutdown(context.Background()))
}

func TestInitEnabledWithEndpoint(t *testing.T) {
	reset(t)
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1") // nothing listens: export fails silently
	shutdown, err := Init(context.Background(), "orchestrator", "test")
	require.NoError(t, err)
	require.True(t, Enabled())
	require.Len(t, ServerOptions(), 1)
	require.Len(t, DialOptions(), 1)
	ics, err := TemporalInterceptors()
	require.NoError(t, err)
	require.Len(t, ics, 1)
	require.Contains(t, otel.GetTextMapPropagator().Fields(), "traceparent")
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // do not wait for the unreachable collector
	_ = shutdown(ctx)
	require.False(t, Enabled())
}

func TestUnsupportedProtocol(t *testing.T) {
	reset(t)
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
	t.Setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "carrier-pigeon")
	_, err := Init(context.Background(), "orchestrator", "test")
	require.Error(t, err)
	require.False(t, Enabled())
}

// TestGRPCPropagation: a client span's trace id reaches the server through the otelgrpc handlers (W3C traceparent).
func TestGRPCPropagation(t *testing.T) {
	reset(t)
	exp := tracetest.NewInMemoryExporter()
	tp := Install("orchestrator", exp)
	defer func() { _ = tp.Shutdown(context.Background()) }()

	lis, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	srv := grpc.NewServer(ServerOptions()...)
	hs := health.NewServer()
	healthpb.RegisterHealthServer(srv, hs)
	probe := healthpb.Health_ServiceDesc
	probe.ServiceName = "msn.test.v1.Probe"
	srv.RegisterService(&probe, hs)
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()

	cc, err := grpc.NewClient(lis.Addr().String(), append([]grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials())}, DialOptions()...)...)
	require.NoError(t, err)
	defer cc.Close()
	ctx, parent := otel.Tracer("test").Start(context.Background(), "parent")
	// health probes are filtered, so call the same handler registered under a non-health service name
	require.NoError(t, cc.Invoke(ctx, "/msn.test.v1.Probe/Check", &healthpb.HealthCheckRequest{}, &healthpb.HealthCheckResponse{}))
	parent.End()

	var client, server *tracetest.SpanStub
	require.Eventually(t, func() bool { // the server span ends after the response is written
		client, server = nil, nil
		spans := exp.GetSpans()
		for i := range spans {
			switch spans[i].SpanKind {
			case trace.SpanKindClient:
				client = &spans[i]
			case trace.SpanKindServer:
				server = &spans[i]
			}
		}
		return client != nil && server != nil
	}, 2*time.Second, 10*time.Millisecond, "client and server spans")
	require.Equal(t, parent.SpanContext().TraceID(), client.SpanContext.TraceID())
	require.Equal(t, parent.SpanContext().TraceID(), server.SpanContext.TraceID(), "trace context crossed the wire")
	require.Equal(t, "orchestrator", resourceName(server))

	// health probes are not traced
	n := len(exp.GetSpans())
	_, err = healthpb.NewHealthClient(cc).Check(context.Background(), &healthpb.HealthCheckRequest{})
	require.NoError(t, err)
	require.Len(t, exp.GetSpans(), n)
}

func resourceName(s *tracetest.SpanStub) string {
	for _, kv := range s.Resource.Attributes() {
		if kv.Key == "service.name" {
			return kv.Value.AsString()
		}
	}
	return ""
}
