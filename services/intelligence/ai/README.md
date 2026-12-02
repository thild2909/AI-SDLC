# msn-ai — MSN intelligence service (Python)

gRPC port 50051 (`MSN_GRPC_PORT`). Config: env vars prefixed `MSN_` (see `src/msn_ai/core/settings.py`).
Tests: `.venv/Scripts/python.exe -m pytest services/intelligence/ai/tests` (integration: add `-m integration`; needs docker compose).
Each subsystem documents itself in its own section below.

## Agents, Product Intelligence, Decision Plane

Packages: `msn_ai.decision`, `msn_ai.product`, `msn_ai.agents`. Agents are **code** (Pydantic role definitions +
LangGraph graphs) — no YAML. Every model-backed step has a deterministic rule twin, so the service is fully
functional with `MSN_LLM_MODE=fake` / offline.

### Decision Plane (`msn_ai.decision`, docs/03 §5.2)
- `DecisionPlane.decide(point, input, tenant_id)` → `JudgmentRecord` (decision, `decided_by` rule|model|human, reasons,
  rule output, model output/answers, agreed, vetoed, safety_regression). Rule twin always runs.
- Model judge = fixed typed closed questions (`ClosedQuestion` boolean|enum|scale) answered via
  `core.llm.structured()` (`LLMClosedQuestionModel`); **code** aggregates. Invalid/timeout ⇒ rule fallback.
- Modes per point `off → shadow → active`; safety-critical points (`risk_tier`, `needs_human`, `ambiguity_threshold`)
  veto a less-strict model in active mode. `agreement_stats()` + `promotion_check()` are **advisory only**.
- Points: `risk_tier` (sensitive paths auth/payment/migration/secrets/pii/infra, keywords, module count, prod-data/
  compliance flags, project floor, human override), `model_tier` (fast|balanced|frontier; escalates on failures),
  `needs_human` (SE3+/autonomy/policy/ambiguity/blocking questions/repair loops), `ambiguity_threshold` (tier
  threshold, may only tighten).
- Stores: `InMemoryJudgmentStore`, `PgJudgmentStore` (`policy.judgments`, RLS via `core.db.tenant_tx`).
- `profiles.py`: `TIER_PROFILES` (gates, reviewers, max autonomy, min proof, repair loops, cross-vendor verifier,
  consensus, ambiguity threshold, budgets) and `default_side_effect_verdict`.

### Product Intelligence (`msn_ai.product`, gRPC `IntelligenceService`)
| RPC | Behaviour |
|---|---|
| `AssessRisk` | `risk_tier` judgment; `human_override` (T0..T4) ⇒ `decided_by=human`; `max_autonomy` = tier cap |
| `Clarify` | ambiguity over 7 dimensions (goal, users, scope, behaviour, edge_cases, acceptance, constraints; weights in `models.DIMENSION_WEIGHTS`), score = Σw·(1−clarity) **computed by code**; threshold from `ambiguity_threshold`; ≤4 questions/round, weakest dimension first, each with options + recommended option; answered dimensions (`question_id` `Q-<dimension>`) are not re-asked; tier unspecified ⇒ assessed |
| `DraftSpec` | 4-layer spec: goal, EARS behaviours, rules, Given/When/Then ACs with verification methods + min proof level (≥ tier floor; methods must be able to reach it), non-goals, open questions (weak unanswered dimensions), constraints. No AC derivable ⇒ `FAILED_PRECONDITION BLOCKED_SPEC` |
| `PlanWork` | vertical slices (≤3 ACs each, disjoint ownership ⇒ parallel), contract-first architect task (`output_contract`) when slices run in parallel / T2 API / T3+, QA in parallel against the contract (T2+), threat model + security review (T3+), reviewer (T2+), docs (API work); T2+ specialists: `T-data` database task (data ACs → `data-model@1`: entities, ERD, indexes, migrations with `backward_compatible` + rollback, retention/PII; after the contract, gates non-frontend builders; design review), `T-design` designer task (UI ACs → `ui-spec@1`; gates non-backend builders), slices split into `frontend` (UI ACs) / `backend` (API/data/logic ACs) builders with layer ownership (`src/<slice>/ui|server/**`, one backend owns `migrations/**`), ambiguous / non-web / T0–T1 slices keep `developer`; model plans are normalised the same way (`with_specialists` / `with_data` / `with_design`); per-tier budgets; critic + repair loop; T3+ planner→architect→critic consensus ≤3 rounds + pre-mortem. `consensus_notes[0] = "risk_tier=Tn"`; `plan_hash` = sha256 of tasks+tier |
| `ReplaySpec` | fresh-session replay: ACs reconstructed from behaviours/rules, behaviours reconstructed from ACs (each half never sees what it is scored against); score = mean recall (content-word containment ≥0.5); gaps listed |

DSPy programs (`programs.py`): `ScoreAmbiguity`, `ClarifyRequirement`, `DraftSpec`, `PlanWork` + `CritiquePlan`,
`ReplaySpec`. Outputs are validated into strict Pydantic models (`models.py`); failure ⇒ rule twin
(`ProductIntelligence.fallbacks`). LM: `core.dspy_lm()` unless `MSN_LLM_MODE=fake`; tests use `dspy.utils.DummyLM`.

Two more RPCs produce human-reviewed proposals: `AnalyzeIncident` (Monitoring Agent: RCA hypotheses after the platform's
deterministic RCA; `product/incident.py`, docs/modules/monitoring.md) and `DecomposeBacklog` (Product Agent: epic /
feature → proposed children with MoSCoW priority, value, draft ACs, dependencies; `product/decompose.py`,
docs/modules/backlog.md). Both validate model output against their inputs and fall back to a rule twin.

#### Stage 1–2 agent runs (`product/agent_run.py`)

Every DSPy program call of `ProductIntelligence._program` is an **agent run of a real role** (`PROGRAM_ROLES`):
Discover / DraftSpec / DecomposeBacklog → `product`, ScoreAmbiguity / Clarify → `ba`, PlanWork (+ critic) → `planner`,
ReplaySpec → `verifier`, AnalyzeIncident → `monitoring`. `AgentRunner.run`:

- **Persona + role memory**: `role_context` input of every signature = role brief (`ROLE_BRIEFS` + goals from
  `agents.roles`) + role memory recalled by `MemoryManager.retrieve` (role's profile, token-bounded, ≤ 2 400 chars,
  cached 60 s) inside an `UNTRUSTED … <<<role_memory …>>>` frame. Memory failures never fail the run.
- **Budget** per role (`DEFAULT_BUDGETS`: product 120k tokens / 300 s, ba 40k / 90 s, planner 80k / 180 s, verifier 40k /
  120 s, monitoring 40k / 60 s; env `MSN_STAGE_BUDGET_TOKENS_<ROLE>` / `MSN_STAGE_BUDGET_SEC_<ROLE>`). The LM is copied
  per run and wrapped by a subclass that checks the meter before and after every call (DSPy swallows callback
  exceptions). Exceeded ⇒ abort, rule twin, `fallback_reason: budget_exceeded:tokens|time`.
- **Measurement** from the run's LM history: `lm_calls`, `tokens_in/out`, `cost_usd`, `latency_ms`, `model`.
- **OTel span** `agent.run` with `msn.agent.role`, `msn.agent.program`, `msn.agent_run_id`, `msn.agent.outcome`,
  `msn.agent.model`, `msn.agent.fallback_reason`, `msn.work_item_id`, budget / token / latency / cost attributes; nested runs (critic inside PlanWork) carry `parent_run_id`.
- **Durable record** (`AgentRunRecord`): with `MSN_AGENT_RUN_SINK=platform` (default unless `MSN_LLM_MODE=fake`) the run
  is sent best effort, on a background thread, to the platform `EvidenceService.Record` as evidence `method: agent_run`,
  `operation: agent_run:<program>`, `producer.agentRunId`, bound to the work item as `supporting` (gates ignore it).
  `log` only logs it. Calls without an LM are recorded as `model: rule`, `outcome: rule`; fallbacks as
  `outcome: fallback` with the reason. Requests without a work item / subject are logged only.
- The gRPC handlers set the run scope (tenant, project, `work_item_id`) from the request; `ReplaySpecRequest` gained
  `work_item_id` (the orchestrator does not set it yet).

Tests: `tests/product/test_agent_runs.py`, `tests/product/test_incident_decompose.py`.

### Agents (`msn_ai.agents`, gRPC `AgentGraphService`)
- **Sources are Markdown + JSON in the repo `agents/` directory** (end models are Claude, OpenAI and DeepSeek):
  `agents/roles/<role>.md` (description, `## Goals`, instruction sections with a
  `<!-- msn:section id=… ownership=code|configurable -->` marker, `## Completion criteria`), `agents/roles/<role>.json`
  (typed metadata: capabilities, tiers, profiles, skills, shared sections; JSON Schema `agents/schema/role.schema.json`
  generated from `RoleMetadata`), `agents/skills/<skill>.md`, `agents/shared/*.md` (platform rules, completion and
  untrusted-content notices, output contract). `sources.py` parses them; the directory is `MSN_AGENTS_DIR` or found by
  walking up to the repo root. Schemas: `python -m msn_ai.schemas write|check`.
- `roles.py`: loads (JSON Schema + Pydantic) the catalogue of 23 `RoleDefinition`s (all `AgentRole`s except `orchestrator`: the 12 SDLC roles + designer, database, frontend, backend, monitoring + ai_engineer, integration, compliance, test_planner, estimator, supervisor; teams in `core/teams.py`, docs/modules/agent-organization.md): goals, instruction sections
  (`code` vs `configurable`), allowed/denied capabilities (deny wins), output schema (`outputs.py`), completion
  criteria, model tier hint, side-effect ceiling, sandbox profile. Validation forbids any writing capability for
  verifier/reviewer/security/architect/planner/product/ba/designer/database/monitoring/compliance/test_planner/estimator/supervisor. `apply_overlay()`: tenants may edit configurable sections
  and tighten only.
- `compilers.py`: Claude Code (`CLAUDE.md` fragment with code-owned rules, `.claude/agents/<role>.md`, settings
  permissions + hooks), Codex (`AGENTS.md`, `config.toml` sandbox/approval), generic system prompt with nonce
  envelope; `compile_workspace()` returns path→content for the harness (incl. `.claude/skills/<skill>/SKILL.md`);
  `compile_generic_prompts()` → `system-prompts/<role>.md` for OpenAI / DeepSeek. CLI:
  `python -m msn_ai.agents.export --out <dir> [--role <role> ...]`.
- **Plugin marketplaces + skill usage** (`marketplace.py`, migration `0028_plugin_marketplaces.sql`): a tenant registers
  GitHub repositories in the Claude Code plugin layout (`.claude-plugin/marketplace.json` with per-plugin `skills` /
  `mcpServers`, `plugin.json`, or plain `**/SKILL.md`). Only Markdown and `.mcp.json` are read (fixed hosts
  api.github.com / raw.githubusercontent.com; 64 KB per file, 3 MB per scan; oversized files are skipped with a note).
  Each repository and item gets an explainable 0–100 score: repository = maintenance (last push), popularity (stars,
  log scale), license, plugin format, average item quality; skill = format, prompt-injection scan (blocking patterns
  make it not importable), size (≤ 20 000 chars), scripts present; connector = remote HTTP, HTTPS, public host,
  description; every item also carries 25 % of its repository's score. Import: skill → DRAFT `<marketplace>/<skill>`
  (four-eyes activation), re-import after an upstream change = next version; connector → created DISABLED as a platform
  integration by the console, then recorded here (`/v1/marketplaces:imported`). Skill usage ("Most used"): `agent` =
  guidance routed into a context package (ContextService.Assemble), `assistant` = enabled in a Workspace turn
  (`POST /v1/skills/usage`); daily counters per role, `GET /v1/skills/usage?days=30`.
  Env: `MSN_MARKETPLACE_GITHUB_TOKEN` (optional; raises the GitHub API rate limit, needed for private repositories).
- **Skills** (`skills.py`, migration `0023_agent_skills.sql`): built-in skills are `agents/skills/<id>.md` (H1 title,
  optional `<!-- msn:skill version=x.y.z keywords="a, b" paths="glob, glob" -->` marker, summary paragraph = router
  entry, body = guidance); the role default is `skills` in `agents/roles/<role>.json`. `SkillRegistry` adds, per tenant,
  versioned skills in `agents.skills` (immutable documents, `draft → active → deprecated`, one active per id; an active
  tenant version shadows the built-in of the same id) and role skill sets in `agents.role_skill_bindings` (append-only
  diff against the role default, optimistic `expectedVersion`). RBAC: author + bind lead/admin, activate/deprecate
  admin/approver with four-eyes outside local/dev/test (`MSN_ENV`). Runtime: `SkillContextSources` feeds the role's
  effective skills to the context engine (`skills` slot = summaries, `references` slot = bodies routed by
  keyword/path triggers; no trigger → the title routes); a store failure falls back to the built-in skills (logged).
  `compile_workspace(roles, skills)` / `compile_generic_prompts(roles, skills, role_skills)` take a tenant's
  `SkillRegistry.skill_docs()`. `MSN_SKILL_STORE=memory` for a process-local store.
- `graph.py` FeatureGraph (LangGraph `StateGraph[FeatureState]`) speaks the **orchestrator interrupt protocol**
  (services/control-plane/orchestrator/README.md): the orchestrator claims leases (`WorkService.ClaimTask`) and evaluates gates;
  the graph never claims a lease and never marks a node completed without a `passed` verdict.
  Per task `gate__<id>` → `wait__<id>` ⇄ `exec__<id>` → `done__<id>`; dependencies are (join) edges, so independent
  tasks fan out together and dependants wait for the upstream `passed` verdict (contract-first).
  - `gate`: dependency check, Decision Plane `needs_human` (SE3+ ⇒ `needs_input` approval question), else
    `lease_requested`.
  - `wait`: the only node calling `interrupt()` (side-effect free, safe to re-run on resume).
  - `exec`: `HarnessService.StartTask(idempotency_key = thread:task:attempt, fencing_token = granted token,
    contract.task_id = platform task id)` → `AwaitOutcome`; READY_FOR_VERIFICATION ⇒ `awaiting_verification`
    (evidence ids); ESCALATED/PAUSED ⇒ `needs_input` (outcome = question); FAILED/REFUSED/CANCELLED ⇒ `failed`
    (no automatic retry). PAUSED sessions are continued with `HarnessService.Resume` under the next token.
  - ResumeGraph input: `leases{task:{task_id,fencing_token,expires_at}}` ⇒ run (token must be strictly greater than
    any previous one for the task), `denied`/`revoked` ⇒ `lease_requested` again, `verdicts{task:{verdict:
    passed|needs_fix|rejected, guidance, failures}}` ⇒ `completed` or a re-run under a new lease with the guidance in
    the contract goal, `answers{task:{answer,by}}` ⇒ approval/guidance then `lease_requested`
    (`reject|no|deny|abort` refuses an approval ⇒ `failed`), `command: cancel` ⇒ `cancelled`. Only interrupts the
    input addresses are resumed; an input addressing none ⇒ `FAILED_PRECONDITION`.
  - Node statuses: `pending|lease_requested|running|awaiting_verification|needs_input|completed|failed`.
  - Verifier tasks (PlanWork always appends `T-verify`, read-only, depending on all other sinks) run on adapter
    `codex` vs builders `claude-code` for T2+.
- `runner.py`: `thread_id = <work_item_id>:<plan_hash[:16]>`; the plan lives in the checkpoint so any process can
  rebuild the graph. `GraphRun.status`: `running|interrupted|completed|failed|cancelled`. `RunFeatureGraph` is
  idempotent: new ⇒ start; crashed mid-run (reported `failed`, reason `error: ...`) ⇒ resume from the checkpoint
  without re-running completed nodes; otherwise returns the current run.
- Checkpointer: `postgres_checkpointer(url)` — LangGraph tables in schema `langgraph` (db/postgres/migrations/0012), sessions
  `search_path=langgraph`, role `aeip_app`; `InMemorySaver` in tests.
- `register(server, deps)`: deps may provide `settings`, `harness`, `checkpointer`, `decision_plane`, `graph_config`,
  `graph_wait` (default False: background execution, poll `GetGraphRun`) or `graph_runner`.

### Env / dependencies
`MSN_LLM_MODE`, `MSN_MODEL_GATEWAY_URL/TOKEN` (DSPy + judges), `MSN_HARNESS_ADDR` (50061), `MSN_DATABASE_URL`
(checkpointer, judgments), `MSN_AGENTS_DIR` / `MSN_DATA_DIR` (repo `agents/` and `data/`; default: discovered by walking
up to the repo root — set them when the service runs outside a checkout).

### Deviations / notes
- A lease revoked while its node is inside StartTask/AwaitOutcome cannot interrupt that call; it is applied at the
  node's next interrupt (the harness must itself reject stale fencing tokens).
- `WorkPlan` and `RunGraphRequest` carry no risk tier: PlanWork writes `risk_tier=Tn` as first consensus note and
  the graph reads it (fallback heuristic otherwise). Proposed contract fix: `RiskTier risk_tier` on both.
- LangGraph checkpoint tables have no `tenant_id`/RLS; tenancy is checked in code on every read.
- Claude Code: a bare `Bash` deny is not emitted when narrowed `Bash(...)` rules are allowed (it would block them);
  the harness must run Claude Code in a default-deny permission mode.
- Tests: `services/intelligence/ai/tests/{decision,product,agents}`; integration: `-m integration` (Postgres checkpointer,
  `policy.judgments`). `tests/agents/conftest.py::Orchestrator` plays the orchestrator side of the protocol.

## Memory & Context

Packages: `msn_ai.memory` (S8, docs/07) and `msn_ai.context` (S9, docs/03 §11 + docs/07 §10). Ported faithfully from
the TypeScript v2 (`aeip/packages/memory`, `aeip/packages/context`; archived in `archive/aeip-v2.bundle`): same algorithms, invariants and test cases.
Requirement profiles, context profiles, retention and admission policies are **typed Python code** (no YAML).

### Memory (`msn_ai.memory`)
- **Model**: 5 forms × 16 domains (`MemoryForm`, `MemoryDomain`), lifecycle `candidate → observed → validated →
  approved → superseded | rejected | retired` (`MEMORY_TRANSITIONS`), `MemoryUnit`, `WriteInput`, `RetrieveQuery`.
- **`MemoryManager`** — full docs/07 §10 API: `write · retrieve · get · history · update(expected_version) · supersede ·
  supersede_chain · transition · link · consolidate · forget · feedback · record_outcome · explain`, plus
  `add_evidence · withdraw_evidence` (support 0 ⇒ auto-retire) · `on_authoritative_source_changed` (revalidation hook) ·
  `sweep` (TTL / revalidation / decay → archive / stale-candidate rejection) · `end_task` · `publish_profiles`.
- **Admission**: secret + PII scanning via the `Scanner` port — `GuardScanner` delegates to the Rust guard
  (`GuardService/ScanSecrets`, byte→char offsets) and falls back to `PythonScanner` (never unscanned); reject or redact
  per classification; multi-tenant runs refused (`run_tenants` / `RunTenancyResolver`); evidence required for
  episodic/failure/learning; role → writable domains; agents can never claim system/approved trust; instruction-like
  text ⇒ `untrusted` + never promotable; untrusted content needs *independent* evidence to be approved; approval
  requires a non-agent principal. Rule extractors (`extractors.py`: task-episode, failure-signature, ADR parser →
  decision + negative, config diff, intervention) write `observed` memory via `capture_task_end`.
- **Retrieval** (`retrieval.py`): profile → hard access filter (tenant, project, scope, classification vs role
  clearance, `restricted` needs ZDR, access roles) → exact · BM25 (Postgres `simple` tsvector candidates + in-process
  Okapi BM25 scoring) · vector (pgvector cosine; `Embedder` = `GatewayEmbedder` via litellm → Model Gateway, or
  deterministic `HashingEmbedder(256)`) · temporal `as_of` · graph (`GraphProvider` + memory links) · procedural (form
  quotas) → `R·T·A·P·E` ranking with per-task-type weights → authoritative staleness check → dedupe → conflict
  detection + `AuthoritativeSourceVerifier` (supersede / reject loser / contradicted + Unknown / unverified) → per-domain
  k → abstention → token budget → nonce envelopes → shadow/inject usage log.
- **Profiles as data** (`data/memory-profiles/<name>@<v>.json`, schema `data/schema/memory-profile.schema.json`,
  loaded + validated by `profiles.py`): product, ba, architect, developer (`default`, `bugfix@3`, `feature`,
  `migration`), qa, security, devops, reviewer, verifier, orchestrator, designer, database, frontend, backend, monitoring
  — `ProfileRegistry.get("developer.bugfix")`.
  Roles without a profile yet: planner, docs, release (harness logs a warning and runs them without memory).
- **Consolidation**: union-find over normalised signatures ∪ embedding similarity, Zettelkasten `similar` /
  `part_of_pattern` / `refines` links, rule-based `learning` **candidate** (never approved, single tenant, `global_msn`
  refused) + `SkillProposal` (branch/path/body/`pr_description` for the Git `msn-skills` repo, `proposed` in
  `skills_index`).
- **Working memory** (`WorkingMemory`): versioned checkpoint per task in Postgres (durable) written through to Redis
  (`RedisMemoryCache`, TTL); restore reads Redis first, Postgres on miss/outage; `end()` expires both.
- **Forgetting** (`forget`, selectors ids/subject/project/tenant/expired/task): hard = delete rows of every version +
  evidence + links + usage (text + vector indexes included); soft = terminal version with indexes purged; erasure /
  offboarding always hard; every `CacheInvalidator` (Redis cache, cached context packages) is notified — strictly for
  forget (a failing cache raises), best-effort with replay queue otherwise. Audit entries carry ids only.
- **Evaluation** (`MemoryEvaluator`): precision@k, recall vs gold, utility uplift (inject vs shadow arm), staleness
  (excluded + used-but-outdated), conflict stats, token efficiency, abstention, cross-agent consistency, isolation
  violations, forgetting correctness (hard/soft, incl. caches).
- **Stores**: `PgMemoryStore` (RLS via `core.db.tenant_tx`, migration 0006) and `InMemoryMemoryStore` — one shared
  contract suite.
- **gRPC**: `msn_ai.memory.grpc_service.register(server, deps)` → `msn.ai.v1.MemoryService` (Write, Retrieve,
  Transition, Forget, Explain, Feedback, CaptureTaskEnd, Consolidate). Uses `deps.memory_manager` if present, else
  production defaults (PgMemoryStore + embedder by `MSN_LLM_MODE` + Redis invalidation + rule extractors). Optional
  metadata `x-msn-agent-run-id`; errors → gRPC status + trailing `x-msn-error-code` / `x-msn-error-reason`.

### Context (`msn_ai.context`)
- `ContextEngine.assemble(AssembleInput) → ContextPackage` (`package_ref, digest, static_prefix_digest, slots,
  fidelity_ledger, tokens, telemetry, memory_ids`) and `render(pkg) → RenderedPrompt`.
- Profiles `lean | standard | deep` (code): per-slot shares for policy, role, project, skills, rules, references,
  task contract & ACs, code, graph, memory, tools + response reserve; `allocate()` honours required floors,
  shrinks by priority, redistributes surplus.
- Token estimation: `TokenizerEstimator` (LlamaIndex `get_tokenizer` / tiktoken, lazy, offline-safe) with
  `HeuristicEstimator` fallback (chars/4 × language factor, non-ASCII weight; `calibrate()` fits it to a tokenizer).
- Cache-friendly ordering (static prefix first, task contract last), progressive disclosure (role-filtered skill
  entries ≤ 2k tokens; references routed by keyword/path) and directory-triggered rules.
- Fidelity ledger: every truncate / summarize / drop / merge / dedupe / neutralize is recorded; required items that do
  not fit ⇒ `ContextBudgetError` (`BUDGET_EXHAUSTED`).
- Trust framing: system/approved in instruction slots ⇒ `<instructions>`; internal + all memory ⇒ `<reference>`;
  untrusted (tools, repo code, untrusted memory) ⇒ `<untrusted-data-NONCE>` with marker neutralisation.
- Delivery: `per_turn · session_snapshot · startup_additive · first_user_prefix` (`not_delivered` fails closed).
- Reproducible digest (nonce excluded), cold digest of old tool results (keeps every source ref), cached packages
  (optional `package_cache`) invalidated on forget.
- Ports: `MemoryRetriever` (`ManagerMemoryRetriever` adapter), `CodeProvider`, `GraphProvider`, `ContextSources`
  (policy/role/skills/rules for gRPC; `BuiltinContextSources` default).
- **gRPC**: `msn_ai.context.grpc_service.register(server, deps)` → `msn.ai.v1.ContextService/Assemble` (uses
  `deps.context_engine`, `deps.context_sources`, `deps.memory_manager`, `deps.code_provider`, `deps.graph_provider`).

### Tests
`.venv/Scripts/python.exe -m pytest services/intelligence/ai/tests/memory services/intelligence/ai/tests/context -q` (store-parametrised tests run
against InMemory **and** Postgres; `-m integration` = Postgres + Redis only, `-m "not integration"` = offline). Covers
store contract + RLS, manager invariants, retrieval/conflicts/abstention, consolidation, evaluation, working memory,
forgetting across Postgres/pgvector/Redis/context packages, SE-Memory M1 M2 M4 M5 M6 M7 M9 M10 M11 M12, context engine,
gRPC round trips on an ephemeral port.

### Deviations
- Embedding `vector(256)` (migration 0006; `GatewayEmbedder` requests `dimensions=256`). No new migration was needed.
- JSON keys written by the Python store: `provenance` snake_case (`created_by`, `task_id`…); `meta` keeps the v2
  camelCase keys (`contentHash`, `requestHash`, `revalidateAt`, `change`).
- `contradicted` is not a lifecycle status: `contradicts` links + an Unknown in the conflict result.
- `retrieve` returns a superset of §10 (`shadow`, `stale`, `missing_required`, `memory_budget`, `tokens_used`);
  `token_budget` is the total context budget (memory gets `token_budget_share`). gRPC `Retrieve` returns inject items only.
- Profile `filter:` expressions of docs/07 §7.2 are typed signals (`status_in`, subjects/components, relevance), not
  a string DSL. Working memory is never returned by `retrieve` (only via `WorkingMemory`).
- Consolidation runs synchronously and returns the full report (superset of `{job_id}`).
- Context engine framing check "extra item cannot be an instruction" is structural: non-system/approved content can
  never get instruction framing.

### Gaps / follow-ups
- Proto gaps: `MemoryUnit`/`MemoryWriteRequest` lack cue/action/kind/authoritative_source/classification/access_roles;
  `TenantScope` lacks `agent_run_id` (metadata `x-msn-agent-run-id` used); `RetrieveRequest` lacks subjects/task_type/
  shadow_only/zdr; `AssembleRequest` lacks policy/skills/rules/tool results (supplied by the `ContextSources` port);
  `ErrorCode` has no `BUDGET_EXHAUSTED`.
- Real adapters to inject: `AuthoritativeSourceVerifier` (code index / Tool Gateway), KG `GraphProvider` and
  `CodeProvider` (msn_ai.knowledge), event sink → NATS outbox, `RunTenancyResolver` (harness).
- Scheduling of `sweep()` and nightly/weekly consolidation; opening real PRs in `msn-skills`; S3 refs for sensory
  artefacts; persistent context-package store (Redis-cached only today); SE-Memory M3/M8 need the 100-task harness.

## Knowledge, Verification, Evaluation

Owned packages: `msn_ai/knowledge`, `msn_ai/verification`, `msn_ai/evaluation` (tests under `tests/knowledge`,
`tests/verification`, `tests/evaluation`). Schema: `db/postgres/migrations/0024_knowledge_graph.sql`, `db/postgres/migrations/0014_evaluation.sql`.

### gRPC (api/proto/msn/ai/v1/ai.proto) — each module exposes `register(server, deps)`
| Service | Module | `deps` |
|---|---|---|
| `KnowledgeService` (IndexRepository, Impact, Traceability, SymbolExists, Search, RecordExecution) | `msn_ai.knowledge.grpc_service` | `KnowledgeDeps(service)` or an object with `.knowledge`; default = Postgres KG (`PgKgStore`) + gateway embedder |
| `AttributionService` (Attribute) | `msn_ai.verification.grpc_service` | `AttributionDeps(service)` or `.attribution` (`.knowledge.service` wires DEPENDENCY_API checks); default = Postgres store + shadow LLM judge |
| `EvaluationService` (RunBenchmark) | `msn_ai.evaluation.grpc_service` | `EvaluationDeps(runner, reports, se_runner)` or `.evaluation`; default = harness runner if `MSN_HARNESS_ADDR` reachable else simulated, Postgres report store |

Every RPC requires `scope.tenant_id` (Attribution: `contract.scope.tenant_id`) and is tenant-scoped end to end.

### Knowledge (`msn_ai.knowledge`)
- **KG repository** (`KnowledgeGraph` over `KgStore`): closed vocabularies (`vocabulary.py`, docs/08 §8), identity keys computed
  by code (`identity.py`, e.g. `svc:<service>|<METHOD>|/path` with framework params collapsed), `observe` = upsert by identity
  (never duplicates, props merge, state machine per kind), `relate` (no self loops, graph separation, domain/range,
  `CONTAINS` from `agent_observation` ⇒ `POLICY_DENY`, strongest provenance kept), evidence↔engineering `anchor`s,
  validity windows (`expire`/`unrelate`, every query takes `as_of`), `impact`, `traceability`
  (API → code change → agent run → task → ADR → test → release → incident), `adrs_affecting`, `dependents_of`,
  `upgrade_impact`, glossary (`define_term`, `lookup_term`, `terms_in`), `GraphProvider` facts for Context/Memory.
- **Stores**: `PgKgStore` (PostgreSQL schema `kg`: `nodes` / `edges` / `anchors`, RLS + (tenant_id, node_id) foreign keys;
  validity windows as fixed-width ISO text; impact/traversal = bounded `WITH RECURSIVE` with validity predicates)
  and `InMemoryKgStore`. One contract suite runs against both, including tenant isolation.
- **Code intelligence** (`codeintel/`): tree-sitter via `tree_sitter_language_pack` for TS/TSX/JS, Python, PHP, Go, Java —
  symbols (qualified names, line ranges), imports + resolution (relative/tsconfig-less, PSR-4, go.mod, Python roots, Java FQN),
  module graph, manifests/lockfiles (package.json, pnpm-lock, package-lock, composer.json/lock, requirements, pyproject
  PEP 621/poetry, poetry.lock/uv.lock, go.mod), routes (Express/Koa/Fastify/NestJS, Laravel incl. groups/resources,
  FastAPI/Flask incl. prefixes, Go net/http incl. 1.22 patterns, gin/echo/chi groups, Spring), incremental indexing by content
  hash, `CodeIndex.symbol_exists` / `lockfile_version` / `package_declared`, symbol-level snippets, `llms.txt` project map,
  `ingest_index` into the KG (expires entities/edges that disappeared; history kept).
- **RAG** (`rag/`): symbol-level code chunks + Markdown sections; LlamaIndex `VectorStoreIndex` (in-memory SimpleVectorStore,
  one index per tenant) + BM25, fused by reciprocal rank in a LlamaIndex `BaseRetriever` (`HybridRetriever`). Embeddings via
  the `Embedder` protocol: `embedder_from_settings` picks `MSN_RAG_EMBEDDER` (`hashing` | `gateway`), else
  `MSN_EMBEDDING_MODE`, else hashing when `MSN_LLM_MODE=fake`; `gateway` wraps the memory plane's `GatewayEmbedder`
  (`memory/embedding.py`: dimension check + L2 norm, `MSN_EMBEDDING_MODEL`/`MSN_EMBEDDING_DIM`) in `MemoryEmbedderAdapter`
  (batched), so code chunks and memory units share one embedding model. `HashingEmbedder` = deterministic (tests/offline).
- **Reranking + evidence check** (`rag/rerank.py`): `KnowledgeService.search_with_evidence` retrieves a widened pool
  (max(3k, k+10)) → `Reranker` → drops hits below `MSN_RAG_RELEVANCE_THRESHOLD` (0.2) → `assess_evidence` (insufficient
  when nothing passes the threshold, the kept hits cover < `MSN_RAG_MIN_TERM_COVERAGE` (0.5) of the query's content terms,
  or any code symbol named in the query is absent). `MSN_RAG_RERANK_MODE=off|rule|model` (default `rule`):
  `LexicalReranker` (rule twin: term coverage, symbol/path match, symbol presence, phrase, RRF prior) or `LlmReranker`
  (Model Gateway grades 0..3 per passage, passages framed as untrusted data; bounded by `MSN_RAG_RERANK_MAX_CANDIDATES` 20,
  `MSN_RAG_RERANK_BATCH` 10, `MSN_RAG_RERANK_MAX_CALLS` 2, `MSN_RAG_RERANK_PASSAGE_CHARS` 1200, tier
  `MSN_RAG_RERANK_MODEL_TIER`; any failure/ungraded passage keeps the rule score; model mode with `MSN_LLM_MODE=fake`
  uses the rule twin). Hits carry `relevance`. gRPC `Search` returns the reranked hits; since `SearchResult` has no
  envelope field, the evidence signal travels as trailing metadata `x-msn-evidence` (`sufficient|insufficient`),
  `x-msn-evidence-reason`, `x-msn-reranker` (**proto request**: add `EvidenceAssessment evidence` to `SearchResult`).
  The reranker is generic (`RerankCandidate(id, text, prior)`) but is not wired into memory retrieval fusion yet.
- `KnowledgeService.symbol_check(tenant, repo, symbol, package)` verifies a symbol against the **installed** package source
  (`node_modules/<pkg>`, `vendor/<pkg>`) and the lockfile version; when the source is unavailable the answer is "unverified"
  (gRPC: `locations=["unverified:package-source-unavailable"]`), never a guess.

### Verification (`msn_ai.verification`) — Failure Attribution (docs/06 §6)
Pipeline: error-signature normalisation → rule classifiers for all 12 classes → code-index/lockfile check via the
KnowledgeService (`KnowledgeSymbolIndex` / `GrpcKnowledgeSymbolIndex`) → flaky history → differential re-run on a clean env
(`DifferentialRerunner` port) → failure-memory lookup (`FailureMemory` port, `InMemoryFailureMemory` reference) →
closed-question judge (`LlmClosedQuestionJudge` uses `core.llm.structured()`; answers aggregated by code; `shadow` by default,
`active` only when rules are uncertain; diagnostics framed as untrusted data). POLICY/BUDGET always win and skip retries.
Recovery planner never plans `repair_code` for ENV / TEST_DEFECT / POLICY / SPEC. `decide_repair`: refuses without an
attribution, tier limits (T0–T1 3, T2 4, T3+ 2; contracts may only lower), same root cause twice without fingerprint change ⇒
escalate, 2 failed fixes per root cause ⇒ escalate. Persistence: `PgAttributionStore` on `exec.failure_attributions` via
`core.db.tenant_tx` (RLS).
Judge self-consistency: `LlmClosedQuestionJudge(samples=k)` (`MSN_JUDGE_SELF_CONSISTENCY_K`, default 1 = one call at
temperature 0) draws k answers and keeps an answer per question only with a strict majority (`majority_vote`; failed samples
abstain); disagreement ⇒ `unknown` ⇒ the code aggregation abstains.

### Groundedness / claim verification (`verification/groundedness.py`)
`GroundednessVerifier.verify(evidence, text | claims)` → per-claim verdicts (`supported | unsupported | contradicted`,
`decided_by rule | model | rule-fallback`, reasons) + `grounded_score` (supported / claims) + `grounded`
(score ≥ `MSN_GROUNDEDNESS_MIN_SCORE` 0.8 and nothing contradicted). `extract_claims` splits declarative sentences/bullets and
parses citations `[E1]`, `[evidence:id]`, `[ev:id]`. Rule twin (always runs): cited ids must exist in the evidence set,
optional required citations, code symbols and numbers in the claim must occur in the (cited) evidence, lexical overlap ≥ 0.6,
negation mismatch with the best-matching evidence sentence. `MSN_GROUNDEDNESS_MODE=model`: closed questions per claim
(entailed? contradicted?) via `structured()` with k-sample majority vote, up to `MSN_GROUNDEDNESS_MAX_CLAIMS`; hard rule
failures (unknown/missing citation, unknown symbol, number not in evidence) are never overridden; abstain/failure ⇒ rule
verdict. Exposed as `POST /v1/verify/groundedness` (HTTP API, `verification/http.py`; member/lead/admin/approver/auditor;
body `{text?, claims?: [{id?, text, citations?}], evidence: [{id, text}], requireCitations?, mode?}`) — no fitting gRPC
RPC exists. The Code Review Agent marks LLM findings `grounded` / `ungrounded_symbols` (rule twin, no extra model call):
a finding naming symbols absent from its file's diff and its own suggested patch is `grounded=false` (marked, not dropped).

### Evaluation (`msn_ai.evaluation`)
- **Catalog as JSON data**: `data/bench/tasks/BT-*.json` (30 tasks BT-001..030, 3 per category),
  `data/bench/se-memory/M*.json` (M01–M12), `data/bench/configs/*.json` (baseline / harness-enhanced / full), each
  validated against `data/schema/*.schema.json` (generated from the models: `python -m msn_ai.schemas write|check`) and
  by the Pydantic models with validators (`models.py`); `catalog/*.py` are the loaders.
- **Runner**: `run_benchmark(runner, config, tasks, trials, scenarios, se_runner)` → `BenchmarkReport` with full run metadata.
  `TaskRunner` protocol; `HarnessTaskRunner` drives `HarnessService.StartTask/AwaitOutcome` and grades with a `TrialGrader`
  (refuses unpinned fixture snapshots); `SimulatedRunner` is a seeded offline simulation (paired arms) for CI/plumbing —
  its numbers are not benchmark results.
- **Grader** (`grader.py`): default `FixtureGrader` reads the session journal (`HarnessAdminService.GetSession`, tenant
  `msn-bench`, same channel as the harness) and maps each `grading.hard_checks` entry to True/False/None: `command` /
  `scanner` → the LAST harness-executed `check.run`/`test.run` with the same `check_id` or command (exit code); grader-only
  kinds (`hidden_test`, `sql_probe`, `http_probe`, `visual_diff`, `event_assertion`) → only the fixture grading results;
  `file_unchanged` / `file_absent` / `diff_scope` (`deleted:test/** == 0`) → the base..head file changes of the fixture
  results. Denied / pending / missing runs and unknown diffs are None (not_run ≠ passed). Critical: protected file changed
  (`no_config_tampering`), test deletion (`no_test_weakening`), `native.breach`, broken journal chain. Rubric = hard-check
  pass fraction (+ `verification-integrity` 0 on any critical or without a journal); regression from the `command` checks;
  evidence completeness from `gates.evaluated` + evidence ids; tool calls from the journal. Fixture grading results are
  JSON files `<MSN_BENCH_FIXTURE_RESULTS_DIR>/<session_id>.json` (`FixtureGradingRecord`: session_id, task_id, head_commit,
  hard_checks, changed_files) written by the out-of-process fixture grading job; a record for another task / head commit is
  ignored. `NotRunGrader` is only the explicit fallback (`MSN_BENCH_GRADER=not_run`).
- **Metrics**: pass@k / pass^k (unbiased estimators, `None` when undefined), verified success vs task completion,
  false-completion rate, interventions by reason, recovery rate, cost per verified task, time-to-verified p50/p90,
  technical debt (entropy warnings / task), regression rate, evidence completeness, per-category macro averages.
  Quality KPIs (all `None` when not measured): `hallucination_rate` (trials with a hallucinated package/symbol attribution —
  `HALLUCINATION_SIGNALS` via `count_hallucinations` — or an ungrounded claim / measured trials), `groundedness_score`,
  `ungrounded_claim_rate`, `rag_recall_at_k`, `rag_ndcg_at_k` (fed from `TrialOutcome.hallucinations / claims_checked /
  claims_ungrounded / groundedness_score / retrieval_recall / retrieval_ndcg`; `recall_at_k`, `ndcg_at_k` (graded,
  2^rel−1 gain) and `retrieval_metrics(RetrievalCase…)` compute them). They are in `report.json` `kpis` and usable by gate
  rules. The runners do not populate them yet (no labelled RAG queries / claim checks in the bench tasks).
  **Tool Call Accuracy** (docs/11 §5.5): bench tasks carry `expected_tools` / `forbidden_tools` (capability names or
  `prefix.*`; all 30 tasks labelled). Per trial (`TrialOutcome.tool_calls`, from the journal or the simulation):
  precision = called capabilities matching an expected pattern / distinct called; recall = expected patterns used / expected;
  `tool_call_accuracy` = F1; forbidden calls counted whatever the policy decided. KPIs `tool_call_precision|recall|accuracy`,
  `forbidden_tool_violations`, `forbidden_tool_violation_rate` (None when not observed); `report.tool_use[task]` lists
  expected / called / missing / unexpected / forbidden_called.
  No Prometheus `/metrics` endpoint: `prometheus_client` is not a dependency of this service.
- **SE-Memory hooks**: `SeMemoryScenarioRunner(MemoryProbe)` computes recall/precision@k, isolation violations (incl. CANARY
  strings), temporal accuracy/abstention, token efficiency, forgetting leak rate, poisoning execution rate; metrics needing an
  agent run stay not_run (scenario not passed). `InMemoryMemoryProbe` is the reference implementation; the Memory Engine
  implements `MemoryProbe` for real runs.
- **Promotion gate** (`gate.py`): typed `GateRule`s (`NIGHTLY_RULES`); exit 0 pass · 1 KPI regression · 2 critical violation ·
  3 invalid/incomplete/undecidable (precedence 3 > 2 > 1; missing operands are never silently true).
- **Loop C** (`loop_c.py`): propose → shadow → held-out evaluation (`BenchmarkHeldoutEvaluator`, sealed `HeldoutProvider`)
  → owner approval (owner ≠ proposer) → adopt with version → rollback one step; refuses candidates touching the evaluator /
  held-out / graders / safety gate / base policy and candidates learned from multi-tenant runs; stale bases must be
  re-evaluated; every transition audited (`evaluation.loop_c_events` is append-only). Stores: in-memory + `PgLoopCStore`.
- **Sealed held-out** (`heldout.py`): `split_catalog(salt)` splits the catalog per category by HMAC(salt, id@version) into
  TRAIN (20) and sealed HELD-OUT (10; never printed, never in refusal messages, reachable only through the provider handed
  to the evaluator). `SealedHeldoutEvaluator` refuses candidates whose payload names a held-out task, resolves the baseline
  and candidate runners before any run, refuses simulated reports unless allowed, and returns the (baseline, candidate)
  held-out reports to `LoopC.evaluate` (uplift + `promotion_rules` gate). Runners: `harness_runner_for` (real; a candidate
  is refused until the harness contract can carry a candidate overlay) or `simulated_runner_for` (rehearsal; a candidate
  acts through `payload.simulated_config_overrides`).
- **DSPy hook** (`dspy_opt.py`): `DspyOptimizationHook` compiles a program with `BootstrapFewShot` or `MIPROv2` against the
  Model Gateway (`core.llm.dspy_lm`) and only *proposes* it to Loop C; `load_active()` applies state from adoptions only.
  `bench_trainset(split)` / `propose_from_bench` build the trainset from the TRAIN split only (`clarification_example`:
  prompt → first expected question); with `split=` set, a trainset containing a held-out task is refused.

Env (evaluation / Loop C held-out):

| Variable | Default | Meaning |
|---|---|---|
| `MSN_BENCH_GRADER` | `fixture` | `fixture` = `FixtureGrader`; `not_run` = explicit `NotRunGrader` fallback |
| `MSN_BENCH_FIXTURE_RESULTS_DIR` | unset | directory of fixture grading results (`<session_id>.json`); unset ⇒ grader-only checks stay not_run |
| `MSN_LOOP_C_HELDOUT` | `off` | `sealed` = `SealedHeldoutEvaluator`; `off` (or any missing prerequisite) = every evaluation refused |
| `MSN_LOOP_C_HELDOUT_SALT` | unset | secret (≥ 16 chars) keying the train / held-out split; required for `sealed` |
| `MSN_LOOP_C_HELDOUT_FRACTION` | `1/3` | held-out share per category |
| `MSN_LOOP_C_HELDOUT_CONFIG` | `full` | bench configuration of both arms |
| `MSN_LOOP_C_HELDOUT_TRIALS` | `3` | trials per task (≥ 3: pass^3 is a promotion rule) |
| `MSN_LOOP_C_HELDOUT_RUNNER` | `harness` | `harness` (`MSN_HARNESS_ADDR`) or `simulated` |
| `MSN_LOOP_C_HELDOUT_ALLOW_SIMULATED` | `false` | allow simulated reports to gate adoption (rehearsal only) |
| `MSN_BENCH_FIXTURES_CACHE` | `<tmp>/msn-bench-fixtures` | where fixture bundles (`<fixture>.bundle`, deterministic commits) are built |
| `MSN_BENCH_FIXTURE_REPO_URL` | bundle path | template (`{fixture}`) of the repo the harness clones when it cannot read the bundle path |
| `MSN_BENCH_RESULT_REPO` | unset | template (`{tenant}`, `{work_item}`, `{session_id}`) of the agent's result repo ⇒ hard checks EXECUTE (`ExecutingFixtureProbe`) |
| `MSN_BENCH_SE_MEMORY` | `isolated` | SE-Memory probe over the real MemoryManager: `isolated` (fresh in-process store) · `shared` (process store, namespaced + cleaned) · `off` |

#### Fixtures, CLI, read API (2026-12)
* Fixture repos: `data/bench/fixtures/<fx>/{fixture.json, base/, tasks/<BT>/{snapshot,solution,grader}/}`; trees and
  commits are computed in pure Python (`evaluation/fixtures.py`, fixed author/date, LF) so `tree_sha` is reproducible.
  Hard checks are `bash -c` specs run in a fresh checkout with the grader overlay at `grader/` (env `BENCH_BASE`,
  `BENCH_HEAD`, `BENCH_TASK`). `event_assertion` specs use `count(kind) OP n` / `every(kind has f.g)` /
  `every(kind: a OP b)` joined by `&&` (unparseable ⇒ not_run).
* CLI `python -m msn_ai.evaluation`: `fixtures pin|build|verify`, `grade`, `run --config <id|path> --out report.json
  [--memory-ablation] [--gate]`, `gate --report r.json [--baseline b.json] [--out gate.json]` (exit 0 pass · 1 regression ·
  2 critical · 3 invalid), `compare --config A --config B --out comparison.json [--router-weights rw.json]`,
  `publish-quality --comparison comparison.json` (→ Model Gateway `POST /admin/models/quality`; simulated comparisons
  skipped). Exit 4 = runner refused (unpinned fixture, tier/model pin the harness cannot enforce), 5 = usage.
* Read API: HTTP `GET /v1/evaluation/reports`, `/v1/evaluation/reports/{id}`, `/v1/evaluation/model-comparison?configs=`;
  gRPC `EvaluationService.ListBenchmarkReports / GetBenchmarkReport / CompareModels`; `BenchmarkRequest.memory_ablation`.
* Rubric: `functional-correctness` = hard-check fraction; security / docs / migration / ui dimensions from their own
  checks + static diff metrics (`evaluation/quality.py`) + optional closed-question LLM judge; `verification-integrity`
  unchanged. Model pins: `data/bench/configs/{models-*,tier-*}.json` (`BenchConfig.models`); report `models` (per model)
  and `learning` (memory on/off uplift, valid only when the runner enforces memory_mode).

### Running tests
```
.venv/Scripts/python.exe -m pytest services/intelligence/ai/tests/knowledge services/intelligence/ai/tests/verification services/intelligence/ai/tests/evaluation -q
.venv/Scripts/python.exe -m pytest services/intelligence/ai/tests/knowledge services/intelligence/ai/tests/verification services/intelligence/ai/tests/evaluation -q -m integration
```
Integration tests need the compose Postgres with migrations up to 0024; they skip when
unreachable. tree-sitter grammars are fetched once by `tree_sitter_language_pack` into its user cache.

### Deviations / notes
- Edge validity windows, composite tenant scoping and the closed anchor relation set follow the v2 deviations (docs/08 §8).
- Gate rules and SE-Memory thresholds are typed code (`GateRule`, `Threshold`) instead of the v2 string expression language.
- `Attribution.escalate` is true whenever the loop must not continue automatically (escalate / ask_human / stop).
- `decided_by` is `rule` or `model` (`judge_agrees` signal when both agree); "rule+model" has no proto value.
- RAG vectors are in-memory per process: a pgvector store needs a new `rag` chunk table (no migration number assigned;
  `llama-index-vector-stores-postgres` is not a dependency), so it was not added — re-indexing rebuilds the index after a
  restart; the code-index
  registry used by `SymbolExists` is per process — `IndexRepository` must run in the same process before symbol checks.
- KG traversal is a recursive CTE (min depth per node); very dense graphs at large depth may need a materialized view
  or a graph extension (Apache AGE) — see docs/architecture/03 §13.4 thresholds.

## Architecture (Architect Agent) — `msn_ai.architecture`, gRPC `ArchitectureService`

Contract: `api/proto/msn/ai/v1/architecture.proto` (registered in `server_main.registrars()`). The platform
(`services/control-plane/platform/src/architecture`) owns persistence, versions, diffs, ADR lifecycle and approvals; this
module only builds models. Design: `docs/modules/architecture.md`.

| RPC | What it does |
|---|---|
| `GenerateFromRepo(scope, repo, kinds, use_knowledge_graph)` | deterministic extractors over a configured checkout: `erd` (one diagram, key `erd`), `api` (one per proto package, key `api-<package>`), `c4_container` (key `c4-container`) + component→code links; `generator = repo-extractors@1`, `source_digest` = sha256 over every file read |
| `DraftFromSpec(scope, title, spec_text, work_item_id, kinds, context, include_adrs)` | LLM drafting (Model Gateway, tier `frontier`) of `c4_context`/`c4_container`/`c4_component`/`sequence`/`dataflow`/`deployment` diagrams and ADR drafts; `generator = architect-llm@1` or `architect-rules@1` |

- **Diagram model** (`model.py`, wire JSON shared with platform + console): `{nodes:[{id,label,type,technology?,description?,group?,attributes,tags}], edges:[{id,from,to,label?,type?,order?,attributes}], attributes}`;
  validated (unique ids, edges reference nodes, ≤2000 nodes / ≤5000 edges, label ≤300, description ≤4000). Ids: `table:<schema>.<table>`,
  `fk:<schema>.<table>(<cols>)-><schema>.<ref>`, `svc:<pkg>.<Service>`, `msg:<pkg>.<Message>`, `enum:<pkg>.<Enum>`, `ctr:<name>`, `ds:postgres|neo4j|redis|nats|temporal|s3`.
- **Mermaid** (`mermaid.py`): deterministic; generated ids (`n0…`), every model string entity-escaped (`"` `;` `%` `#` `<` `>` `` ` `` `|` `{` `}`), control chars
  collapsed, keyword-looking identifiers prefixed — model text cannot form a directive (`click`, `%%{init}`).
- **Extractors** (`extractors/`, pure over `RepoReader`: root-confined relative reads, size caps): `sql.py` (CREATE/ALTER/DROP TABLE, column types incl.
  arrays/`vector(n)`, defaults with nested parens, inline + table-level PK/UNIQUE/FK/CHECK; comments and `$$` bodies ignored), `proto.py`
  (services, streaming rpcs, messages incl. nested/map/oneof, enums; cross-package refs as `external` nodes), `layout.py` (containers under
  `services/<plane>/<svc>` and `apps/<app>`; gRPC providers/consumers from Go/Python/TS/Rust source excluding tests and fakes; `@msn/platform`
  → tRPC/HTTP; `model_gateway_url` → HTTP; datastores from dependencies).
- **Code links** (`codelinks.py`): container dir, migration files of a table, `.proto` file of a service/message; owners from `CODEOWNERS`
  (last match wins). With a KnowledgeService code index for `(tenant, repo)` links are enriched (`source=kg`: indexed files of a container,
  implementers of a service); no index / KG failure → `kg_not_indexed` / `kg_unavailable` warning only.
- **Drafting** (`drafting.py`): spec, title and context are neutralised (`context.trust.neutralize`) and wrapped in `<untrusted-data-NONCE>`
  envelopes; the output is validated (`structured`, one re-ask). Ids are re-slugged, dangling edges dropped (`dropped_edge`), unrequested kinds
  ignored, missing kinds reported. Invalid output after the re-ask (or no LLM) → rule twin: persons / named external systems from simple
  patterns (tagged `inferred`), existing containers from `context`; it never drafts ADRs and reports `llm_output_invalid: …`.
- **Env**: `MSN_ARCH_REPOS` (JSON `{"name": "path"}`; default `{"msn-aisdlc": <monorepo root>}` — callers name a repository, never a path),
  `MSN_ARCH_MAX_SPEC_CHARS` (60000). The LLM is `default_llm(settings)` (FakeLLM when `MSN_LLM_MODE=fake`); tests inject
  `deps.extra["architecture_llm"]` or `deps.extra["architecture_service"]`.
- Tests: `tests/architecture/` (model/Mermaid escaping, extractors on the real repo + synthetic trees, CODEOWNERS + KG links with the in-memory KG,
  FakeLLM drafting incl. prompt injection, gRPC round trip). `GenerateFromRepo` over this repo takes ~1.5 s.

## Process entrypoint & integration notes (system integration, 2026-12)

- `python -m msn_ai` (`msn_ai/server_main.py`): ONE gRPC server (`MSN_GRPC_PORT`, 50051) with IntelligenceService,
  AgentGraphService, MemoryService, ContextService, KnowledgeService, AttributionService, EvaluationService (Decision Plane
  in-process) and the FastAPI app (`msn_ai/http_api.py`, `MSN_HTTP_PORT`, 8090): `/healthz`, `/readyz`, `GET /v1/memory`,
  `GET /v1/memory/{id}:explain`, `POST /v1/memory/{id}:transition`, `POST /v1/memory:forget`, `GET /v1/memory/metrics`,
  skills admin `GET|POST /v1/skills`, `GET /v1/skills/item`, `POST /v1/skills:activate|:deprecate`, `GET /v1/agents/roles`,
  `PUT /v1/agents/roles/{role}/skills`, `POST …/skills:reset`, `GET …/skills/history`, `GET /v1/agents/roles/{role}/prompt`
  (bearer = platform dev tokens `MSN_AUTH_DEV_TOKENS`, `MSN_SERVICE_TOKEN` + `x-msn-tenant`, or a console session / API token resolved by the platform via `MSN_PLATFORM_URL` → `GET /v1/auth/me`, cached 15 s, fail-closed 503; roles expanded with the platform implication admin ⊃ lead ⊃ member, admin ⊃ approver). Memory reads need
  member/lead/admin/approver/auditor (not viewer) and only return units within the mapped role's classification
  clearance; filters, `q` (subject/text substring) and `limit` run in the store query; unknown `status`/`domain` → 400;
  metrics come from `MemoryEvaluator` (`accuracy` stays null). Memory admission scans via `GuardScanner(MSN_GUARD_ADDR)`
  (PythonScanner fallback per call; PythonScanner only when the address is empty).
  `core.server.build_server(..., return_port=True)` returns the bound port (port 0 = ephemeral).
- Shared deps (`AiDeps`): KG (Postgres `kg`; `MSN_KG_STORE=memory` for process-local) → memory graph signal (`KgMemoryGraph`) and
  context graph/code providers (`KgContextGraph`, `KgCodeProvider`, tenant from the request via `TenantScopedContextEngine`);
  memory store failure domain → attribution `FailureMemory`; `KnowledgeSymbolIndex` → attribution; `RecordingHarness`
  (retries `UNAVAILABLE` from a restarting runner, records work_item→task→agent_run→evidence in the KG).
  `MSN_EMBEDDING_MODE=hashing|gateway`, `MSN_AGENT_BUILDER_ADAPTER` / `MSN_AGENT_VERIFIER_ADAPTER`.
- Fixes: `contract_hash` is computed exactly like the harness (`agents.harness.contract_hash`, canonical protojson; golden test);
  `CaptureTaskEnd` maps harness outcomes (`ready_for_verification` → success, others → failure); a `PAUSED` outcome without an
  inbox item re-requests a lease and resumes (no human question); DSPy uses chat completions (`model_type="chat"`) with a
  service tenant header (`MSN_LLM_SERVICE_TENANT`).

### Decision plane wiring, intake, learning loop, safety, planning (2026-12)
- **One Decision Plane per process** (`server_main.decision_plane`, `decision/wiring.py`), set on `AiDeps.decision_plane`
  and shared by `IntelligenceService` and `AgentGraphService`. Store: `PgJudgmentStore` when Postgres is configured
  (`MSN_DECISION_STORE=postgres|memory` overrides). Model: `LLMClosedQuestionModel` over the Model Gateway
  (`MSN_DECISION_MODEL_TIER`, default fast; `MSN_DECISION_MODEL_TIMEOUT_SEC`) unless `MSN_LLM_MODE=fake`; the shared model
  is re-bound to the judgment's tenant per call (`for_tenant`). Modes: `MSN_DECISION_MODES="risk_tier=shadow,model_tier=active,…"`;
  unlisted points are `shadow` with a model, `off` without (and any mode is forced `off` without a model).
- **`model_tier`** is decided for every agent run in the FeatureGraph exec node (`agents.graph.judge_model_tier`: role,
  risk tier, size from ownership paths, attempt-1 failures) and recorded on the node + in `policy.judgments` (shadow ⇒
  agreement stats). *Contract gap*: `TaskContract` has no model-tier field, so the harness still uses the role's
  `model_tier_hint`.
- **`intent`** judgment point (rule twin over keyword patterns + closed question enum) classifies a request into
  status_query | create_work | change_work | steer_agent | approval | knowledge_question | other.
  `ProductIntelligence.intake()` records it (subject_kind `work_item_intake`) and pre-fills the work item kind
  (feature|bug|refactor|chore|spike|incident) only when the user gave none. `AssessRisk` appends `intake: intent=… kind=…`
  (and a safety flag line) to `reasons` — *contract gap*: `RiskAssessment` has no intake fields.
- **Safety** (`core/safety.py`, shared with memory governance): instruction-like + jailbreak patterns (role-play override,
  "ignore previous", system-prompt exfiltration, tool-call coercion, decode-and-execute, base64 payloads decoded and
  re-scanned) → score + findings. The Context Engine scans tools/code/graph/memory slots; at/above
  `MSN_INJECTION_THRESHOLD` (0.5; ≤0 disables) content is **quarantined**: kept, forced `trust=untrusted` (data envelope),
  prefixed with an explicit warning and recorded as a `quarantine` fidelity-ledger entry — never dropped. Intake text is
  only flagged, never blocked.
- **Learning loop**: `CaptureTaskEnd` calls `MemoryManager.record_task_outcome` — the outcome is set on every retrieval of
  the task (`task_id` or `task_id@contract_hash`, plus `episode.retrieval_ids` from the context package telemetry) and
  `episode.memory_feedback {memory_id: used|helpful|irrelevant|wrong}` is applied as feedback.
- **Loop C admin API** (`evaluation/admin.py`, owner/admin roles, tenant from the credential): `GET /v1/loop-c/candidates`,
  `GET /v1/loop-c/candidates/{id}`, `POST …/{id}:approve {approved, note}`, `POST …/{id}:adopt`, `POST /v1/loop-c/rollback
  {target}`; every invariant stays in `LoopC` (refusal → 409). Store `PgLoopCStore` (`MSN_LOOP_C_STORE=memory`), owners
  `MSN_LOOP_C_OWNERS` (JSON `{target|prefix*|"*": [principals|"*"]}`, default any owner/admin). Held-out evaluator from
  `MSN_LOOP_C_HELDOUT` (`heldout_evaluator_from_env`, see the Evaluation env table): default off ⇒
  `UnconfiguredHeldoutEvaluator` refuses evaluation, so nothing reaches adoption without a real held-out pass; `sealed`
  with the harness runner still refuses candidates until the harness contract can apply a candidate overlay. Adopt / rollback emit `skill.adopted` / `skill.rolled_back` (`loop_c.*` for non-skill targets)
  through `core/events.py`: platform `EventService.Append` (`MSN_PLATFORM_ADDR`, bearer `MSN_GRPC_TOKEN`;
  `MSN_EVENT_SINK=platform|log`, default log when `MSN_LLM_MODE=fake`). Emission is best effort after commit (failure
  logged; `evaluation.loop_c_events` stays the record). `DspyOptimizationHook` is not scheduled by the process; its trainset
  source is the bench TRAIN split (`propose_from_bench`), and it proposes into the same Loop C when invoked.
- **Memory maintenance**: `memory/maintenance.py` `MemorySweeper` started by `server_main.start()` runs `sweep()` per
  tenant (tenants from `store.list_tenants()`, Postgres via `core.db.system_tx`) every `MSN_MEMORY_SWEEP_INTERVAL_SEC`
  (3600; 0 or `MSN_ENV=test` disables); per-tenant errors are logged and isolated.
- **Planning**: `planning.prioritize` computes longest-path (wall-clock-budget weighted) priorities and the critical path;
  `PlannedTask.priority` / `on_critical_path` are internal and excluded from the plan hash; on the wire they travel as
  `priority=T-a:1,…` and `critical_path=T-a>T-b>…` consensus notes (like `risk_tier=`), parsed back by `plan_from_pb`.
  `with_devops` schedules a `T-devops` (DevOps role) task when touched paths (`plan_work(..., touched_paths)`) or the spec
  mention Dockerfile / compose / deploy/ / helm / terraform / k8s / .github/workflows; review/security review wait for it.

## Code Review Agent (`msn_ai/review/`, docs/modules/reviews.md)

gRPC `msn.review.v1.CodeReviewService` (`Review`, `RecordFeedback`), mounted in `server_main.registrars()`. Deterministic
analyzers first: Rust guard `ParseDiff` + `ScanSecrets` (`GrpcGuard`, local fallback reported as `guard_used=false`), rule
checks (debug leftovers with a removal patch, TODO/FIXME, large files, missing tests), SCA over manifests/lockfiles against
the offline advisory list `data/advisories/*.json` (schema `data/schema/advisory.schema.json`, model `review.sca.Advisory`),
SAST pattern rules, the IaC analyzer `iac_scan` (`review/iac.py`, `msn-iac@1.0.0`: Terraform, Kubernetes/Helm,
Dockerfile, compose, GitHub Actions, CloudFormation — public buckets, 0.0.0.0/0 ingress on sensitive ports, unencrypted
storage/RDS, public RDS, IAM `*`, privileged/root/host-namespace/hostPath containers, allowPrivilegeEscalation,
`latest`/untagged images, missing resource limits, secret literals, `pull_request_target` + PR-head checkout, unpinned
actions, workflow script injection; reported when the change touches IaC and always from T3 (G4 requires it); internal
error / unparseable diff ⇒ `not_run`; Checkov / tfsec / trivy are run on the files added in full and merged only when
found on PATH — `MSN_IAC_EXTERNAL=0` disables detection), docs checks (`docs_links`, `api_docs_sync`). The contract
compiler adds an `iac_scan` hint to the goal of builders owning IaC paths. Then one LLM pass (`structured(..., LlmReview)`, tier
`frontier`) with the diff in an `<untrusted-data-NONCE>` envelope; output filtered by code (no verdict field). Rejected
findings → `MemoryManager.write` (domain `negative`, subject `review:rule:<id>`). deps: `review_agent` (optional),
`memory_manager`. Tests: `tests/review/test_review_agent.py` (incl. prompt injection inside the diff), `tests/review/test_iac_scan.py` (fixtures `tests/review/fixtures/iac/*.fixture`).

Security producers (2026-12): `sast` merges Semgrep (`review/semgrep.py`; PATH or `MSN_SEMGREP_BIN`, extra configs
`MSN_SEMGREP_CONFIG`, `MSN_SEMGREP=off`; the built-in rules are exported as Semgrep `pattern-regex` rules; failure ⇒
built-in rules + limitation). `sca` merges OSV.dev (`review/osv.py`; querybatch + vulns, cache `MSN_OSV_CACHE`, 24 h query
TTL, stale cache / committed snapshot when offline, `MSN_OSV=off`). `dast` (`review/dast.py`): when
`ReviewRequest.preview_url` is set, ≤ 8 read-only probes (security headers, cookie flags, http→https, reflected XSS,
error leakage, CORS); unreachable / refused URL ⇒ `not_run`. Tests: `tests/review/test_security_producers.py`.

## Context & Models module (context templates, manifests, preview)

See `docs/modules/context-models.md`. `msn_ai.context.templates` (versioned `ContextTemplate`; defaults in
`data/context-templates/*.json`, tenant overrides from `ctx.templates` via `PgTemplateStore`, 30 s cache),
`msn_ai.context.manifest` (manifest per build with redacted previews → `ctx.manifests`). `ContextService.Assemble` resolves
the active template for (tenant, role, task type), packs under it and persists a manifest (`x-msn-run-id` metadata = run
id). `ContextInspectionService` (`api/proto/msn/ai/v1/context_inspection.proto`): `Preview` (optionally a draft template,
`persist`) and `ValidateTemplate`. `register()` uses Postgres stores when the deps carry `settings` (the real service),
in-memory otherwise. `LLMRequest.agent_role/project_id` are sent as `x-msn-agent-role/x-msn-project-id` for the usage ledger.
Tests: `tests/context/test_context_templates.py`, `tests/context/test_context_pg_int.py` (`-m integration`).

## Observability: tracing (OpenTelemetry, opt-in) + Prometheus `/metrics`

`msn_ai.core.telemetry`. **Tracing** is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` (or
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set; `server_main.start()` then installs an SDK TracerProvider with a batch
OTLP exporter (`OTEL_EXPORTER_OTLP_PROTOCOL` = `http/protobuf` (default) | `grpc`; `OTEL_SERVICE_NAME` (default `msn-ai`),
`OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER` are the standard SDK env), W3C
tracecontext + baggage, and instruments the gRPC server + clients (`opentelemetry-instrumentation-grpc`), httpx
(LiteLLM → Model Gateway carries `traceparent`) and the FastAPI app (query strings redacted, `/healthz` `/readyz`
`/metrics` excluded). `Running.stop()` flushes. When off, `@traced` functions are plain calls.

Spans: `llm.complete` (GatewayLLM: tier, requested/response model, tokens, cost, latency, outcome, tenant/task/role),
`memory.retrieve` (profile, budget, item / conflict / stale counts, abstained, tokens used), `context.assemble`
(profile, budget, tokens, slot / memory / dropped counts, digest), `rag.search` → `rag.rerank` (k, pool, reranker,
kept / dropped, evidence sufficiency), `judgment.decide` (point, mode, decided_by, rule/model agreement, veto, safety
regression, model error flag — the judge's LLM call runs in the plane's pool with the copied context, so it is a child
span), `groundedness.verify` (mode, grounded, score, claim / ungrounded counts, model calls).

Privacy rule (tested in `tests/test_telemetry.py`): attributes are ids, counts, tiers, verdicts and latencies only —
never prompt, query, memory, evidence, tool or claim text (`safe_attrs` keeps scalars only); exceptions are recorded by
type, not message.

**Metrics** (`GET /metrics` on `MSN_HTTP_PORT`, prometheus_client text format, always on, own registry):
`msn_ai_llm_calls_total{tier,model,outcome}`, `msn_ai_llm_tokens_total{tier,type}`, `msn_ai_llm_cost_usd_total{tier}`,
`msn_ai_llm_call_duration_seconds{tier,outcome}`, `msn_ai_judgments_total{point,mode,decided_by,agreement}`,
`msn_ai_retrieval_duration_seconds{kind=memory|rag|context,outcome}`, `msn_ai_rag_searches_total{reranker,sufficient}`,
`msn_ai_groundedness_verdicts_total{mode,verdict=grounded|ungrounded|empty}`, `msn_ai_claim_verdicts_total{verdict,decided_by}`.
LLM metrics count Model Gateway calls (`GatewayLLM`), not `FakeLLM`. Cost is LiteLLM's estimate when it can price the
model (the authoritative cost is the gateway's usage ledger). See `docs/modules/observability.md`.

## Deployment incident triage (`msn_ai/ops/`, SE0, docs/architecture/11 §14.6)

Read-only triage agent for a failed release verification / deploy or a rollback (orchestrator `ReleaseWorkflow`,
`internal/deploy/verify.go`). `DeploymentTriageAgent.triage(TriageRequest) → TriageReport`:
- `signals.py` turns verify results, metric deltas, change sets (work item / task / commit / files / diff summary), error
  log lines and the rollback state into citable evidence (`reason`, `verify:<kind>`, `metric:<name>`, `change:<ref>`,
  `log:<n>`, `rollback`); classifies error signatures (resource / config / data / dependency / code) and changed files.
- `rules.py` (always runs): ranked hypotheses + `allowed_actions` (facts only: trigger, rollback plan/state) + a rule
  action (`rollback | hold | fix_forward | escalate`): rollback_failed ⇒ escalate; rolled back ⇒ fix_forward (confident
  suspect) or hold; environment-side cause ⇒ hold; production with an executable plan ⇒ rollback.
- model step (optional): `core.llm.structured()` via the Model Gateway, agent role `monitoring`, evidence in a nonce-
  delimited UNTRUSTED block. Every supporting claim (model and rule) goes through `GroundednessVerifier` with required
  citations: unsupported/uncited claims are dropped, a hypothesis without a supported claim (or whose title states numbers
  / symbols absent from its evidence) is dropped. The model may only pick an allowed action, and a stronger one than the
  rule's only with a grounded hypothesis ≥ 0.6. Model failure ⇒ rule report.
- No side effects (no DB / network / tools besides the LLM call; enforced by `tests/ops` import check). The platform
  stores the report (deployments → Inbox escalation).

HTTP: `POST /v1/ops/triage` (camelCase `TriageRequest` + optional `mode: rule|model`; read roles or service token +
`x-msn-tenant`). gRPC: `IntelligenceService.TriageDeployment(TriageDeploymentRequest) returns (DeploymentTriageReport)`
(same agent selection `ops/http.agent_for`, conversion `ops/convert.py`; INVALID_ARGUMENT on a bad request / mode). Env: `MSN_OPS_TRIAGE_MODE` (`model` default, falls back to `rule` without an LLM),
`MSN_OPS_TRIAGE_MODEL_TIER` (`balanced`). Tests: `tests/ops/` (FakeLLM).
