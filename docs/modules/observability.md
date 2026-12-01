# Module: Observability — distributed tracing (OpenTelemetry) + metrics

Every service can export OpenTelemetry traces over OTLP. Tracing is **opt-in and zero-cost when off**: nothing is
installed unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set. Metrics stay on
Prometheus (`/metrics` per service). Design reference: `docs/architecture/06-harness-reference-architecture.md` §9
(observability).

## Trace propagation

W3C `traceparent` / `tracestate` (+ `baggage`) crosses every hop, so one work item is one trace end to end:

```
console ─HTTP─► platform (TS) ─gRPC─► orchestrator (Go) ─Temporal headers─► workflow ─► activity
                                                                                       │ gRPC
                                                                                       ▼
                                                    ai (Python): AgentGraph / Intelligence / Memory / Context
                                                      │ httpx (LiteLLM)            │ gRPC HarnessService.StartTask
                                                      ▼                            ▼
                                            model-gateway (Python)     harness-runner (Go): task → turn → tool_call
                                              │ httpx → providers        │ gRPC: platform (policy, evidence, inbox),
                                              │ gRPC aio → guard         │ tool-gateway, guard, ai (context, memory)
```

| Hop | Mechanism | Status |
|---|---|---|
| orchestrator gRPC server + ai/platform clients | `otelgrpc` stats handlers | done |
| orchestrator workflows / activities | Temporal OpenTelemetry interceptor (`go.temporal.io/sdk/contrib/opentelemetry`) — context rides in Temporal headers | done |
| harness-runner gRPC server + platform/tool-gateway/guard/ai clients | `otelgrpc` stats handlers; detached sessions continue the StartTask/Resume trace | done |
| harness loop | `harness.task.run` / `.resume` → `harness.turn` → `harness.tool_call` | done |
| ai gRPC server + clients, httpx, FastAPI | `opentelemetry-instrumentation-grpc/httpx/fastapi` | done |
| ai domain spans | `llm.complete`, `memory.retrieve`, `context.assemble`, `rag.search` → `rag.rerank`, `judgment.decide`, `groundedness.verify` | done |
| model-gateway | FastAPI server span (continues `llm.complete`), `mgw.<endpoint>` request span, httpx → providers, gRPC aio → guard | done |
| platform, tool-gateway (TS) | `@opentelemetry/sdk-trace` + grpc-js / http / pg / undici instrumentation; manual policy / gate / inbox / event / NATS / tool-invoke spans | done — see [TypeScript services](#typescript-services-platform-tool-gateway) |
| guard (Rust) | `tracing-opentelemetry` + tonic propagation | not instrumented: callers' client spans show its latency/status |

Health probes (`grpc.health.v1.Health/*`, `/healthz`, `/readyz`, `/metrics`) are not traced.

## Privacy rule — no content in spans

Span attributes are **identifiers, counts, tiers, verdicts, codes and latencies**. Never prompt or message text, search
queries, memory / evidence / document content, tool arguments or output, file content, claim text, or free-text reasons
and error messages (errors are recorded by type / code). Enforcement:

- Go: attributes are set explicitly from typed fields (`internal/loop/tracing.go`); errors by `herr` code.
- Python: `safe_attrs` drops non-scalars and truncates strings; extractors read ids/counts only; HTTP query strings are
  redacted on server spans; exceptions are recorded by type, not message.
- Tests in every instrumented service plant a secret marker in prompts / args / queries and assert it appears in no
  span attribute, status or event: `harness-runner/internal/loop/tracing_test.go`, `ai/tests/test_telemetry.py`,
  `model-gateway/tests/test_mgw_tracing.py`.

Attribute names follow the OpenTelemetry GenAI conventions where they exist (`gen_ai.request.model`,
`gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`); MSN-specific ones use the `msn.`
prefix (`msn.tenant_id`, `msn.task_id`, `msn.role`, `msn.capability`, `msn.verdict`, `msn.cost_usd`, …). LLM-observability
backends therefore show model, tokens, cost and latency per call, but **no inputs/outputs** — by design.

## Configuration (standard OpenTelemetry env, same for every service)

| Env | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset ⇒ tracing off | collector base URL (`/v1/traces` is appended for HTTP) |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | — | traces-only full URL (also enables tracing) |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` | `http/protobuf` or `grpc` (anything else fails startup) |
| `OTEL_EXPORTER_OTLP_HEADERS` | — | `key=value,…` (URL-encode spaces: `Authorization=Basic%20…`) |
| `OTEL_SERVICE_NAME` | `orchestrator`, `harness-runner`, `msn-ai`, `model-gateway`, `msn-platform`, `msn-tool-gateway` | resource `service.name` |
| `OTEL_RESOURCE_ATTRIBUTES` | — | e.g. `deployment.environment=staging` |
| `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | e.g. `parentbased_traceidratio` / `0.1` |

Spans are batched and flushed on shutdown (orchestrator / harness-runner: deferred flush with a 5 s budget; ai:
`Running.stop()`; model-gateway: app lifespan end + interpreter exit).

## Pointing it at a backend

**Jaeger** (all-in-one, OTLP on 4317/4318, UI on 16686):

```bash
docker run -d --name jaeger -p 16686:16686 -p 4317:4317 -p 4318:4318 jaegertracing/all-in-one:latest
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318            # or :4317 with OTEL_EXPORTER_OTLP_PROTOCOL=grpc
```

**Grafana Tempo**: point at Tempo's OTLP receiver (or an OpenTelemetry Collector / Grafana Alloy in front of it):
`OTEL_EXPORTER_OTLP_ENDPOINT=http://tempo:4318` (HTTP) or `http://tempo:4317` + `OTEL_EXPORTER_OTLP_PROTOCOL=grpc`.

**Langfuse** (OTLP over HTTP only):

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel      # self-hosted: <host>/api/public/otel
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20$(printf '%s' "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" | base64 -w0)"
```

**Arize Phoenix** (OTLP HTTP on 6006, gRPC on 4317):
`OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:6006` (HTTP) or `http://localhost:4317` + `OTEL_EXPORTER_OTLP_PROTOCOL=grpc`.

Several backends at once (e.g. Tempo for the platform view, Langfuse for the LLM view): run an OpenTelemetry Collector
and fan out from its pipeline; services always export to one endpoint.

## Metrics (Prometheus)

| Service | Endpoint | Highlights |
|---|---|---|
| orchestrator | `:9464/metrics` | `msn_orchestrator_activity_total`, `submit_total`, `signal_total` |
| harness-runner | `:9464/metrics` | sessions, dispatch backlog, tool calls, budgets (`internal/service/metrics.go`) |
| ai | `:8090/metrics` | `msn_ai_llm_calls_total`, `msn_ai_llm_tokens_total`, `msn_ai_llm_cost_usd_total`, `msn_ai_llm_call_duration_seconds`, `msn_ai_judgments_total{point,mode,decided_by,agreement}`, `msn_ai_retrieval_duration_seconds{kind}`, `msn_ai_rag_searches_total`, `msn_ai_groundedness_verdicts_total`, `msn_ai_claim_verdicts_total` |
| model-gateway | `:4000/metrics` | `msn_mgw_requests_total`, `msn_llm_tokens_total`, `msn_llm_cost_usd_total`, latency, failovers, redactions, denials |

Metric labels are bounded (tiers, points, modes, verdicts, outcomes); like spans, metrics never carry content.

## TypeScript services (platform, tool-gateway)

Bootstrap: `services/control-plane/{platform,tool-gateway}/src/tracing.ts` (`startTracing()` → `TracingHandle`), loaded
before any application module. Same contract as the Go/Python services: nothing is installed unless
`OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set (`OTEL_SDK_DISABLED=true` also turns it off);
`OTEL_EXPORTER_OTLP_PROTOCOL` = `http/protobuf` (default) | `grpc`, anything else (or an unknown `OTEL_TRACES_SAMPLER`)
fails startup before anything is installed; W3C tracecontext + baggage propagator; `BatchSpanProcessor`.

| | platform (`"type": "module"`) | tool-gateway (CommonJS) |
|---|---|---|
| load order | `main.ts` statically imports only `tracing.js`, starts it, then `await import()`s Nest + the app — static imports would be linked before the hook exists | `main.ts`'s first import is `instrument.ts` (side effect: `startTracing()`), so `require` is hooked before gRPC / pg / http load |
| ESM hook | `module.register('@opentelemetry/instrumentation/hook.mjs', { include: ['@grpc/grpc-js', 'pg'] })` (import-in-the-middle; only those two packages are wrapped) | not needed (require-in-the-middle) |
| auto-instrumentation | `@grpc/grpc-js` server + client, `node:http` (Nest/Fastify server; `/healthz`, `/readyz`, `/metrics` ignored), `pg` (parameterised SQL text only, never bound values; only under a parent span), undici (`fetch`) | same |
| shutdown | SIGTERM/SIGINT drain → `app.close()` → `tracing.shutdown()` (flush) → exit | SIGTERM/SIGINT → `app.close()` (Nest shutdown hooks) → `tracing.shutdown()` → exit |
| `service.name` default | `msn-platform` | `msn-tool-gateway` |

Packages (both): `@opentelemetry/api` 1.10, `sdk-trace` 3 (the 3.x successor of `sdk-trace-base`/`-node`; the SDK no
longer reads `OTEL_TRACES_SAMPLER*`, so `samplerFromEnv()` maps it), `context-async-hooks`, `core`, `resources`,
`semantic-conventions`, `exporter-trace-otlp-proto`, `exporter-trace-otlp-grpc` (loaded lazily, after the
instrumentations), `instrumentation`, `instrumentation-grpc`, `-http`, `-pg`, `-undici`. `@opentelemetry/sdk-node` is not
used (it bundles metrics/logs SDKs and exporters we do not need).

Propagation: inbound gRPC/HTTP continue the caller's trace (orchestrator / harness-runner / console → platform;
harness-runner → tool-gateway); outbound gRPC continues it (platform → orchestrator / ai / guard; tool-gateway → platform
PDP + events). Result: a tool call is one trace `harness.tool_call` → `tool_gateway.invoke` → `platform.policy.evaluate`.

Manual spans (helpers `withSpan` / `annotateActiveSpan` in `platform/src/common/telemetry.ts`, `tool-gateway/src/telemetry.ts`;
exceptions set status ERROR + `error.type` = error code / class name, never the message):

| Span | Where | Attributes |
|---|---|---|
| `platform.policy.evaluate` | `PolicyService.evaluate` | `msn.policy.phase`, `.action`, `.capability`, `.side_effect_class`, `.role`, `.verdict`, `.decided_by`, `.deciding` (policy ids), `.decision_id`, `.labels`, `.held`, `.errors` (count); `msn.tenant_id`, `msn.task_id` |
| `platform.gates.evaluate` | `EvidenceService.evaluateGates` | `msn.gates.requested`, `msn.gates`, `msn.gates.all_passed`, `msn.gates.unsatisfied`, `msn.risk_tier`, task / work item id |
| `platform.gate.evaluate` (child, one per gate) | same | `msn.gate`, `msn.gate.status`, `msn.gate.passed`, `msn.gate.waived`, `msn.gate.evidence_count`, `msn.gate.proof_level` |
| `platform.inbox.decide` | `LifecycleService.decide` | `msn.inbox.item_id`, `.kind`, `.decision`, `.status`, `.awaiting_second_approver`, task / work item id |
| `platform.event.append` | `appendEventTx` (every event-log append) | `msn.event.type`, `msn.event.id`, `msn.event.seq`, `msn.event.duplicate`, `msn.tenant_id` |
| `<subject> publish` (PRODUCER) | `NatsJetStreamSink.publish` (outbox relay) | `messaging.system=nats`, `messaging.destination.name`, `messaging.message.id`, `msn.event.type`; injects `traceparent` into the NATS message headers (there is no nats.js auto-instrumentation) |
| `tool_gateway.invoke` | `ToolGateway.invoke` | `msn.tool.capability`, `.id`, `.backend`, `.side_effect_class`, `.outcome` (`ok` or error code), `.ok`, `.error_code`, `.retryable`, `.injection_flagged`, `.injection_severity`, `.trust`, `.attempts`, `.items` (count), `.replayed`, `.latency_ms`, `.wall_ms`, `.invocation_id`, `msn.policy.decision_id`; status ERROR when not ok |

Never in TS spans: tool arguments, tool result items / injection excerpts, policy reasons, inbox answers / rationales,
event payloads, policy `resource` (may be a path), error messages. Tests (`InMemorySpanExporter`, a secret marker planted
in args / results / content / payloads): `platform/test/tracing.test.ts`, `tool-gateway/test/tracing.test.ts` — no-op
when disabled, spans + attributes when enabled, no content in any attribute / event / status.

Known gaps: the outbox relay publishes asynchronously, so the NATS publish span starts a new trace (the request trace is
not stored on the outbox row); NATS consumers do not yet extract `traceparent`. Fastify route-level spans
(`@fastify/otel`) are not added — the `http` server span carries method, target and status code.
