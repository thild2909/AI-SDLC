# MSN AI SDLC (v3, polyglot)

An AI software-delivery platform: a work item goes from intake → clarification → spec → plan → multi-agent execution in
attested sandboxes → independent verification gates → done, with humans in the loop through an Inbox and every step backed by
evidence and a hash-chained event log. Design: `ARCHITECTURE.md` (languages, service boundaries, ownership) and
`CONVENTIONS.md` (hard rules, ports, toolchains); business design in `docs/architecture/00–10`. Repo layout: see `ARCHITECTURE.md` §2.

## Architecture at a glance

```
            human (REST / console)                         ┌──────────── docker compose (deploy/local) ────────────┐
                    │                                      │ Postgres+pgvector (+KG) · Redis · NATS · Temporal · S3│
                    ▼                                      └────────────────────────────────────────────────────────┘
  platform (TS, :8080 REST/tRPC, :50071 gRPC) ── SubmitWorkItem / signals ──► orchestrator (Go, Temporal, :50101)
   work items · specs · plans · tasks · Inbox · evidence + gates G0–G6/GD ·        WorkItemLifecycle: AssessRisk → Clarify ⟲ Inbox
   policy PDP · hash-chained events + outbox→NATS                                 → DraftSpec/ReplaySpec/G1 → approvals → PlanWork
                    ▲  ▲                                                            → RunFeatureGraph ⟲ (leases, gates, completion)
     Evidence/Policy│  │Work/Inbox/Events                                                         │
                    │  │                                                                          ▼
  harness-runner (Go, :50061) ◄──── StartTask/Resume (fencing token) ──── ai (Python, :50051 gRPC, :8090 HTTP)
   contract compiler · attested Docker sandbox · Observe→Reason→Act→           Intelligence (risk/clarify/spec/plan, DSPy + rule twins)
   Verify→Attribute→Recover · hooks · journal/checkpoints · completion guard    AgentGraph (LangGraph FeatureGraph) · Decision Plane
        │ Tool calls            │ shell/egress/entropy/secrets                   Memory · Context · Knowledge (Postgres KG, code intel, RAG)
        ▼                       ▼                                                Attribution · Evaluation
  tool-gateway (TS, :50081)   guard (Rust, :50091)                               │ LLM calls
   capability router, policy,  shell analyzer, egress, credential                ▼
   connectors (GitHub, Jira…)  substitution, diff + entropy, secrets       model-gateway (Py, LiteLLM, :4000)
```

Who owns what (no overlapping state machines): **Temporal** owns the work-item lifecycle; **LangGraph** owns multi-agent
coordination inside a feature run; the **harness** owns how one agent executes one task; the **platform** decides what is
allowed (PDP) and what is proven (evidence + gates); only the **orchestrator** marks a task `completed`, and only with the gate
summary hash the platform recomputes.

## Run the whole stack locally

Prerequisites: docker compose infra running (`deploy/local/compose.yaml`), Go, Rust (`stable-x86_64-pc-windows-gnu`),
Node 22 + pnpm, the uv venv (`.venv`), Docker images `alpine/git` (sandbox) — see `CONVENTIONS.md`.

```bash
.venv/Scripts/python.exe tools/devstack.py build        # go build (harness, orchestrator), cargo build --release (guard), pnpm build
.venv/Scripts/python.exe tools/devstack.py start        # migrations + all 7 services in dependency order, waits for health
.venv/Scripts/python.exe tools/devstack.py status       # pid + health of each service
.venv/Scripts/python.exe tools/devstack.py logs ai -n 100
.venv/Scripts/python.exe tools/devstack.py restart harness-runner      # or: kill <svc> (hard kill, crash simulation)
.venv/Scripts/python.exe tools/devstack.py env platform  # the exact environment a service runs with
.venv/Scripts/python.exe tools/devstack.py stop
```

State lives in `.devstack/` (`pids/`, `logs/<svc>.log`, `bin/`, `workspaces/<tenant>/<task>` sandbox worktrees,
`model-gateway.mock.json`). Ports: ai 50051 + HTTP 8090 · harness 50061 (metrics 9465, hooks 8461) · platform 50071 + HTTP
8080 · tool-gateway 50081 + HTTP 8081 · guard 50091 · orchestrator 50101 (worker + server, metrics 9464) · model-gateway 4000.

Local profile (deliberate deviations from production, all opt-in by env):

| Concern | Local dev stack |
|---|---|
| LLMs | the **real** model gateway with LiteLLM `mock_response` deployments (no provider keys); the AI service calls it (`MSN_LLM_MODE=gateway`), DSPy/judge outputs don't parse, so every model-backed step falls back to its deterministic rule twin. Embeddings: hashing embedder. |
| Agent | harness adapter `mock` with the **contract-driven MockExecutor** (writes code in the ownership paths, runs every required check, claims completion); scenario via project id suffix `mock-deny|ask|slow`. |
| Sandbox | **Docker driver** (real containers, attested, HMAC-signed), `alpine/git` pinned by digest, `MSN_HARNESS_ALLOW_WEAKER_ISOLATION=true` (runc accepted for microvm profiles). `MSN_DEVSTACK_SANDBOX=fake` switches to the FakeDriver when Docker images are unavailable. Workspaces are host dirs initialised as git repos (`MSN_HARNESS_WORKSPACE_GIT_INIT`). |
| Auth | platform dev tokens: `dev-acme` (admin/lead/member), `dev-acme-approver` (approver), `dev-acme-viewer`, `dev-globex` (other tenant). The AI admin HTTP API accepts the same tokens. |

Try it: `curl -H 'authorization: Bearer dev-acme' -XPOST localhost:8080/v1/projects -d '{"name":"Demo","projectId":"demo-1"}' -H 'content-type: application/json'`,
then `POST /v1/work-items` (`{"projectId":"demo-1","kind":"feature","title":"…","description":"…","riskTier":"T1"}`), answer the
questions in `GET /v1/inbox` with `POST /v1/inbox/{id}:decide` (`dev-acme-approver` approves the spec), and watch
`GET /v1/work-items/{id}` move to `done`.

## End-to-end tests (`tests/e2e`, pytest marker `e2e`)

```bash
.venv/Scripts/python.exe tools/devstack.py start
.venv/Scripts/python.exe -m pytest tests/e2e -m e2e -v        # or MSN_E2E_START=1 to let the fixture start the stack
```

| # | Scenario | What is proven over real gRPC/REST |
|---|---|---|
| a | T1 happy path | project + work item via REST → Temporal workflow → clarification answered via Inbox REST → spec approved by a different human → plan auto-approved (T1) → LangGraph graph → harness runs each task in an attested Docker sandbox (MockExecutor, real tools, guard, PDP, checks, entropy) → task gates G1–G3 → **only the orchestrator** completes tasks (one `task.state_changed → completed`, actor orchestrator) → work item `done`; every task's evidence bundle `verified`; event hash chain valid; memory candidates captured (AI admin API); `work_item→task→agent_run→evidence` nodes in the KG (Postgres `kg`) |
| b | policy-denied tool | a download-and-execute shell call is denied by the guard/PDP, fed back to the agent, emitted as `tool.denied`, and never executed (marker file absent); the task still completes |
| c1 | approval pause (harness) | a destructive command → guard/PDP `ask` → Inbox approval → session paused → human approves via Inbox → re-evaluation with `__msn_approval` → `allow` decision (`approval:inbox`) → resumes under a new fencing token → done |
| c2 | T2 plan approval | the workflow waits in `awaiting_plan_approval` until a human approves the `plan:` approval via the Inbox, then proceeds |
| d | crash / restart | the harness-runner is hard-killed mid-task, restarted, the session is adopted (`runner_lost`), re-leased with a larger token, resumed from the checkpoint with journaled results replayed — the side effect happened **exactly once** — and the task completes verified |
| e | tenant isolation | another tenant gets 403/404 on the work item, project and inbox item, cannot decide it, cannot Describe the workflow; AI memory admin is token-scoped (401 without a token) |

## Test matrix (per language)

```bash
.venv/Scripts/python.exe tools/test_matrix.py            # every suite → docs/test-report.md + docs/test-report.json
.venv/Scripts/python.exe tools/test_matrix.py --e2e --only E2E --append   # add the live E2E run to the report
```

| Language | Suites | Commands |
|---|---|---|
| Go | orchestrator, harness-runner (unit + `-tags integration`: real Temporal / Postgres / Docker) | `cd services/<plane>/<svc> && go test ./... && go test -tags integration ./...` |
| Rust | guard (unit, ported, adversarial, proptest, gRPC integration) | `cd services/execution-plane/guard && cargo test` |
| TypeScript | platform, tool-gateway (vitest, `*.int.test.ts` against compose) | `pnpm --filter @msn/platform test`, `pnpm --filter @msn/tool-gateway test` |
| Python | ai, model-gateway (offline + `-m integration`), E2E | `.venv/Scripts/python.exe -m pytest services/intelligence/ai/tests [-m integration]`, `… services/intelligence/model-gateway`, `… tests/e2e -m e2e` |

## Status

Last full run: `docs/test-report.md` (2026-12-01) — **1294 passed, 0 failed, 2 skipped across 13 suites, all green**.

| Service | Lang | Runs in devstack | Unit / integration tests | E2E role |
|---|---|---|---|---|
| platform | TS | ✅ :8080 / :50071 | 94 pass | REST for humans, PDP, evidence + gates, Inbox, events |
| tool-gateway | TS | ✅ :50081 / :8081 | 125 pass | catalog for the harness (no external connectors configured locally) |
| orchestrator | Go | ✅ :50101 (worker + server) | 40 unit + 43 Temporal integration pass | lifecycle, leases, gates → completion |
| harness-runner | Go | ✅ :50061 (Docker sandbox, mock agent) | 106 unit + 112 integration pass | executes every task, crash/resume |
| guard | Rust | ✅ :50091 | 100 pass, 1 ignored (perf) | shell/egress analysis, entropy audit |
| ai | Python | ✅ :50051 / :8090 | 431 offline + 95 integration pass, 1 skipped | intelligence, LangGraph, memory, context, KG, attribution |
| model-gateway | Python | ✅ :4000 (mock deployments) | 69 + 1 integration pass | LLM egress for the AI service |
| E2E | Python | — | **6 / 6 pass** (a, b, c1, c2, d, e) | full SDLC over real gRPC/REST |

## Known gaps

- **SCM:** task workspaces come from a per-work-item integration repo (`MSN_HARNESS_SCM`, on in devstack): dependants
  and the verifier start from their upstreams' published heads (fan-in merged before the agent runs). Cloning the real
  `repo_ref` needs `MSN_HARNESS_SCM_CHECKOUT=true` plus host git credentials; the Tool Gateway still has no GitHub/Jira
  credentials locally (no `pr.open` in the local flow). Gap register: `docs/architecture/11-repo-strengths-verification.md` §10.
- **Model-backed steps run on rule twins** locally (mock LLM deployments); real providers need keys in the model gateway.
- **T2+ cannot reach `done` with the current check set:** task gates G4 (`sast`, `sca`, `secret_scan`) and GD (`docs_links`,
  `api_docs_sync`) have no producing checks in the harness/AI contracts yet — E2E covers T2 only up to the plan approval.
- **Production proof:** work-item G6 needs telemetry/canary/smoke evidence for T3+; there is no deploy step that produces it.
- Memory requirement profiles `planner.default@1`, `docs.default@1` and `release.default@1` are missing (harness logs a
  warning and continues without memory; `verifier.default@1` now exists in `data/memory-profiles/`);
  `AttributionRequest.check_results` entries carry `result` (harness) while the AI parser reads `status`.
- Proto gaps noted by the services remain (risk tier not in `WorkPlan`/`RunGraphRequest` — carried as consensus note
  `risk_tier=Tn`, consistent end to end; no `Cancel` RPC on AgentGraphService; harness/tool-gateway Playwright contract is HTTP).
- devstack on Windows stops services by tree-kill (no graceful SIGTERM drain is exercised locally).
