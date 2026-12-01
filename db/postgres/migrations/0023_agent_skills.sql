-- 0023 agent skills (services/intelligence/ai msn_ai.agents.skills; docs/03 §11 M7 progressive disclosure).
--   agents.skills                tenant skill versions: immutable documents (title, summary = router entry, body =
--                                guidance reference, routing triggers); draft → active → deprecated, one active per id.
--                                Built-in skills live in the repo (agents/skills/*.md) and are never stored here; an
--                                active tenant version of a built-in id shadows it.
--   agents.role_skill_bindings   per-tenant change of a role's skill set relative to the role default
--                                (agents/roles/<role>.json `skills`): append-only versions, the latest is in effect.
-- Owned by msn_ai (HTTP admin API /v1/skills*, /v1/agents/roles*); read on every context build (cached 30 s).
CREATE SCHEMA IF NOT EXISTS agents;
GRANT USAGE ON SCHEMA agents TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA agents GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;

-- ---------------------------------------------------------------- agents.skills
CREATE TABLE IF NOT EXISTS agents.skills (
  tenant_id text NOT NULL,
  skill_id text NOT NULL CHECK (skill_id ~ '^[a-z][a-z0-9-]{1,62}(/[a-z0-9][a-z0-9-]{0,62})?$'),
  version text NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 1000),     -- router entry, always injected for the role
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 20000),        -- reference, injected only when routed
  keywords text[] NOT NULL DEFAULT '{}',
  paths text[] NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('draft','active','deprecated')),
  change_note text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_by text,
  activated_at timestamptz,
  PRIMARY KEY (tenant_id, skill_id, version),
  CHECK (status = 'draft' OR status = 'deprecated' OR activated_at IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS skills_one_active ON agents.skills (tenant_id, skill_id) WHERE status = 'active';
ALTER TABLE agents.skills ENABLE ROW LEVEL SECURITY;
ALTER TABLE agents.skills FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON agents.skills;
CREATE POLICY tenant_isolation ON agents.skills USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- versions are immutable documents: only status/activation columns may change
REVOKE UPDATE, DELETE ON agents.skills FROM aeip_app;
GRANT SELECT, INSERT ON agents.skills TO aeip_app;
GRANT UPDATE (status, activated_by, activated_at) ON agents.skills TO aeip_app;

-- ---------------------------------------------------------------- agents.role_skill_bindings
CREATE TABLE IF NOT EXISTS agents.role_skill_bindings (
  tenant_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('product','ba','architect','planner','developer','qa','security','devops',
                                     'reviewer','verifier','docs','release')),
  version int NOT NULL CHECK (version >= 1),
  add_skills text[] NOT NULL DEFAULT '{}',
  remove_skills text[] NOT NULL DEFAULT '{}',
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, role, version));
ALTER TABLE agents.role_skill_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE agents.role_skill_bindings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON agents.role_skill_bindings;
CREATE POLICY tenant_isolation ON agents.role_skill_bindings
  USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
-- append-only history
REVOKE UPDATE, DELETE ON agents.role_skill_bindings FROM aeip_app;
GRANT SELECT, INSERT ON agents.role_skill_bindings TO aeip_app;
