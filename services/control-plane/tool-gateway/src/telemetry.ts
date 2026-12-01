/**
 * Manual span helpers (OpenTelemetry API only — no SDK). With tracing off (`src/tracing.ts`) the global provider is the
 * no-op one and these helpers cost a non-recording span.
 *
 * Privacy rule: attributes are identifiers, enums, counts, flags and latencies — never tool arguments, tool results,
 * error messages (they may echo input) or secrets. `undefined` attributes are dropped.
 */
import { SpanKind, SpanStatusCode, trace, type Attributes, type AttributeValue, type Span } from '@opentelemetry/api';

export const TRACER_NAME = '@msn/tool-gateway';

export function tracer() { return trace.getTracer(TRACER_NAME); }

export type SpanAttrs = Record<string, AttributeValue | undefined | null>;

export function clean(attrs: SpanAttrs): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/** Runs `fn` inside an active span; a thrown exception sets status ERROR + `error.type` (class name only). */
export async function withSpan<T>(name: string, attrs: SpanAttrs, fn: (span: Span) => Promise<T>, kind: SpanKind = SpanKind.INTERNAL): Promise<T> {
  return tracer().startActiveSpan(name, { kind, attributes: clean(attrs) }, async (span) => {
    try {
      return await fn(span);
    } catch (e) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: e instanceof Error ? e.name : 'error' });
      span.setAttribute('error.type', e instanceof Error ? e.name : 'unknown');
      throw e;
    } finally {
      span.end();
    }
  });
}
