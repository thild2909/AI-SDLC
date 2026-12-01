-- 0022 admin (platform src/admin, docs/modules/admin.md): identity & access administration per tenant.
--   admin.users             users + service accounts (invited → active → deactivated), profile
--   admin.invitations       single-use expiring invitation tokens (sha-256 hash only)
--   admin.teams / admin.team_members
--   admin.role_bindings     role (viewer|member|lead|approver|admin|auditor) → user|team, tenant-wide or per project
--   admin.sessions          server-side console sessions (max age, idle timeout, revocation; token hash only)
--   admin.api_tokens        API tokens / service-account credentials (shown once; hash only; scopes; expiry; last used)
--   admin.secrets           envelope-encrypted secrets (AES-256-GCM DEK wrapped by a KEK from env) — never plaintext
--   admin.sso_configs       OIDC provider + claims mapping + session policy per tenant
--   admin.oidc_login_states authorization-code + PKCE login attempts (state hash, nonce, encrypted verifier; single use)
--   admin.integrations      registry of git/CI/tracker/chat/MCP integrations (config JSON + secret reference + health)
--   admin.audit_log         append-only admin audit trail (each row references its hash-chained event)
-- Every table is tenant-scoped with the standard RLS policy (tenant_id = aeip_tenant()), RLS enabled AND forced.

CREATE SCHEMA IF NOT EXISTS admin;
GRANT USAGE ON SCHEMA admin TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA admin GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA admin GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO aeip_app;

CREATE TABLE IF NOT EXISTS admin.users (
  user_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  kind text NOT NULL DEFAULT 'human' CHECK (kind IN ('human', 'service_account')),
  email text CHECK (email IS NULL OR email = lower(email)),
  display_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('invited', 'active', 'deactivated')),
  subject text,                                   -- IdP `sub` (SSO) or dev-token principal id
  idp text CHECK (idp IS NULL OR idp IN ('oidc', 'dev', 'invite')),
  profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  deactivated_at timestamptz,
  last_login_at timestamptz,
  CHECK (kind = 'service_account' OR email IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON admin.users (tenant_id, email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_subject_uq ON admin.users (tenant_id, subject) WHERE subject IS NOT NULL;

CREATE TABLE IF NOT EXISTS admin.invitations (
  invitation_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  user_id text NOT NULL REFERENCES admin.users ON DELETE CASCADE,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz,
  revoked_at timestamptz);
CREATE INDEX IF NOT EXISTS invitations_user_idx ON admin.invitations (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS admin.teams (
  team_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name));

CREATE TABLE IF NOT EXISTS admin.team_members (
  tenant_id text NOT NULL,
  team_id text NOT NULL REFERENCES admin.teams ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES admin.users ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'sso')),
  added_by text NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id));
CREATE INDEX IF NOT EXISTS team_members_user_idx ON admin.team_members (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS admin.role_bindings (
  binding_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('user', 'team')),
  subject_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'member', 'lead', 'approver', 'admin', 'auditor')),
  project_id text,                                -- NULL = tenant-wide
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'sso', 'bootstrap')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS role_bindings_uq ON admin.role_bindings (tenant_id, subject_kind, subject_id, role, coalesce(project_id, '*'));
CREATE INDEX IF NOT EXISTS role_bindings_subject_idx ON admin.role_bindings (tenant_id, subject_kind, subject_id);

CREATE TABLE IF NOT EXISTS admin.sessions (
  session_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  user_id text NOT NULL REFERENCES admin.users ON DELETE CASCADE,
  token_hash text NOT NULL,
  auth_method text NOT NULL CHECK (auth_method IN ('sso', 'invite')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  idle_timeout_sec int NOT NULL CHECK (idle_timeout_sec > 0),
  revoked_at timestamptz,
  revoked_reason text,
  user_agent text,
  CHECK (expires_at > created_at));
CREATE INDEX IF NOT EXISTS sessions_user_idx ON admin.sessions (tenant_id, user_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS admin.api_tokens (
  token_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  name text NOT NULL,
  owner_user_id text NOT NULL REFERENCES admin.users ON DELETE CASCADE,
  scopes text[] NOT NULL CHECK (cardinality(scopes) > 0),
  token_hash text NOT NULL,
  display_prefix text NOT NULL,
  expires_at timestamptz,
  last_used_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text);
CREATE INDEX IF NOT EXISTS api_tokens_owner_idx ON admin.api_tokens (tenant_id, owner_user_id);

CREATE TABLE IF NOT EXISTS admin.secrets (
  secret_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  purpose text NOT NULL,                          -- e.g. integration:<id>, sso:client_secret
  kek_id text NOT NULL,
  envelope jsonb NOT NULL,                        -- {v, alg, kid, wrappedDek, dekIv, dekTag, iv, tag, ct} (base64url)
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  rotated_at timestamptz);

CREATE TABLE IF NOT EXISTS admin.sso_configs (
  tenant_id text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  issuer text NOT NULL,
  client_id text NOT NULL,
  client_secret_ref text REFERENCES admin.secrets ON DELETE SET NULL,
  scopes text[] NOT NULL DEFAULT ARRAY['openid', 'email', 'profile'],
  redirect_uris text[] NOT NULL DEFAULT '{}',
  claims_mapping jsonb NOT NULL,
  session_policy jsonb NOT NULL,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_test_at timestamptz,
  last_test_ok boolean,
  last_test_detail jsonb,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS admin.oidc_login_states (
  state_hash text PRIMARY KEY,
  tenant_id text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('login', 'test')),
  nonce text NOT NULL,
  verifier_envelope jsonb NOT NULL,
  redirect_uri text NOT NULL,
  return_to text,
  invitation_id text,
  requested_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz);

CREATE TABLE IF NOT EXISTS admin.integrations (
  integration_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('github_app', 'gitlab', 'github_actions', 'jira', 'slack_webhook', 'mcp_server')),
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  config jsonb NOT NULL,
  secret_ref text REFERENCES admin.secrets ON DELETE SET NULL,
  health_status text NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown', 'healthy', 'unhealthy')),
  health_detail text,
  health_latency_ms int,
  health_checked_at timestamptz,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name));
CREATE INDEX IF NOT EXISTS integrations_enabled_idx ON admin.integrations (tenant_id, kind) WHERE enabled;

CREATE TABLE IF NOT EXISTS admin.audit_log (
  audit_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  target_kind text NOT NULL,
  target_id text NOT NULL,
  event_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb);
CREATE INDEX IF NOT EXISTS audit_log_at_idx ON admin.audit_log (tenant_id, at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['users','invitations','teams','team_members','role_bindings','sessions','api_tokens','secrets','sso_configs','oidc_login_states','integrations','audit_log'] LOOP
    EXECUTE format('ALTER TABLE admin.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE admin.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON admin.%I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON admin.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON admin.%I TO aeip_app', t);
  END LOOP;
END $$;
-- the audit trail is append-only for the application role
REVOKE UPDATE, DELETE ON admin.audit_log FROM aeip_app;
