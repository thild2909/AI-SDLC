/**
 * Side-effect module: starts OpenTelemetry tracing (no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set). It must be the
 * FIRST import of `main.ts` — CommonJS evaluates imports in order, so the instrumentations hook `require` before the
 * application loads `@grpc/grpc-js`, `pg` and `http`.
 */
import { startTracing } from './tracing.js';

export const tracing = startTracing();
