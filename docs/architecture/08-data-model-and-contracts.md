# 08 — Data Model, API & Event Contracts

> Đặc tả kỹ thuật dùng trực tiếp khi build. Đây là logical schema cho PostgreSQL 16 (Aurora) dùng chung database `aeip`, có tách schema theo module của modular monolith. Mọi bảng nghiệp vụ đều có `tenant_id` và chịu RLS. DDL dưới đây là **v0** cho Sprint 1–8 (`09-build-plan.md`); migration thật được quản lý bằng tool migration (fix-forward, hash-chained).

## 1. Quy ước chung
- ID: `text`, có prefix theo loại (`wi_`, `t_`, `ar_`, `tc_`, `ev_`, `mem_`…), sinh bằng ULID. Riêng evidence dùng `ev_` + sha256.
- Thời gian: `timestamptz`, UTC.
- Enum: Postgres `CHECK`, hoặc domain table cho enum có thể mở rộng. Không dùng `ENUM` type, vì khó migrate.
- Soft-delete chỉ dùng cho dữ liệu cấu hình. Dữ liệu evidence/audit là **append-only**. Erasure làm bằng job có audit.
- RLS mẫu:
```sql
ALTER TABLE work.work_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.work_items
  USING (tenant_id = current_setting('app.tenant_id')::text)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::text);
-- Ứng dụng: SET LOCAL app.tenant_id = $1 trong mỗi transaction; role ứng dụng KHÔNG có BYPASSRLS.
```

## 2. Schema `core`
```sql
CREATE SCHEMA core;
CREATE TABLE core.tenants (
  tenant_id text PRIMARY KEY, name text NOT NULL,
  cell text NOT NULL DEFAULT 'pooled-1',              -- pooled-N | dedicated-<id>
  data_residency text, zdr_required boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('active','suspended','offboarding')),
  created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE core.projects (
  project_id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES core.tenants,
  name text NOT NULL, policy_profile text NOT NULL DEFAULT 'standard',
  default_risk_floor text NOT NULL DEFAULT 'T1',
  status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE core.repositories (
  repo_id text PRIMARY KEY, tenant_id text NOT NULL, project_id text NOT NULL REFERENCES core.projects,
  provider text NOT NULL CHECK (provider IN ('github','gitlab','bitbucket','azure')),
  external_ref text NOT NULL, default_branch text NOT NULL, app_installation_ref text,
  UNIQUE (tenant_id, provider, external_ref));

CREATE TABLE core.principals (            -- người & agent identity
  principal_id text PRIMARY KEY, tenant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('human','agent','service')),
  display_name text, external_subject text, roles text[] NOT NULL DEFAULT '{}');
```

## 3. Schema `work` — Spec, Work Item, Workflow, Task
```sql
CREATE SCHEMA work;
CREATE TABLE work.work_items (
  work_item_id text PRIMARY KEY, tenant_id text NOT NULL, project_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('feature','bug','refactor','chore','spike','incident')),
  title text NOT NULL, risk_tier text NOT NULL CHECK (risk_tier IN ('T0','T1','T2','T3','T4')),
  risk_decided_by text NOT NULL,                       -- rule|model|human
  autonomy text NOT NULL CHECK (autonomy IN ('L0','L1','L2','L3','L4')),
  status text NOT NULL CHECK (status IN ('intake','discovery','clarifying','specified','planned',
     'in_progress','verifying','awaiting_approval','releasing','done','rolled_back','rejected','cancelled')),
  ambiguity_score numeric, created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE work.specs (
  spec_id text PRIMARY KEY, tenant_id text NOT NULL, work_item_id text NOT NULL REFERENCES work.work_items,
  lifecycle_mode text NOT NULL CHECK (lifecycle_mode IN ('spec_first','spec_anchored','spec_as_source')),
  current_version int NOT NULL DEFAULT 1);

CREATE TABLE work.spec_versions (
  spec_id text NOT NULL REFERENCES work.specs, version int NOT NULL, tenant_id text NOT NULL,
  body jsonb NOT NULL,                                 -- goal, non_goals, behaviors(EARS), rules, open_questions
  replay_score numeric, status text NOT NULL CHECK (status IN ('draft','in_review','approved','superseded')),
  approved_by text, approved_at timestamptz, content_hash text NOT NULL,
  PRIMARY KEY (spec_id, version));

CREATE TABLE work.acceptance_criteria (
  ac_id text NOT NULL, spec_id text NOT NULL, spec_version int NOT NULL, tenant_id text NOT NULL,
  statement text NOT NULL, given_when_then jsonb,
  verification_methods text[] NOT NULL, min_proof_level text NOT NULL CHECK (min_proof_level IN ('P0','P1','P2','P3','P4')),
  PRIMARY KEY (spec_id, spec_version, ac_id),
  FOREIGN KEY (spec_id, spec_version) REFERENCES work.spec_versions);

CREATE TABLE work.ac_amendments (            -- OM3: amendment ledger, giữ nguyên văn
  amendment_id text PRIMARY KEY, tenant_id text NOT NULL, spec_id text NOT NULL, ac_id text NOT NULL,
  from_version int NOT NULL, to_version int NOT NULL, before_text text NOT NULL, after_text text NOT NULL,
  reason text NOT NULL, approved_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE work.workflows (
  workflow_id text PRIMARY KEY, tenant_id text NOT NULL, work_item_id text NOT NULL,
  spec_id text NOT NULL, spec_version int NOT NULL,
  descriptor jsonb NOT NULL, profile_hash text NOT NULL,   -- sealed WorkflowDescriptor
  temporal_workflow_id text NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE work.tasks (
  task_id text PRIMARY KEY, tenant_id text NOT NULL, workflow_id text NOT NULL REFERENCES work.workflows,
  node_kind text NOT NULL CHECK (node_kind IN ('agent','command','human_approval','join','verification')),
  role text, side_effect_class text NOT NULL CHECK (side_effect_class IN ('SE0','SE1','SE2','SE3','SE4')),
  effect_policy jsonb NOT NULL, contract jsonb, contract_hash text,
  status text NOT NULL CHECK (status IN ('pending','ready','leased','running','paused','checkpointed',
      'verifying','needs_fix','recovering','escalated','completed','failed','cancelled')),
  verification_status text NOT NULL DEFAULT 'unverified'
      CHECK (verification_status IN ('unverified','verifying','verified','failed','stale')),
  proof_level text, attempt int NOT NULL DEFAULT 0, budget jsonb NOT NULL, spent jsonb NOT NULL DEFAULT '{}',
  ownership_paths text[] NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE work.task_deps (task_id text, depends_on text, tenant_id text NOT NULL, PRIMARY KEY (task_id, depends_on));

CREATE TABLE work.task_leases (               -- AX7: lease + fencing
  task_id text PRIMARY KEY REFERENCES work.tasks, tenant_id text NOT NULL,
  holder text NOT NULL, fencing_token bigint NOT NULL,
  heartbeat_at timestamptz NOT NULL, expires_at timestamptz NOT NULL);
CREATE SEQUENCE work.fencing_seq;              -- token tăng đơn điệu toàn cục
```

## 4. Schema `events` — Event log, outbox, audit chain
```sql
CREATE SCHEMA events;
CREATE TABLE events.event_log (
  seq bigserial, event_id text NOT NULL, tenant_id text NOT NULL,
  event_type text NOT NULL, event_version int NOT NULL,
  project_id text, work_item_id text, task_id text, execution_id text,
  actor text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(),
  correlation_id text NOT NULL, causation_id text, idempotency_key text,
  payload jsonb NOT NULL, schema_ref text NOT NULL,
  prev_hash text NOT NULL, entry_hash text NOT NULL,          -- hash-chain per tenant
  PRIMARY KEY (tenant_id, seq, occurred_at)) PARTITION BY RANGE (occurred_at);  -- PK phải chứa partition key

-- Idempotency không thể enforce bằng unique index trên bảng partition (phải chứa occurred_at) → bảng riêng:
CREATE TABLE events.idempotency_keys (
  tenant_id text NOT NULL, idempotency_key text NOT NULL, event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, idempotency_key));

CREATE TABLE events.outbox (
  outbox_id bigserial PRIMARY KEY, tenant_id text NOT NULL, event_id text NOT NULL,
  topic text NOT NULL, payload jsonb NOT NULL, published_at timestamptz);
```
Ghi event, outbox và thay đổi nghiệp vụ trong **cùng một transaction**. Publisher đọc outbox và đẩy sang Temporal signal hoặc NATS. Mỗi giờ export audit sang S3 Object Lock.

## 5. Schema `exec` — Execution, agent run, tool call, policy, checkpoint
```sql
CREATE SCHEMA exec;
CREATE TABLE exec.agent_runs (
  agent_run_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL,
  adapter text NOT NULL, adapter_version text NOT NULL, harness_version text NOT NULL,
  model text NOT NULL, model_tier text NOT NULL, routing_reasons jsonb,
  sandbox_attestation text NOT NULL,                       -- invariant H2
  context_digest text, contract_hash text NOT NULL,
  status text NOT NULL, tokens_in bigint DEFAULT 0, tokens_out bigint DEFAULT 0, usd numeric DEFAULT 0,
  started_at timestamptz NOT NULL, ended_at timestamptz);

CREATE TABLE exec.tool_invocations (
  tool_call_id text PRIMARY KEY, tenant_id text NOT NULL, agent_run_id text NOT NULL,
  tool_id text NOT NULL, capability text NOT NULL, backend text, side_effect_class text NOT NULL,
  input_hash text NOT NULL, output_ref text, status text NOT NULL,
  error_code text, retryable boolean, attempts jsonb, latency_ms int,
  policy_decision_id text, fencing_token bigint, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE exec.policy_decisions (
  decision_id text PRIMARY KEY, tenant_id text NOT NULL, phase text NOT NULL,
  actor text NOT NULL, resource text NOT NULL, action text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('allow','ask','deny','transform')),
  decided_by text NOT NULL CHECK (decided_by IN ('rule','model','human','system')),
  deciding_policies text[] NOT NULL, policy_bundle_version text NOT NULL,
  reason text, labels text[], risk_score numeric, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE exec.checkpoints (
  checkpoint_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL, agent_run_id text,
  sequence int NOT NULL, kind text NOT NULL CHECK (kind IN ('periodic','pre_compaction','pause','pre_side_effect')),
  state_ref text NOT NULL, workspace_fingerprint text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE exec.failure_attributions (     -- `06` §6
  attribution_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL, attempt int NOT NULL,
  class text NOT NULL CHECK (class IN ('SPEC','CODE_COMPILE','CODE_LOGIC','TEST_DEFECT','ENV','DATA',
       'DEPENDENCY_API','TOOL','POLICY','MODEL','BUDGET','UNKNOWN')),
  confidence numeric NOT NULL, decided_by text NOT NULL, root_cause text, signals text[],
  evidence_ids text[] NOT NULL DEFAULT '{}', similar_memory_ids text[], recovery_plan jsonb,
  outcome text CHECK (outcome IN ('recovered','escalated','failed')), created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE exec.entropy_reports (          -- `06` §7
  entropy_report_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL,
  commit_sha text NOT NULL, baseline_commit text NOT NULL, score numeric NOT NULL,
  blocking jsonb NOT NULL, warnings jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE exec.interventions (            -- `06` §8
  intervention_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  type text NOT NULL CHECK (type IN ('clarification','approval','rejection','steering','manual_edit',
       'takeover','policy_override','waiver','cancel','memory_correction')),
  actor text NOT NULL, reason_code text NOT NULL, linked_attribution text, duration_min numeric,
  payload_ref text, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE exec.budgets (
  budget_id text PRIMARY KEY, tenant_id text NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('tenant','project','work_item','task','agent_run')),
  scope_id text NOT NULL, limit_tokens bigint, limit_usd numeric, limit_wallclock_s int,
  reserve_pct numeric NOT NULL DEFAULT 10, spent_tokens bigint DEFAULT 0, spent_usd numeric DEFAULT 0,
  UNIQUE (tenant_id, scope_kind, scope_id));

CREATE TABLE exec.resource_ownership (       -- AR7
  resource_id text PRIMARY KEY, tenant_id text NOT NULL, kind text NOT NULL,  -- branch|pr|preview_env|cloud_resource|sandbox
  external_ref text NOT NULL, owner_task_id text NOT NULL, ttl_until timestamptz, released_at timestamptz);
```

## 6. Schema `evidence` — Evidence, unknowns, gates, approvals
```sql
CREATE SCHEMA evidence;
CREATE TABLE evidence.evidence (
  evidence_id text PRIMARY KEY,                -- 'ev_' || sha256(canonical)
  tenant_id text NOT NULL, project_id text NOT NULL,
  subject_kind text NOT NULL, subject_id text NOT NULL,
  operation text NOT NULL, params_hash text,
  result text NOT NULL CHECK (result IN ('passed','failed','skipped','not_run','blocked','waived')),
  confidence text NOT NULL CHECK (confidence IN ('observed','derived','inferred')),
  authority text NOT NULL CHECK (authority IN ('repo','ci','our_run','telemetry','human_review','outside_service','model_reasoning')),
  environment jsonb NOT NULL, coverage jsonb, limitations jsonb,
  links text[] NOT NULL DEFAULT '{}', carries_untrusted_content boolean NOT NULL DEFAULT false,
  evidence_version int NOT NULL DEFAULT 1, producer jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE evidence.artifacts (
  sha256 text NOT NULL, tenant_id text NOT NULL, s3_key text NOT NULL, size_bytes bigint NOT NULL,
  content_type text, object_lock boolean NOT NULL DEFAULT false, PRIMARY KEY (tenant_id, sha256));

CREATE TABLE evidence.evidence_artifacts (
  evidence_id text REFERENCES evidence.evidence, tenant_id text NOT NULL, sha256 text NOT NULL,
  role text NOT NULL CHECK (role IN ('baseline','proof','verification','supporting','counterevidence')),
  position int NOT NULL DEFAULT 0, PRIMARY KEY (evidence_id, sha256, role));

CREATE TABLE evidence.bindings (             -- evidence → AC / task / gate
  tenant_id text NOT NULL, evidence_id text NOT NULL, target_kind text NOT NULL, target_id text NOT NULL,
  role text NOT NULL, bound_at timestamptz NOT NULL DEFAULT now(), withdrawn_at timestamptz,
  PRIMARY KEY (evidence_id, target_kind, target_id));

CREATE TABLE evidence.unknowns (
  unknown_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  question text NOT NULL, severity text NOT NULL CHECK (severity IN ('low','medium','high')),
  status text NOT NULL CHECK (status IN ('open','investigating','blocked','contradicted','resolved')),
  probes jsonb NOT NULL DEFAULT '[]', evidence_for text[] DEFAULT '{}', evidence_against text[] DEFAULT '{}',
  resolution text, resolution_evidence text[], revision int NOT NULL DEFAULT 1,
  CHECK (status <> 'resolved' OR (resolution IS NOT NULL AND cardinality(resolution_evidence) >= 1)));

CREATE TABLE evidence.gate_results (
  gate_result_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  gate text NOT NULL CHECK (gate IN ('G0','G1','G2','G3','G4','G5','G6','GD')),
  status text NOT NULL CHECK (status IN ('passed','failed','waived','blocked','stale')),
  proof_level text, evidence_ids text[] NOT NULL, evidence_versions jsonb NOT NULL,   -- → stale propagation
  waiver_approval_id text, evaluated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE evidence.approvals (
  approval_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  action text NOT NULL, side_effect_class text NOT NULL, package_hash text NOT NULL,
  requested_by text NOT NULL, approver text, decision text CHECK (decision IN ('approved','rejected','expired')),
  rationale text, second_approver text,                  -- 2-person rule SE4
  requested_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz, expires_at timestamptz NOT NULL);

CREATE TABLE evidence.coverage_ledger (       -- absent row = unexamined
  tenant_id text NOT NULL, ac_id text NOT NULL, spec_id text NOT NULL, spec_version int NOT NULL,
  method text NOT NULL, outcome text NOT NULL, evidence_id text, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, spec_id, spec_version, ac_id, method));
```

## 7. Schema `memory` — theo `07`
```sql
CREATE SCHEMA memory;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE memory.memory_units (
  memory_id text NOT NULL, version int NOT NULL, tenant_id text NOT NULL, project_id text,
  scope text NOT NULL CHECK (scope IN ('agent','project','team','tenant','global_msn')),
  form text NOT NULL CHECK (form IN ('working','episodic','semantic','procedural','sensory')),
  domain text NOT NULL CHECK (domain IN ('project','repository','architecture','decision','environment',
      'task','failure','verification','organization','shared','learning','preference','strategic',
      'security','negative','glossary')),
  subject text NOT NULL, cue text, action text, kind text CHECK (kind IN ('positive','negative','caution')),
  content jsonb NOT NULL, authoritative_source jsonb,
  provenance jsonb NOT NULL, trust_level text NOT NULL CHECK (trust_level IN ('system','approved','internal','untrusted')),
  confidence numeric, support_count int NOT NULL DEFAULT 0,
  lifecycle_status text NOT NULL CHECK (lifecycle_status IN ('candidate','observed','validated','approved',
      'superseded','rejected','retired')),
  injection_mode text NOT NULL DEFAULT 'shadow' CHECK (injection_mode IN ('off','shadow','inject')),
  classification text NOT NULL DEFAULT 'internal', sensitivity text[] DEFAULT '{}',
  access_roles text[] NOT NULL DEFAULT '{}', valid_from timestamptz NOT NULL DEFAULT now(), valid_until timestamptz,
  supersedes text, superseded_by text, retention_policy text NOT NULL,
  embedding vector(1024), tsv tsvector,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (memory_id, version));
CREATE INDEX ON memory.memory_units USING hnsw (embedding vector_cosine_ops);
CREATE INDEX ON memory.memory_units USING gin (tsv);
CREATE INDEX ON memory.memory_units (tenant_id, project_id, domain, lifecycle_status);

CREATE TABLE memory.memory_evidence (
  tenant_id text NOT NULL, memory_id text NOT NULL, evidence_id text NOT NULL, source_kind text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(), withdrawn_at timestamptz,
  PRIMARY KEY (memory_id, evidence_id));
-- support_count = count(*) WHERE withdrawn_at IS NULL → trigger chuyển 'retired' khi = 0 với memory validated/approved

CREATE TABLE memory.memory_links (
  tenant_id text NOT NULL, from_id text NOT NULL, to_id text NOT NULL,
  relation text NOT NULL CHECK (relation IN ('similar','derived_from','contradicts','refines','supersedes','part_of_pattern')),
  PRIMARY KEY (from_id, to_id, relation));

CREATE TABLE memory.retrievals (
  retrieval_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, agent_run_id text,
  profile_id text NOT NULL, query_hash text, abstained boolean NOT NULL, conflicts jsonb,
  created_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE memory.memory_usage (           -- shadow/inject + feedback
  tenant_id text NOT NULL, retrieval_id text NOT NULL, memory_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('shadow','inject')), rank int, score numeric,
  feedback text CHECK (feedback IN ('used','helpful','irrelevant','wrong')),
  task_outcome text, PRIMARY KEY (retrieval_id, memory_id));

CREATE TABLE memory.requirement_profiles (
  profile_id text PRIMARY KEY, version int NOT NULL, definition jsonb NOT NULL, status text NOT NULL);

CREATE TABLE memory.skills_index (            -- procedural: nguồn là Git repo msn-skills
  skill_id text NOT NULL, version text NOT NULL, tenant_scope text NOT NULL,     -- 'global_msn' | tenant_id
  git_ref text NOT NULL, signature text NOT NULL, description text NOT NULL,
  entry_tokens int NOT NULL, health jsonb, status text NOT NULL CHECK (status IN ('proposed','active','deprecated')),
  PRIMARY KEY (skill_id, version));
```

## 8. Schema `kg` — Knowledge Graph (Postgres typed)
```sql
CREATE SCHEMA kg;
CREATE TABLE kg.nodes (
  node_id text PRIMARY KEY, tenant_id text NOT NULL, project_id text,
  graph text NOT NULL CHECK (graph IN ('engineering','evidence')),
  kind text NOT NULL,                  -- engineering: repository|module|component|service|api_endpoint|datastore|table|dependency|technology|adr|requirement|glossary_term|team|environment
                                       -- evidence: work_item|spec|task|plan|agent_run|tool_call|code_change|test_run|evidence|finding|unknown|hypothesis|approval|release|incident|failure|recovery
  identity_key text NOT NULL,          -- do code tính, ví dụ 'svc:payments|POST|/v1/charges'
  props jsonb NOT NULL DEFAULT '{}', state text,
  valid_from timestamptz NOT NULL DEFAULT now(), valid_until timestamptz,
  UNIQUE (tenant_id, graph, kind, identity_key));

CREATE TABLE kg.edges (
  tenant_id text NOT NULL, from_id text NOT NULL REFERENCES kg.nodes, to_id text NOT NULL REFERENCES kg.nodes,
  rel text NOT NULL CHECK (rel IN ('HAS','CONTAINS','EXPOSES','DEPENDS_ON','READS','WRITES','USES_TECH','DECIDED_BY',
      'AFFECTS','SATISFIES','OWNED_BY','DEPLOYED_TO','DEFINES_TERM',
      'SPAWNS','DERIVED_FROM','YIELDS','PROVES','REFUTES','COVERS','RESOLVES','APPROVED_BY','SHIPPED_IN','CAUSED','RECOVERED_BY')),
  source text NOT NULL CHECK (source IN ('code_index','manifest','adr','agent_observation','human','derived')),
  observed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (from_id, to_id, rel),
  CHECK (from_id <> to_id));

CREATE TABLE kg.anchors (               -- nối evidence graph ↔ engineering graph
  tenant_id text NOT NULL, evidence_node_id text NOT NULL REFERENCES kg.nodes,
  knowledge_node_id text NOT NULL REFERENCES kg.nodes, relation text NOT NULL,
  PRIMARY KEY (evidence_node_id, knowledge_node_id, relation));
```
Ví dụ truy vấn impact: "đổi module auth thì service nào bị ảnh hưởng":
```sql
WITH RECURSIVE impacted(node_id, depth) AS (
  SELECT node_id, 0 FROM kg.nodes WHERE tenant_id=$1 AND kind='module' AND identity_key=$2
  UNION
  SELECT e.from_id, i.depth+1 FROM kg.edges e JOIN impacted i ON e.to_id=i.node_id
  WHERE e.rel IN ('DEPENDS_ON','CONTAINS','USES_TECH') AND i.depth < 5)
SELECT n.kind, n.identity_key, min(depth) FROM impacted i JOIN kg.nodes n USING (node_id)
WHERE n.kind IN ('service','api_endpoint') GROUP BY 1,2 ORDER BY 3;
```

## 9. Public API (REST, OpenAPI 3.1, `/v1`)

| Nhóm | Endpoint | Mô tả |
|---|---|---|
| Projects | `POST /projects`, `POST /projects/{id}/repositories` | Onboarding project và repo (GitHub App) |
| Work items | `POST /work-items`, `GET /work-items/{id}`, `POST /work-items/{id}:cancel` | Intake; trạng thái tổng |
| Clarification | `GET /work-items/{id}/questions`, `POST /questions/{id}:answer` | Ambiguity loop |
| Specs | `GET/PUT /specs/{id}/versions/{v}`, `POST /specs/{id}/versions/{v}:approve`, `POST /specs/{id}/amendments` | Spec lifecycle |
| Plans | `GET /work-items/{id}/plan`, `POST /plans/{id}:approve` | Workflow descriptor |
| Tasks | `GET /tasks/{id}`, `GET /tasks/{id}/events` (SSE), `POST /tasks/{id}:steer` | Theo dõi và steering |
| Inbox | `GET /inbox`, `POST /inbox/{id}:decide` | Approval, câu hỏi, escalation |
| Evidence | `GET /tasks/{id}/evidence-bundle`, `GET /evidence/{id}`, `GET /work-items/{id}/traceability` | Evidence explorer |
| Memory | `GET /memory?domain=&subject=`, `GET /memory/{id}:explain`, `POST /memory/{id}:transition`, `POST /memory:forget` | Quản trị memory |
| Skills | `GET /skills`, `POST /skills/proposals/{id}:approve` | Procedural registry |
| Policy | `GET/PUT /policies/{bundle}` (admin) | Policy-as-code |
| Metrics | `GET /metrics/kpi?scope=` | KPI dashboard |
| Audit | `GET /audit/executions/{id}:reconstruct` | Tái dựng execution |

Theo nguyên tắc headless parity, mọi action trên Console phải có endpoint tương ứng. Có test tự động kiểm tra điều này.

## 10. Internal service contracts

| Contract | Kiểu | Định nghĩa |
|---|---|---|
| HarnessService | gRPC | `06` §11 |
| AgentExecutor | TS interface (in-process trong runner) | `03` §7.2 |
| PolicyService.evaluate(phase, ctx) | gRPC/in-process | `03` §8.1 |
| ToolGateway.invoke(capability, args, ctx) | gRPC | `03` §12 |
| MemoryManager / ContextEngine | in-process module (sau này gRPC) | `07` §10 |
| VerificationService.runGates(taskId) | Temporal activity | `03` §9 |
| ModelGateway | OpenAI-compatible HTTP + Anthropic Messages | `04` §6 |
| SandboxManager.create/attest/destroy | gRPC | `04` §5 |

Contract được viết bằng **zod/JSON Schema** trong package `@aeip/contracts`, từ đó sinh OpenAPI, protobuf và TS types. CI chạy contract test (consumer-driven) cho mọi thay đổi.

## 11. Event catalog (v1)

| Event | Phát khi | Payload chính |
|---|---|---|
| `work_item.created / state_changed` | Intake, chuyển trạng thái | from, to, reason |
| `risk.assessed` | Decision Plane chấm risk | tier, decided_by, reasons |
| `spec.version_created / approved / amended` | Spec lifecycle | spec_id, version, hash |
| `plan.sealed` | Workflow descriptor được duyệt | profile_hash |
| `task.state_changed` | Mọi transition | from, to, fencing_token |
| `task.leased / lease_expired` | Lease | holder, token |
| `harness.session_started / ended` | Session | adapter, model, attestation, context_digest |
| `tool.invoked / completed / failed` | Tool call | capability, backend, error_code |
| `policy.decided` | Mọi quyết định policy | verdict, decided_by |
| `checkpoint.created` | Checkpoint | kind, workspace_fingerprint |
| `completion.claimed / rejected` | Completion guard | reasons |
| `failure.attributed` | Attribution | class, confidence |
| `entropy.reported` | Entropy audit | score, blocking |
| `verification.gate_evaluated` | Gate | gate, status, proof_level |
| `evidence.created / withdrawn / version_bumped` | Evidence | evidence_id |
| `unknown.opened / resolved` | Unknown | severity |
| `approval.requested / decided / expired` | HITL | action, SE class |
| `intervention.recorded` | Intervention | type, reason_code |
| `memory.candidate_created / transitioned / forgotten / conflict_detected` | Memory | memory_id, to |
| `skill.proposed / adopted / rolled_back` | Loop C | skill_id, version, benchmark_ref |
| `budget.threshold_reached` | 50/80/100% | scope, pct |

Envelope của mọi event: `event_id, event_type, event_version, tenant_id, project_id, task_id, execution_id, actor, timestamp, correlation_id, causation_id, idempotency_key, payload, schema_ref` (draft §13.1), cộng thêm `prev_hash` và `entry_hash`.
