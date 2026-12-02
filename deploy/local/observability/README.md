# Local observability stack (docker compose `msn-aisdlc`)

Start only these services (the rest of the stack is untouched):

```bash
docker compose -f deploy/local/compose.yaml up -d otel-collector jaeger prometheus grafana
```

| Service | Address | Notes |
|---|---|---|
| OpenTelemetry Collector | OTLP gRPC `localhost:4317`, OTLP HTTP `localhost:4318` | `otel-collector.yaml`: traces → Jaeger, span-derived RED metrics (`spanmetrics` connector, `otel_traces_span_metrics_*`) + OTLP metrics → Prometheus exporter `otel-collector:8889` (compose network only), health `:13133` (compose network only) |
| Jaeger (all-in-one) | UI http://localhost:16686 | receives OTLP from the collector only |
| Prometheus | http://localhost:9090 | `prometheus.yml`, 7-day retention; scrapes the host processes started by `tools/devstack.py` via `host.docker.internal` |
| Grafana | http://localhost:3001 (`admin` / `msn_dev_password`, anonymous viewer) | datasources Prometheus (`uid: prometheus`) + Jaeger (`uid: jaeger`); dashboard **MSN — LLM & agents overview** (`uid: msn-llm-overview`, home dashboard) |

Scraped `/metrics` endpoints (host ports): model-gateway `4000`, ai `8090`, platform `8080`, tool-gateway `8081`,
orchestrator `9464`, harness-runner `9465` (devstack's `MSN_HARNESS_METRICS_PORT`). The guard (Rust) has no metrics
endpoint.

Traces: `tools/devstack.py` sets `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` (+ `OTEL_EXPORTER_OTLP_PROTOCOL=
http/protobuf`, `OTEL_RESOURCE_ATTRIBUTES=deployment.environment=local`) for every service when the collector answers on
`:4318` at start (`MSN_DEVSTACK_OTEL=auto`, default; `on` forces it, `off` disables it; an explicit
`OTEL_EXPORTER_OTLP_ENDPOINT` in your shell wins). Restart a service to pick it up (`tools/devstack.py restart <svc>`).

Dashboard panels: cost / tokens / calls / failure ratio (range), tokens per second by model and type, cost per hour by
model, LLM latency p50 / p95 and stream TTFT, failures (upstream errors by kind, policy denials, failovers), gateway
requests by outcome, harness tool calls by result, session outcomes + breaker trips, tool-call latency p95 by capability
(span metrics), model-gateway breaker state, service `up`. A `tenant` variable filters the gateway metrics.
The same dashboard JSON ships in the Helm chart (`deploy/helm/msn-control/files/grafana/`, `grafanaDashboards.enabled`);
keep both copies identical.
