-- 0009 exec runs: agent runs, tool invocations, checkpoints, append-only journal, task fences (docs/08 §5, docs/06 §5).
-- Owned by @aeip/harness-core. No cross-module foreign keys.

CREATE TABLE IF NOT EXISTS exec.agent_runs (
  agent_run_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL,
  adapter text NOT NULL, adapter_version text NOT NULL, harness_version text NOT NULL,
  model text NOT NULL, model_tier text NOT NULL, routing_reasons jsonb,
  sandbox_attestation text NOT NULL,                       -- invariant H2: no attested sandbox ⇒ no run
  context_digest text, contract_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('starting','running','paused','ready_for_verification','verified_candidate','escalated','failed','cancelled','refused')),
  tokens_in bigint NOT NULL DEFAULT 0, tokens_out bigint NOT NULL DEFAULT 0, usd numeric NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL, ended_at timestamptz,
  CHECK (sandbox_attestation <> ''));
CREATE INDEX IF NOT EXISTS agent_runs_task_idx ON exec.agent_runs (tenant_id, task_id);
ALTER TABLE exec.agent_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.agent_runs USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE IF NOT EXISTS exec.tool_invocations (
  tool_call_id text PRIMARY KEY, tenant_id text NOT NULL, agent_run_id text NOT NULL,
  tool_id text NOT NULL, capability text NOT NULL, backend text,
  side_effect_class text NOT NULL CHECK (side_effect_class IN ('SE0','SE1','SE2','SE3','SE4')),
  input_hash text NOT NULL, output_ref text,
  status text NOT NULL CHECK (status IN ('requested','ok','error','denied')),
  error_code text, retryable boolean, attempts jsonb, latency_ms int,
  policy_decision_id text, fencing_token bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS tool_invocations_run_idx ON exec.tool_invocations (tenant_id, agent_run_id, created_at);
ALTER TABLE exec.tool_invocations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.tool_invocations USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE IF NOT EXISTS exec.checkpoints (
  checkpoint_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL, agent_run_id text,
  sequence int NOT NULL, kind text NOT NULL CHECK (kind IN ('periodic','pre_compaction','pause','pre_side_effect')),
  state_ref text NOT NULL, workspace_fingerprint text NOT NULL,
  journal_seq int NOT NULL, fencing_token bigint NOT NULL, state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, task_id, sequence));
ALTER TABLE exec.checkpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.checkpoints USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Append-only, hash-chained session journal (OG9 / EC9). seq is per task.
CREATE TABLE IF NOT EXISTS exec.journal (
  entry_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text NOT NULL, agent_run_id text NOT NULL,
  seq int NOT NULL, kind text NOT NULL, payload jsonb NOT NULL,
  fencing_token bigint NOT NULL, idempotency_key text,
  prev_hash text NOT NULL, entry_hash text NOT NULL, at timestamptz NOT NULL,
  UNIQUE (tenant_id, task_id, seq));
CREATE UNIQUE INDEX IF NOT EXISTS journal_idem_idx ON exec.journal (tenant_id, task_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
ALTER TABLE exec.journal ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.journal USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE UPDATE, DELETE ON exec.journal FROM aeip_app;

-- Highest fencing token seen per task: writes with a lower token are rejected (STALE_FENCING_TOKEN).
CREATE TABLE IF NOT EXISTS exec.task_fences (
  tenant_id text NOT NULL, task_id text NOT NULL, fencing_token bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, task_id));
ALTER TABLE exec.task_fences ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.task_fences USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
