-- 0000 foundation: extensions, application role, module schemas, default privileges, tenant helper.
-- Every tenant-scoped table MUST:  (1) have tenant_id text NOT NULL
--   (2) ALTER TABLE ... ENABLE ROW LEVEL SECURITY
--   (3) CREATE POLICY tenant_isolation ON <t> USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
CREATE EXTENSION IF NOT EXISTS vector;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aeip_app') THEN
    CREATE ROLE aeip_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS work;
CREATE SCHEMA IF NOT EXISTS events;
CREATE SCHEMA IF NOT EXISTS exec;
CREATE SCHEMA IF NOT EXISTS evidence;
CREATE SCHEMA IF NOT EXISTS memory;
CREATE SCHEMA IF NOT EXISTS kg;
CREATE SCHEMA IF NOT EXISTS policy;
CREATE SCHEMA IF NOT EXISTS tools;

DO $$ DECLARE s text; BEGIN
  FOREACH s IN ARRAY ARRAY['core','work','events','exec','evidence','memory','kg','policy','tools'] LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO aeip_app', s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app', s);
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO aeip_app', s);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO aeip_app;

CREATE OR REPLACE FUNCTION public.aeip_tenant() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.tenant_id', true), '') $$;
GRANT EXECUTE ON FUNCTION public.aeip_tenant() TO aeip_app;

-- core tenancy (docs/08 §2)
CREATE TABLE core.tenants (
  tenant_id text PRIMARY KEY, name text NOT NULL,
  cell text NOT NULL DEFAULT 'pooled-1', data_residency text,
  zdr_required boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','offboarding')),
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE core.tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.tenants USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE core.projects (
  project_id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES core.tenants,
  name text NOT NULL, policy_profile text NOT NULL DEFAULT 'standard',
  default_risk_floor text NOT NULL DEFAULT 'T1',
  status text NOT NULL DEFAULT 'active', created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE core.projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.projects USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE core.repositories (
  repo_id text PRIMARY KEY, tenant_id text NOT NULL, project_id text NOT NULL REFERENCES core.projects,
  provider text NOT NULL CHECK (provider IN ('github','gitlab','bitbucket','azure','local')),
  external_ref text NOT NULL, default_branch text NOT NULL DEFAULT 'main', app_installation_ref text,
  UNIQUE (tenant_id, provider, external_ref));
ALTER TABLE core.repositories ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.repositories USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE core.principals (
  principal_id text PRIMARY KEY, tenant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('human','agent','service')),
  display_name text, external_subject text, roles text[] NOT NULL DEFAULT '{}');
ALTER TABLE core.principals ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.principals USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
