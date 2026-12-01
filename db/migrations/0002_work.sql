-- 0002 work: work items, specs (+AC, amendment ledger), sealed workflows, tasks, deps, leases (docs/08 §3)
-- and hierarchical budgets (exec.budgets, docs/08 §5). Columns beyond docs/08 are marked "-- ext".

CREATE TABLE work.work_items (
  work_item_id text PRIMARY KEY, tenant_id text NOT NULL, project_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('feature','bug','refactor','chore','spike','incident')),
  title text NOT NULL,
  description text NOT NULL DEFAULT '',                                   -- ext
  risk_tier text NOT NULL CHECK (risk_tier IN ('T0','T1','T2','T3','T4')),
  risk_decided_by text NOT NULL CHECK (risk_decided_by IN ('rule','model','human','system')),
  autonomy text NOT NULL CHECK (autonomy IN ('L0','L1','L2','L3','L4')),
  status text NOT NULL CHECK (status IN ('intake','discovery','clarifying','specified','planned',
     'in_progress','verifying','awaiting_approval','releasing','done','rolled_back','rejected','cancelled')),
  ambiguity_score numeric CHECK (ambiguity_score IS NULL OR (ambiguity_score >= 0 AND ambiguity_score <= 1)),
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());                         -- ext
CREATE INDEX work_items_project_idx ON work.work_items (tenant_id, project_id);
ALTER TABLE work.work_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.work_items USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.specs (
  spec_id text PRIMARY KEY, tenant_id text NOT NULL, work_item_id text NOT NULL REFERENCES work.work_items,
  lifecycle_mode text NOT NULL CHECK (lifecycle_mode IN ('spec_first','spec_anchored','spec_as_source')),
  current_version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now());                         -- ext
ALTER TABLE work.specs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.specs USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.spec_versions (
  spec_id text NOT NULL REFERENCES work.specs, version int NOT NULL CHECK (version > 0), tenant_id text NOT NULL,
  body jsonb NOT NULL,
  replay_score numeric CHECK (replay_score IS NULL OR (replay_score >= 0 AND replay_score <= 1)),
  status text NOT NULL CHECK (status IN ('draft','in_review','approved','superseded')),
  approved_by text, approved_at timestamptz, content_hash text NOT NULL,
  created_by text NOT NULL,                                               -- ext
  created_at timestamptz NOT NULL DEFAULT now(),                          -- ext
  CHECK (status NOT IN ('approved','superseded') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  PRIMARY KEY (spec_id, version));
ALTER TABLE work.spec_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.spec_versions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.acceptance_criteria (
  ac_id text NOT NULL, spec_id text NOT NULL, spec_version int NOT NULL, tenant_id text NOT NULL,
  statement text NOT NULL, given_when_then jsonb,
  verification_methods text[] NOT NULL, min_proof_level text NOT NULL CHECK (min_proof_level IN ('P0','P1','P2','P3','P4')),
  PRIMARY KEY (spec_id, spec_version, ac_id),
  FOREIGN KEY (spec_id, spec_version) REFERENCES work.spec_versions ON DELETE CASCADE);
ALTER TABLE work.acceptance_criteria ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.acceptance_criteria USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- OM3 amendment ledger: append-only, before/after kept verbatim.
CREATE TABLE work.ac_amendments (
  amendment_id text PRIMARY KEY, tenant_id text NOT NULL, spec_id text NOT NULL REFERENCES work.specs, ac_id text NOT NULL,
  from_version int NOT NULL, to_version int NOT NULL CHECK (to_version > from_version),
  kind text NOT NULL CHECK (kind IN ('modified','removed')),             -- ext
  before_text text NOT NULL, after_text text NOT NULL,
  before_ac jsonb NOT NULL, after_ac jsonb,                               -- ext: full structured AC
  reason text NOT NULL CHECK (length(reason) > 0), approved_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ac_amendments_spec_idx ON work.ac_amendments (tenant_id, spec_id, to_version);
ALTER TABLE work.ac_amendments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.ac_amendments USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.workflows (
  workflow_id text PRIMARY KEY, tenant_id text NOT NULL, work_item_id text NOT NULL REFERENCES work.work_items,
  spec_id text NOT NULL, spec_version int NOT NULL,
  descriptor jsonb NOT NULL, profile_hash text NOT NULL,
  temporal_workflow_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('sealed','running','completed','failed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());                         -- ext
ALTER TABLE work.workflows ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.workflows USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.tasks (
  task_id text PRIMARY KEY, tenant_id text NOT NULL, workflow_id text NOT NULL REFERENCES work.workflows,
  work_item_id text NOT NULL,                                             -- ext
  node_id text NOT NULL, title text NOT NULL,                             -- ext
  node_kind text NOT NULL CHECK (node_kind IN ('agent','command','human_approval','join','verification')),
  role text, side_effect_class text NOT NULL CHECK (side_effect_class IN ('SE0','SE1','SE2','SE3','SE4')),
  effect_policy jsonb NOT NULL, contract jsonb, contract_hash text,
  status text NOT NULL CHECK (status IN ('pending','ready','leased','running','paused','checkpointed',
      'verifying','needs_fix','recovering','escalated','completed','failed','cancelled')),
  verification_status text NOT NULL DEFAULT 'unverified'
      CHECK (verification_status IN ('unverified','verifying','verified','failed','stale')),
  proof_level text CHECK (proof_level IS NULL OR proof_level IN ('P0','P1','P2','P3','P4')),
  attempt int NOT NULL DEFAULT 0, max_attempts int NOT NULL DEFAULT 3,    -- ext: max_attempts
  budget jsonb NOT NULL, spent jsonb NOT NULL DEFAULT '{}',
  ownership_paths text[] NOT NULL DEFAULT '{}',
  priority int NOT NULL DEFAULT 0, blocked boolean NOT NULL DEFAULT false, -- ext: scheduler inputs
  fencing_token bigint,                                                    -- ext: token of the current lease
  gate_summary jsonb,                                                      -- ext: gates that justified completion
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- defence in depth for invariant "Completed only with passing gates" (docs/00 §4, docs/03 §6.2)
  CHECK (status <> 'completed' OR (gate_summary IS NOT NULL AND verification_status = 'verified')),
  UNIQUE (workflow_id, node_id));
CREATE INDEX tasks_workflow_idx ON work.tasks (tenant_id, workflow_id);
ALTER TABLE work.tasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.tasks USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.task_deps (
  task_id text NOT NULL REFERENCES work.tasks ON DELETE CASCADE,
  depends_on text NOT NULL REFERENCES work.tasks ON DELETE CASCADE,
  tenant_id text NOT NULL,
  PRIMARY KEY (task_id, depends_on), CHECK (task_id <> depends_on));
ALTER TABLE work.task_deps ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.task_deps USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.task_leases (               -- AX7: lease + fencing
  task_id text PRIMARY KEY REFERENCES work.tasks ON DELETE CASCADE, tenant_id text NOT NULL,
  holder text NOT NULL, fencing_token bigint NOT NULL,
  heartbeat_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  CHECK (expires_at >= heartbeat_at));
CREATE INDEX task_leases_expiry_idx ON work.task_leases (tenant_id, expires_at);
ALTER TABLE work.task_leases ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.task_leases USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
CREATE SEQUENCE work.fencing_seq;              -- globally monotonic fencing tokens
GRANT USAGE, SELECT, UPDATE ON SEQUENCE work.fencing_seq TO aeip_app;

CREATE TABLE exec.budgets (
  budget_id text PRIMARY KEY, tenant_id text NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('tenant','project','work_item','task','agent_run')),
  scope_id text NOT NULL,
  parent_scope_kind text CHECK (parent_scope_kind IS NULL OR parent_scope_kind IN ('tenant','project','work_item','task')), -- ext
  parent_scope_id text,                                                   -- ext
  limit_tokens bigint, limit_usd numeric, limit_wallclock_s int,
  limit_tool_calls int,                                                   -- ext
  reserve_pct numeric NOT NULL DEFAULT 10 CHECK (reserve_pct >= 0 AND reserve_pct < 100),
  spent_tokens bigint NOT NULL DEFAULT 0, spent_usd numeric NOT NULL DEFAULT 0,
  spent_wallclock_s int NOT NULL DEFAULT 0, spent_tool_calls int NOT NULL DEFAULT 0, -- ext
  updated_at timestamptz NOT NULL DEFAULT now(),                          -- ext
  CHECK ((parent_scope_kind IS NULL) = (parent_scope_id IS NULL)),
  UNIQUE (tenant_id, scope_kind, scope_id));
ALTER TABLE exec.budgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.budgets USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
