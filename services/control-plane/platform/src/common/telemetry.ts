/**
 * Manual span helpers (OpenTelemetry API only — no SDK). With tracing off (see `src/tracing.ts`) the global provider is
 * the no-op one and these helpers cost a non-recording span.
 *
 * Privacy rule: attributes are identifiers, enums, counts and verdicts — never prompt/tool/file content, reasons
 * (free text) or secrets. Callers pass only such values; `undefined` attributes are dropped.
 */
import { SpanKind, SpanStatusCode, context, propagation, trace, type Attributes, type AttributeValue, type Span } from '@opentelemetry/api';

export const TRACER_NAME = '@msn/platform';

export function tracer() { return trace.getTracer(TRACER_NAME); }

export type SpanAttrs = Record<string, AttributeValue | undefined | null>;

export function clean(attrs: SpanAttrs): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/** Runs `fn` inside an active span; exceptions are recorded (type + message only) and the status set to ERROR. */
export async function withSpan<T>(name: string, attrs: SpanAttrs, fn: (span: Span) => Promise<T>, kind: SpanKind = SpanKind.INTERNAL): Promise<T> {
  return tracer().startActiveSpan(name, { kind, attributes: clean(attrs) }, async (span) => {
    try {
      return await fn(span);
    } catch (e) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: e instanceof Error ? e.name : 'error' });
      span.setAttribute('error.type', e instanceof Error ? (e as { code?: unknown }).code !== undefined ? String((e as { code?: unknown }).code) : e.name : 'unknown');
      throw e;
    } finally {
      span.end();
    }
  });
}

/** Sets attributes on the currently active span (no-op when none / tracing off). */
export function annotateActiveSpan(attrs: SpanAttrs): void {
  trace.getActiveSpan()?.setAttributes(clean(attrs));
}

/** Injects the active trace context (W3C traceparent/tracestate/baggage) into a header carrier (e.g. NATS headers). */
export function injectTraceContext(carrier: { set(k: string, v: string): void }): void {
  propagation.inject(context.active(), carrier, { set: (c, k, v) => c.set(k, v) });
}
