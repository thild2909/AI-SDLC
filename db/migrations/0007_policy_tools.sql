-- 0007 policy + tools: Policy Engine (S6), Decision Plane (S4), Universal Tool Gateway (S10).
-- docs/03 §5.2, §8.1, §12; docs/08 §5 (policy_decisions, tool_invocations, resource_ownership — placed in the
-- module schemas `policy` / `tools` per the modular-monolith split). No cross-module foreign keys.

-- ---------------------------------------------------------------- policy.decisions (append-only)
CREATE TABLE policy.decisions (
  decision_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  session_id text,
  phase text NOT NULL CHECK (phase IN ('REQUEST','AGENT_START','LLM_REQUEST','LLM_RESPONSE','TOOL_CALL','TOOL_RESULT','RESPONSE','MEMORY_WRITE','EGRESS')),
  actor text NOT NULL,
  resource text NOT NULL,
  action text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('allow','ask','deny','transform')),
  decided_by text NOT NULL CHECK (decided_by IN ('rule','model','human','system')),
  deciding_policies text[] NOT NULL DEFAULT '{}',
  policy_bundle_version text NOT NULL,
  reason text,
  labels text[] NOT NULL DEFAULT '{}',
  risk_score numeric NOT NULL DEFAULT 0,
  transformed jsonb,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX decisions_session_idx ON policy.decisions (tenant_id, session_id, created_at);
CREATE INDEX decisions_verdict_idx ON policy.decisions (tenant_id, verdict, created_at);
ALTER TABLE policy.decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.decisions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- append-only: the application role may insert and read, never rewrite history
REVOKE UPDATE, DELETE ON policy.decisions FROM aeip_app;

-- ---------------------------------------------------------------- policy.session_state
CREATE TABLE policy.session_state (
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  labels text[] NOT NULL DEFAULT '{}',
  counters jsonb NOT NULL DEFAULT '{}'::jsonb,
  risk_score numeric NOT NULL DEFAULT 0 CHECK (risk_score >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id));
ALTER TABLE policy.session_state ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.session_state USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- state updates held while an ASK is pending; deleted on approve (after commit) or reject (no trace)
CREATE TABLE policy.held_state_updates (
  decision_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  session_id text NOT NULL,
  updates jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE policy.held_state_updates ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.held_state_updates USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- ---------------------------------------------------------------- policy.judgments (Decision Plane)
CREATE TABLE policy.judgments (
  judgment_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  point_id text NOT NULL,
  subject_kind text,
  subject_id text,
  mode text NOT NULL CHECK (mode IN ('off','shadow','active')),
  decision jsonb NOT NULL,
  decided_by text NOT NULL CHECK (decided_by IN ('rule','model','human','system')),
  reasons text[] NOT NULL DEFAULT '{}',
  rule_output jsonb NOT NULL,
  model_output jsonb,
  model_error text,
  agreed boolean,
  vetoed boolean NOT NULL DEFAULT false,
  safety_regression boolean NOT NULL DEFAULT false,
  input_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX judgments_point_idx ON policy.judgments (tenant_id, point_id, created_at);
ALTER TABLE policy.judgments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.judgments USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE UPDATE, DELETE ON policy.judgments FROM aeip_app;

-- ---------------------------------------------------------------- tools.backend_health (health = evidence)
CREATE TABLE tools.backend_health (
  evidence_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  backend text NOT NULL,
  fingerprint text NOT NULL,
  item_count int NOT NULL CHECK (item_count >= 0),
  ok boolean NOT NULL,
  source text NOT NULL CHECK (source IN ('live_check','passive')),
  error_code text,
  detail text,
  at timestamptz NOT NULL);
CREATE INDEX backend_health_latest_idx ON tools.backend_health (tenant_id, backend, at DESC);
ALTER TABLE tools.backend_health ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tools.backend_health USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- ---------------------------------------------------------------- tools.resource_ownership (AR7)
CREATE TABLE tools.resource_ownership (
  resource_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('branch','pr','preview_env','cloud_resource','sandbox','file')),
  external_ref text NOT NULL,
  owner_task_id text NOT NULL,
  created_by_tool text,
  created_at timestamptz NOT NULL DEFAULT now(),
  ttl_until timestamptz,
  released_at timestamptz,
  released_by text);
CREATE UNIQUE INDEX resource_ownership_active_uq ON tools.resource_ownership (tenant_id, kind, external_ref) WHERE released_at IS NULL;
CREATE INDEX resource_ownership_ttl_idx ON tools.resource_ownership (tenant_id, ttl_until) WHERE released_at IS NULL;
ALTER TABLE tools.resource_ownership ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tools.resource_ownership USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- ---------------------------------------------------------------- tools.invocations
CREATE TABLE tools.invocations (
  invocation_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  session_id text,
  task_id text,
  tool_id text NOT NULL,
  capability text NOT NULL,
  backend text,
  side_effect_class text NOT NULL CHECK (side_effect_class IN ('SE0','SE1','SE2','SE3','SE4')),
  input_hash text NOT NULL,
  ok boolean NOT NULL,
  error_code text,
  trust text NOT NULL CHECK (trust IN ('system','approved','internal','untrusted')),
  attempts jsonb NOT NULL DEFAULT '[]'::jsonb,
  elapsed_ms int NOT NULL,
  item_count int NOT NULL DEFAULT 0,
  output_ref text,
  policy_decision_id text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX invocations_task_idx ON tools.invocations (tenant_id, task_id, created_at);
ALTER TABLE tools.invocations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tools.invocations USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
