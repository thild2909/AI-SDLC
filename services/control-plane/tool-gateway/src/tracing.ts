/**
 * OpenTelemetry tracing bootstrap (opt-in, zero-cost when off) — the FIRST import of `main.ts`, so the
 * instrumentations hook `require` before `@grpc/grpc-js`, `pg` or `http` are loaded (this package compiles to CommonJS).
 *
 * Enabled only when OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) is set. Then:
 *  - auto-instrumentations: gRPC server + client (`@grpc/grpc-js` — the Invoke surface and the platform PDP / event
 *    clients), HTTP server/client (`node:http`, Nest/Fastify), `pg`, and undici (`fetch`: GitHub / MCP HTTP backends);
 *  - a global TracerProvider exports over OTLP (OTEL_EXPORTER_OTLP_PROTOCOL = http/protobuf (default) | grpc) with a
 *    BatchSpanProcessor; resource `service.name` = OTEL_SERVICE_NAME (default `msn-tool-gateway`) + OTEL_RESOURCE_ATTRIBUTES;
 *  - the global propagator is W3C tracecontext + baggage, so a harness/orchestrator trace continues through the gateway
 *    into the platform (policy evaluation) and the backends.
 * When disabled nothing is installed: the OpenTelemetry API stays the no-op and every span call is free.
 *
 * Privacy rule (docs/modules/observability.md): span attributes carry identifiers, counts, enums and verdicts only —
 * never tool arguments, tool results, prompt/file content or secrets. pg spans keep the parameterised SQL text only.
 */
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { GrpcInstrumentation } from '@opentelemetry/instrumentation-grpc';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { detectResources, envDetector, resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOffSampler, AlwaysOnSampler, BatchSpanProcessor, ParentBasedSampler, SimpleSpanProcessor, TraceIdRatioBasedSampler, TracerProvider, type Sampler, type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

export const DEFAULT_SERVICE_NAME = 'msn-tool-gateway';

export interface TracingHandle {
  /** True when a tracer provider was installed in this process. */
  readonly enabled: boolean;
  /** Flushes pending spans, uninstalls instrumentations and the global provider. Safe to call when disabled / twice. */
  shutdown(): Promise<void>;
}

export interface StartTracingOptions {
  env?: NodeJS.ProcessEnv;
  serviceName?: string;
  serviceVersion?: string;
  /** Tests: export synchronously to this exporter (InMemorySpanExporter) instead of OTLP; still requires `env` to enable. */
  exporter?: SpanExporter;
  /** Register auto-instrumentations (default true). */
  instrument?: boolean;
}

const NOOP: TracingHandle = { enabled: false, shutdown: async () => {} };

/** Whether the environment asks for tracing (an OTLP endpoint is set). */
export function tracingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()) && env.OTEL_SDK_DISABLED?.trim().toLowerCase() !== 'true';
}

/** OTEL_EXPORTER_OTLP_(TRACES_)PROTOCOL → 'grpc' | 'http'; anything else fails startup. */
export function otlpProtocol(env: NodeJS.ProcessEnv): 'grpc' | 'http' {
  const proto = (env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL || env.OTEL_EXPORTER_OTLP_PROTOCOL || 'http/protobuf').trim().toLowerCase();
  if (proto === 'grpc') return 'grpc';
  if (proto === 'http/protobuf' || proto === 'http') return 'http';
  throw new Error(`OTEL_EXPORTER_OTLP_PROTOCOL '${proto}' not supported (grpc | http/protobuf)`);
}

function otlpExporter(proto: 'grpc' | 'http'): SpanExporter {
  // required lazily, AFTER the instrumentations are registered (the gRPC exporter loads @grpc/grpc-js);
  // endpoint, headers, timeout come from the standard OTEL_EXPORTER_OTLP_* env (read by the exporter)
  if (proto === 'grpc') return new (require('@opentelemetry/exporter-trace-otlp-grpc') as typeof import('@opentelemetry/exporter-trace-otlp-grpc')).OTLPTraceExporter();
  return new (require('@opentelemetry/exporter-trace-otlp-proto') as typeof import('@opentelemetry/exporter-trace-otlp-proto')).OTLPTraceExporter();
}

/** OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG (the trace SDK does not read them itself). Default parentbased_always_on. */
export function samplerFromEnv(env: NodeJS.ProcessEnv): Sampler {
  const name = (env.OTEL_TRACES_SAMPLER || 'parentbased_always_on').trim().toLowerCase();
  const arg = Number(env.OTEL_TRACES_SAMPLER_ARG ?? '1');
  const ratio = Number.isFinite(arg) && arg >= 0 && arg <= 1 ? arg : 1;
  switch (name) {
    case 'always_on': return new AlwaysOnSampler();
    case 'always_off': return new AlwaysOffSampler();
    case 'traceidratio': return new TraceIdRatioBasedSampler(ratio);
    case 'parentbased_always_on': return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    case 'parentbased_always_off': return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_traceidratio': return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
    default: throw new Error(`OTEL_TRACES_SAMPLER '${name}' not supported`);
  }
}

let active: TracingHandle | undefined;

/** Installs tracing when configured; otherwise returns a no-op handle and installs nothing. */
export function startTracing(opts: StartTracingOptions = {}): TracingHandle {
  const env = opts.env ?? process.env;
  if (!tracingConfigured(env)) return NOOP;
  if (active) return active;
  // validate the configuration before installing anything
  const proto = otlpProtocol(env);
  const sampler = samplerFromEnv(env);

  const unregister = opts.instrument === false ? () => {} : registerInstrumentations({
    instrumentations: [
      new GrpcInstrumentation(),
      new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => /^\/(healthz|readyz|metrics)\b/.test(req.url ?? '') }),
      new PgInstrumentation({ enhancedDatabaseReporting: false, requireParentSpan: true }),
      new UndiciInstrumentation(),
    ],
  });

  const exporter = opts.exporter ?? otlpExporter(proto);
  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: opts.serviceName || env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME,
    [ATTR_SERVICE_VERSION]: opts.serviceVersion ?? env.MSN_SERVICE_VERSION ?? '0.1.0',
  }).merge(detectResources({ detectors: [envDetector] }));
  const provider = new TracerProvider({ resource, sampler, spanProcessors: [opts.exporter ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({ exporter })] });

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }));
  trace.setGlobalTracerProvider(provider);

  let done = false;
  const handle: TracingHandle = {
    enabled: true,
    async shutdown() {
      if (done) return;
      done = true;
      try { await provider.shutdown(); } finally {
        unregister();
        trace.disable(); propagation.disable(); context.disable();
        if (active === handle) active = undefined;
      }
    },
  };
  active = handle;
  return handle;
}
