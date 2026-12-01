-- 0028 plugin marketplaces + skill usage (services/intelligence/ai msn_ai.agents.marketplace; console /plugins).
--   agents.marketplaces        external sources of skills / connectors a tenant registered: a GitHub repository in the
--                              Claude Code plugin-marketplace layout (.claude-plugin/marketplace.json, skills/*/SKILL.md,
--                              .mcp.json) or a plain skills repo. Repo metadata + the quality score are refreshed on sync.
--   agents.marketplace_items   what a sync found: skills (Markdown only, scripts are never imported) and connectors (remote
--                              MCP servers; stdio servers are listed but not importable), each with its own score, the
--                              criteria behind it, safety findings and what it was imported as.
--   agents.skill_usage         daily counters of skill use: `agent` = a skill reference routed into an agent context
--                              package (context build), `assistant` = a skill the user enabled in a Workspace turn.
-- Importing never activates anything: an imported skill is a draft version (four-eyes activation); an imported
-- connector is a disabled admin.integrations row created by the platform.
CREATE SCHEMA IF NOT EXISTS agents;

-- ---------------------------------------------------------------- agents.marketplaces
CREATE TABLE IF NOT EXISTS agents.marketplaces (
  tenant_id text NOT NULL,
  marketplace_id text NOT NULL CHECK (marketplace_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  source_url text NOT NULL CHECK (source_url ~ '^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  ref text NOT NULL DEFAULT '' CHECK (length(ref) <= 200),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  layout text NOT NULL DEFAULT 'unknown' CHECK (layout IN ('claude-marketplace','claude-plugin','skills-repo','unknown')),
  status text NOT NULL CHECK (status IN ('ok','error')),
  error text,
  commit_sha text,
  repo_meta jsonb NOT NULL DEFAULT '{}'::jsonb,        -- stars, forks, pushedAt, license, archived, defaultBranch, topics
  score int NOT NULL DEFAULT 0 CHECK (score BETWEEN 0 AND 100),
  criteria jsonb NOT NULL DEFAULT '[]'::jsonb,         -- [{id, label, points, max, detail}]
  added_by text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz,
  PRIMARY KEY (tenant_id, marketplace_id),
  UNIQUE (tenant_id, source_url, ref));
ALTER TABLE agents.marketplaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE agents.marketplaces FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON agents.marketplaces;
CREATE POLICY tenant_isolation ON agents.marketplaces USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON agents.marketplaces TO aeip_app;

-- ---------------------------------------------------------------- agents.marketplace_items
CREATE TABLE IF NOT EXISTS agents.marketplace_items (
  tenant_id text NOT NULL,
  marketplace_id text NOT NULL,
  item_id text NOT NULL CHECK (length(item_id) BETWEEN 1 AND 300),     -- "<kind>:<plugin>/<name>"
  kind text NOT NULL CHECK (kind IN ('skill','connector')),
  plugin text NOT NULL DEFAULT '',
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  path text NOT NULL DEFAULT '',
  content_sha text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '' CHECK (length(body) <= 20000),       -- skills: SKILL.md without front matter
  connector jsonb,                                                   -- connectors: {serverName, url, transport}
  importable boolean NOT NULL DEFAULT true,
  score int NOT NULL DEFAULT 0 CHECK (score BETWEEN 0 AND 100),
  criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  findings jsonb NOT NULL DEFAULT '[]'::jsonb,                       -- safety / format findings shown before import
  imported_as text,                                                  -- skill id or integration id
  imported_sha text,
  imported_by text,
  imported_at timestamptz,
  PRIMARY KEY (tenant_id, marketplace_id, item_id),
  FOREIGN KEY (tenant_id, marketplace_id) REFERENCES agents.marketplaces (tenant_id, marketplace_id) ON DELETE CASCADE);
ALTER TABLE agents.marketplace_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE agents.marketplace_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON agents.marketplace_items;
CREATE POLICY tenant_isolation ON agents.marketplace_items USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON agents.marketplace_items TO aeip_app;

-- ---------------------------------------------------------------- agents.skill_usage
CREATE TABLE IF NOT EXISTS agents.skill_usage (
  tenant_id text NOT NULL,
  skill_id text NOT NULL CHECK (length(skill_id) BETWEEN 1 AND 130),
  day date NOT NULL,
  source text NOT NULL CHECK (source IN ('agent','assistant')),
  role text NOT NULL DEFAULT '',
  uses int NOT NULL DEFAULT 0 CHECK (uses >= 0),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, skill_id, day, source, role));
CREATE INDEX IF NOT EXISTS skill_usage_day ON agents.skill_usage (tenant_id, day);
ALTER TABLE agents.skill_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE agents.skill_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON agents.skill_usage;
CREATE POLICY tenant_isolation ON agents.skill_usage USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
REVOKE DELETE ON agents.skill_usage FROM aeip_app;
GRANT SELECT, INSERT, UPDATE ON agents.skill_usage TO aeip_app;

-- connector usage ("Most used") reads tools.invocations by backend: index for the 30-day per-tenant aggregate
CREATE INDEX IF NOT EXISTS invocations_tenant_backend_created ON tools.invocations (tenant_id, created_at, backend);
