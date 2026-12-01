// Package tracing configures OpenTelemetry distributed tracing (opt-in, zero-cost when off).
//
// Tracing is enabled only when OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is set. Then a
// global SDK TracerProvider exports spans over OTLP (OTEL_EXPORTER_OTLP_PROTOCOL = http/protobuf (default) | grpc),
// the global propagator is W3C tracecontext + baggage, and ServerOptions/DialOptions attach the otelgrpc stats
// handlers so trace context flows across services. When disabled nothing is installed: the global provider stays
// the OpenTelemetry no-op, no gRPC handlers are added and every span call is a no-op.
//
// Privacy rule: span attributes carry identifiers, counts and verdicts only — never prompt, tool or file content.
package tracing

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"google.golang.org/grpc"
	"google.golang.org/grpc/stats"
)

var enabled atomic.Bool

// Configured reports whether the environment asks for tracing (an OTLP endpoint is set).
func Configured() bool {
	return strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")) != "" ||
		strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")) != ""
}

// Enabled reports whether Init (or Install) installed a tracer provider in this process.
func Enabled() bool { return enabled.Load() }

// Init installs the global OTLP tracer provider when Configured(); otherwise it is a no-op. The returned shutdown
// flushes pending spans and must be called before exit (it is safe to call when tracing is off).
func Init(ctx context.Context, serviceName, version string) (shutdown func(context.Context) error, err error) {
	noop := func(context.Context) error { return nil }
	if !Configured() {
		return noop, nil
	}
	var exp sdktrace.SpanExporter
	proto := os.Getenv("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL")
	if proto == "" {
		proto = os.Getenv("OTEL_EXPORTER_OTLP_PROTOCOL")
	}
	switch strings.ToLower(strings.TrimSpace(proto)) {
	case "grpc":
		exp, err = otlptracegrpc.New(ctx) // endpoint, headers, TLS from the standard OTEL_EXPORTER_OTLP_* env
	case "", "http/protobuf", "http":
		exp, err = otlptracehttp.New(ctx)
	default:
		return noop, fmt.Errorf("OTEL_EXPORTER_OTLP_PROTOCOL %q not supported (grpc | http/protobuf)", proto)
	}
	if err != nil {
		return noop, fmt.Errorf("otlp trace exporter: %w", err)
	}
	tp, err := newProvider(ctx, serviceName, version, sdktrace.WithBatcher(exp))
	if err != nil {
		return noop, err
	}
	install(tp)
	return func(ctx context.Context) error {
		enabled.Store(false)
		return tp.Shutdown(ctx)
	}, nil
}

// Install installs a tracer provider exporting synchronously to exp (tests: tracetest.NewInMemoryExporter()).
func Install(serviceName string, exp sdktrace.SpanExporter) *sdktrace.TracerProvider {
	tp, _ := newProvider(context.Background(), serviceName, "test", sdktrace.WithSyncer(exp))
	install(tp)
	return tp
}

func newProvider(ctx context.Context, serviceName, version string, opt sdktrace.TracerProviderOption) (*sdktrace.TracerProvider, error) {
	base := resource.NewSchemaless(attribute.String("service.name", serviceName), attribute.String("service.version", version),
		attribute.String("service.namespace", "msn-aisdlc"))
	env, err := resource.New(ctx, resource.WithFromEnv()) // OTEL_SERVICE_NAME / OTEL_RESOURCE_ATTRIBUTES override
	if err != nil {
		return nil, fmt.Errorf("otel resource: %w", err)
	}
	res, err := resource.Merge(base, env)
	if err != nil {
		res = base
	}
	// sampler: the SDK honours OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG (default parentbased_always_on)
	return sdktrace.NewTracerProvider(opt, sdktrace.WithResource(res)), nil
}

func install(tp *sdktrace.TracerProvider) {
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(propagation.TraceContext{}, propagation.Baggage{}))
	enabled.Store(true)
}

// ServerOptions returns the otelgrpc server stats handler when tracing is enabled (nil otherwise).
func ServerOptions() []grpc.ServerOption {
	if !Enabled() {
		return nil
	}
	return []grpc.ServerOption{grpc.StatsHandler(otelgrpc.NewServerHandler(otelgrpc.WithFilter(notHealth)))}
}

// DialOptions returns the otelgrpc client stats handler when tracing is enabled (nil otherwise).
func DialOptions() []grpc.DialOption {
	if !Enabled() {
		return nil
	}
	return []grpc.DialOption{grpc.WithStatsHandler(otelgrpc.NewClientHandler(otelgrpc.WithFilter(notHealth)))}
}

// notHealth keeps gRPC health probes out of the traces.
func notHealth(info *stats.RPCTagInfo) bool {
	return !strings.HasPrefix(info.FullMethodName, "/grpc.health.v1.Health/")
}

// ShutdownTimeout bounds the final flush on exit.
const ShutdownTimeout = 5 * time.Second
