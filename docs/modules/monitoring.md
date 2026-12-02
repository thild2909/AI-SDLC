# Module: Monitoring & maintenance (SDLC stage 8) + feedback loop

Monitors the **deployed customer application** (not the platform itself — that is [observability](observability.md)).
Flow: collect signals (alerts, error events, metric samples, health probes) → detect anomalies → deduplicate and
classify into incidents → propose a root cause (RCA) → file a bug work item into the backlog through the normal
lifecycle → suggest (never perform automatically) a rollback of the suspected release.
Outputs: monitoring dashboard (console `/monitoring`), incident reports with timeline, RCA, improvement backlog.

Code: `services/control-plane/platform/src/monitoring/` (decorator-free domain classes + Nest wiring), migration
`db/postgres/migrations/0034_monitoring.sql`, console `apps/console/app/monitoring/`.

| File | Role |
|---|---|
| `types.ts` | vocabulary + zod inputs (severity sev1–sev4, classification, statuses, generic signal schema) |
| `ingest.ts` | pure webhook parsers: Alertmanager, Sentry, generic JSON → normalised signals |
| `rules.ts` | pure detection: classification, fingerprint, thresholds + rolling z-score, severity, probe-window stats, incident state machine |
| `rca.ts` | pure RCA correlation, rollback suggestion, bug description |
| `store.ts` | `PgMonitoringStore` (RLS) + `InMemoryMonitoringStore` (unit tests) |
| `facts.ts` | read port onto `deploy.*` / `review.*` / `core.projects` + environment health write-back |
| `monitoring.service.ts` | ingest → detect → dedupe → RCA → bug; human actions; health poll; ingest tokens |
| `api.ts`, `controller.ts`, `../trpc/monitoring.router.ts`, `monitoring.module.ts` | transports + wiring |

## Data model (`monitoring.*`, RLS by tenant)

- `ingest_tokens` — project-scoped webhook credentials (`msnmon.<b64url tenant>.<token id>.<secret>`; only the SHA-256 of the secret is stored), optional environment pin, revocable.
- `incidents` — `status` open | acknowledged | mitigated | resolved, `severity` sev1–sev4, `classification` availability | latency | error_rate | saturation | security | data, `fingerprint` (unique among non-resolved incidents of a tenant), first/last seen, signal count, environment / release / deployment at detection, `rca` jsonb, `rollback_suggested`, `bug_work_item_id` (claimed once).
- `signals` — append-only raw signals bound to project + environment (+ release / deployment running there), with classification, fingerprint, `anomalous`, `resolved` and the incident they fed.
- `incident_events` — append-only timeline (`opened`, `severity_changed`, `status_changed`, `rca_proposed`, `bug_created`, `bug_failed`, `rollback_requested`).

## Detection (deterministic, `rules.ts`)

- **Binding**: a project ingest token pins the project (and optionally the environment); payload labels cannot escape it. Environment by id or name within the project; release by id or version (else the release currently running on the environment).
- **Classification**: explicit `classification` (payload / label) → keywords in name / message (security, data, availability, latency, saturation, error_rate) → logs are `error_rate`, other signals `availability`.
- **Anomalous**: firing alert; error log event unless declared sev4; metric breaching its `threshold` (`comparison` gt default / lt); metric with |z| ≥ 3 against the rolling history (last 50 samples, ≥ 5 needed, same metric + environment) in the bad direction. Resolved signals and metrics back within threshold **mitigate** an open incident of the same fingerprint.
- **Severity**: declared severity, else availability sev1, security / data sev2, ≥ 2× threshold or |z| ≥ 6 sev2, otherwise sev3; then staging / custom environments −1 level, development −2. Alertmanager `severity` label: critical/page → sev1, error/high → sev2, warning → sev3, info → sev4. Sentry level: fatal → sev2, error → sev3, warning/info → sev4 (one error event is not an outage).
- **Dedupe**: fingerprint = sha256(project, environment, signal name). Repeat signals update `last_seen`, `signal_count`, escalate severity (never lower it) and reopen a mitigated incident; after `resolved` a recurrence opens a new incident.

## RCA (deterministic, `rca.ts`)

Correlates the incident with deployments to its environment in a window (default 24 h, `MSN_MONITORING_RCA_WINDOW_HOURS`) before the first signal (+5 min slack), the work items of the suspected release, their change sets (`review.change_sets` / `review.files`: head commit + changed paths) and the incident's signals.
Suspect = deployment of a release named by the signals (release label), else the most recent one. Confidence = 0.35 + recency (≤ 1 h +0.30, ≤ 6 h +0.15, else +0.05) + still current +0.10 + named by the signals +0.15 + error/latency/availability +0.05 − already rolled back 0.20 − several candidates 0.05 (clamped 0.05–0.95).
Suspected work items are ranked by terms shared between the signals and the item titles / changed file paths, then risk tier.
`recommendedAction`: **rollback** (suspect still running + executable rollback plan + confidence ≥ 0.6 + sev1/sev2), **hotfix** (confidence ≥ 0.4), else **investigate**. No deployment in the window ⇒ investigate (infrastructure / dependency / load). `rollbackSuggested` = sev1 and the suspected release is the one currently deployed.

## AI RCA hypotheses (Monitoring Agent, proposal only)

After the deterministic RCA is saved, the platform calls the intelligence service `IntelligenceService.AnalyzeIncident`
(`api/proto/msn/ai/v1/ai.proto`) with the incident, its signals, the changes of the suspected release (work item, change
set ref, risk tier, head commit, changed files) and the deterministic RCA. The intelligence service runs it as an
agent run of role `monitoring` (persona, token / time budget, OTel span, durable `agent_run` evidence; see
`services/intelligence/ai/README.md`). Signals and changes go into the prompt inside nonce-delimited *untrusted* blocks.
The model's output is validated: confidences clamped, evidence refs limited to refs that were sent, hypotheses without
evidence capped at 0.3, and `rollback` is downgraded unless the deterministic RCA already recommended it. No LM or
invalid output ⇒ rule twin (`decided_by: rule`: the deterministic RCA restated as hypotheses).

- Stored separately in `monitoring.incidents.ai_rca` (jsonb, migration `0041_ai_proposals.sql`) as
  `aiRca: {hypotheses[{id, statement, confidence, evidenceRefs, suspectedWorkItemId, suspectedChangeRef, category}],
  recommendedAction, decidedBy, agentRunId, summary, notes, basedOn (rca.computedAt), computedAt}`; the deterministic
  `rca` is unchanged. Timeline `rca_proposed` with `detail.ai = true`; event `incident.updated` with change `ai_rca`.
- On ingest it runs **in the background** (the webhook never waits). `:analyze` waits for it (bounded).
- Best effort: a timeout (`MSN_MONITORING_AI_DEADLINE_MS`, default 60 000, + 5 s guard) or an error logs a warning and
  keeps the deterministic RCA and any earlier proposal.
- **Never acted on**: it does not change `rollbackSuggested`, does not file bugs and never triggers a rollback. The
  console incident page shows it in an *AI hypotheses* section marked "proposal only".
- Config: `MSN_INTELLIGENCE_AI_ADDR` (default `localhost:50051`; empty disables), `MSN_MONITORING_AI_DEADLINE_MS`.
  Off when `MSN_ENV=test` (tests inject `FakeIntelligenceAi` through the `INTELLIGENCE_AI` token).

## Feedback loop into the backlog

New incidents and escalations to **sev1–sev2** file a bug work item automatically; any incident can file one on demand (`:createBug`). The work item (`kind: incident`, T2 risk floor) is created through `LifecycleService.intake`, so it enters the normal lifecycle (spec → plan → execute → review → release). Idempotent per incident: the work-item id is claimed on the incident first (`bug_work_item_id`), then passed to intake as the pre-allocated id; a failed intake releases the claim (timeline `bug_failed`) and never fails the webhook. The description carries the summary, RCA, evidence and the console link (`MSN_MONITORING_CONSOLE_URL` + `/monitoring/<id>`).

**Rollback** is only ever requested by a human (`:rollback`, approver / lead / admin) and goes through the existing `DeploymentService.requestRollback` (recorded rollback plan, Go ReleaseWorkflow).

## Health polling

`HealthPollLoop` (`src/workers.ts`, started by `MonitoringModule`; off when `MSN_ENV=test` or `MSN_MONITORING_POLL_INTERVAL_MS=0`, default 60 s) probes every live environment whose target config has an http(s) `healthUrl` (`local-process` driver), tenant by tenant. Each probe (GET, no redirects, `MSN_MONITORING_PROBE_TIMEOUT_MS` default 5 s) records a raw `health.probe` signal; over the last 10 probes (once ≥ 3 exist) it records `http.error_rate` (threshold 0.05; all failing ⇒ classification availability) and `http.latency_p95` (threshold 2000 ms), which go through detection like any metric. The environment's `health_status` (`deploy.environments`) is written back: healthy | degraded | down with `health_detail.source = monitoring_probe`. Manual probe: `POST /v1/monitoring/environments/{id}:probe`.

## APIs

Ingest (webhooks, HTTP 202, response `{accepted, results: [{signalId, incidentId, action: opened|updated|mitigated|recorded, anomalous, severity, reasons}]}`):

| Endpoint | Payload |
|---|---|
| `POST /v1/monitoring/ingest/alertmanager` | Alertmanager webhook v4 (`{alerts: [{status, labels, annotations, startsAt, endsAt, fingerprint, generatorURL}]}`). Labels used: `alertname`, `severity`, `environment`/`env`/`msn_environment`, `project`/`msn_project`, `release`/`version`, `classification`; annotations `summary`/`description`, `value`, `threshold`. |
| `POST /v1/monitoring/ingest/sentry` | Sentry integration-platform webhooks (header `Sentry-Hook-Resource`: `issue`, `event_alert`, `error`, `metric_alert`) and the legacy webhook plugin. Issue payloads carry no environment: use an environment-pinned token or `?environment=`. |
| `POST /v1/monitoring/ingest/signals` | generic JSON: one object, an array, or `{signals: [...]}` of `{project?, environment, kind: metric\|log\|alert, name, value?, threshold?, comparison?: gt\|lt, severity?: sev1..sev4, classification?, message?, labels?, release?, resolved?, observedAt?}` |

Auth (in this order): `X-MSN-Ingest-Token: msnmon.…`, `Authorization: Bearer msnmon.…`, `?token=msnmon.…` (for senders that cannot set headers, e.g. Sentry; prefer headers — query strings end up in access logs); otherwise a platform credential: the service token (`MSN_SERVICE_TOKEN` + `x-msn-tenant`, project in the payload or `?project=`) or a lead/admin user. Query defaults: `project`, `environment`, `release`.

Incidents / dashboard (REST `/v1`, same RBAC on tRPC `monitoring.*`):

| | |
|---|---|
| `GET /v1/incidents?projectId=&environmentId=&status=&severity=&active=true&cursor=&limit=` | list (any role) |
| `GET /v1/incidents/{id}` | detail: timeline, signals, RCA, environment, suspected release + work items |
| `POST /v1/incidents/{id}:acknowledge` · `:mitigate` · `:resolve` `{resolution}` · `:createBug` · `:analyze` | member / lead / approver / admin |
| `POST /v1/incidents/{id}:rollback` `{reason}` | approver / lead / admin |
| `GET /v1/monitoring/summary?projectId=` · `GET /v1/monitoring/signals?projectId=&environmentId=&incidentId=` | dashboard |
| `GET/POST /v1/monitoring/ingest-tokens` `{projectId, environmentId?, name}` · `POST /v1/monitoring/ingest-tokens/{id}:revoke` | lead / admin (the token is returned once) |
| `POST /v1/monitoring/environments/{id}:probe` | member+ |

The tRPC sub-router lives in `src/trpc/monitoring.router.ts`; mount it in `src/trpc/router.ts` with `monitoring: monitoringRouter({ t, authed, withRoles })` (not mounted yet; the console uses the REST API).

### Sending a test alert

```bash
# 1. token for project prj_x, pinned to its production environment (lead/admin)
curl -s -X POST localhost:8080/v1/monitoring/ingest-tokens -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"projectId":"prj_x","environmentId":"env_…","name":"alertmanager"}'      # → {"token":"msnmon.…", …}
# 2. Alertmanager-style alert
curl -s -X POST localhost:8080/v1/monitoring/ingest/alertmanager -H "authorization: Bearer msnmon.…" -H 'content-type: application/json' \
  -d '{"alerts":[{"status":"firing","labels":{"alertname":"HighErrorRate","severity":"critical"},"annotations":{"summary":"5xx > 10%"},"startsAt":"2026-12-02T10:00:00Z"}]}'
# 3. generic metric
curl -s -X POST localhost:8080/v1/monitoring/ingest/signals -H "x-msn-ingest-token: msnmon.…" -H 'content-type: application/json' \
  -d '{"environment":"production","kind":"metric","name":"checkout.p95_ms","value":4200,"threshold":2000}'
```

Alertmanager receiver: `webhook_configs: [{url: https://<platform>/v1/monitoring/ingest/alertmanager, http_config: {authorization: {credentials: msnmon.…}}}]`.

## Events (hash-chained, outbox → NATS)

`incident.opened`, `incident.updated` (change: severity | reopened | mitigated | acknowledged | rca | rollback_requested), `incident.resolved`, `incident.bug_created` — payload `{incidentId, status, severity, classification, environmentId, title, …}`, emitted in the same transaction as the state change.

## Security

Tenant always from the credential (ingest token embeds and verifies it; constant-time hash compare; revocation). RLS forced on every table; signals and timeline append-only for `aeip_app`. Payload content is data, never instructions (length-capped labels / messages). The health prober only calls URLs a lead/admin configured on the environment (`^https?://`, no redirects, timeout); like the orchestrator's driver health check it can reach internal addresses — restrict egress at the network layer in production.

## Tests

`test/ai-proposals.test.ts` (AI hypotheses stored in the background / awaited, failure and timeout keep the deterministic RCA, rollback suggestion untouched), `test/monitoring.test.ts` (parsing, rules, RCA, dedupe, idempotent + concurrent bug filing, failing intake, z-score / recovery, health polling with a fake fetch + manual clock, tokens, summary) and `test/monitoring.int.test.ts` (Postgres: tokens + RBAC, Alertmanager / Sentry / generic webhooks, bug work item via intake, RLS, probe of a local HTTP server). Console: `apps/console/test/monitoring.test.ts`.

## Not done / next

- tRPC router not mounted in `src/trpc/router.ts` (file had concurrent edits); console uses REST via `lib/server/monitoring.ts` + `app/api/monitoring/incidents/[id]`.
- No signal retention / downsampling job; no log ingestion beyond error events.
- AI RCA: no diff content is sent (change sets carry files / titles only); role memory for `monitoring` is skipped
  until `monitoring` exists in the `AgentRole` proto enum.
- Thresholds are global defaults (z = 3, error rate 5 %, p95 2 s); per-environment overrides would be a follow-up.
