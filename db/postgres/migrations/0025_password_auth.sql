-- 0025 password sign-in (docs/modules/admin.md §Password sign-in), next to SSO and invitation links.
--   admin.password_credentials  one scrypt hash per user (`scrypt$<logN>$<r>$<p>$<salt>$<hash>`, never plaintext) +
--                               failed-attempt counter and lockout
--   admin.password_resets       single-use, expiring reset links issued by an admin (only sha256(secret) stored)
--   admin.auth_policies         per-tenant sign-in policy: password sign-in on/off, minimum length, lockout
--   admin.sessions.auth_method  += 'password'
-- Same tenancy model as 0022: tenant-scoped, RLS enabled AND forced.

CREATE TABLE IF NOT EXISTS admin.password_credentials (
  user_id text PRIMARY KEY REFERENCES admin.users ON DELETE CASCADE,
  tenant_id text NOT NULL,
  hash text NOT NULL CHECK (hash LIKE 'scrypt$%'),
  changed_at timestamptz NOT NULL DEFAULT now(),
  failed_attempts int NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  last_failed_at timestamptz,
  locked_until timestamptz);

CREATE TABLE IF NOT EXISTS admin.password_resets (
  reset_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  user_id text NOT NULL REFERENCES admin.users ON DELETE CASCADE,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at));
CREATE INDEX IF NOT EXISTS password_resets_user_idx ON admin.password_resets (tenant_id, user_id) WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS admin.auth_policies (
  tenant_id text PRIMARY KEY,
  password_login boolean NOT NULL DEFAULT true,
  min_password_length int NOT NULL DEFAULT 12 CHECK (min_password_length BETWEEN 8 AND 128),
  lockout_threshold int NOT NULL DEFAULT 5 CHECK (lockout_threshold BETWEEN 3 AND 50),
  lockout_sec int NOT NULL DEFAULT 900 CHECK (lockout_sec BETWEEN 60 AND 86400),
  version int NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['password_credentials', 'password_resets', 'auth_policies'] LOOP
    EXECUTE format('ALTER TABLE admin.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE admin.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON admin.%I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON admin.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON admin.%I TO aeip_app', t);
  END LOOP;
END $$;

-- sessions: allow the 'password' sign-in method (replace the inline CHECK of 0022, whatever its generated name)
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'admin.sessions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%auth_method%' LOOP
    EXECUTE format('ALTER TABLE admin.sessions DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE admin.sessions ADD CONSTRAINT sessions_auth_method_check CHECK (auth_method IN ('sso', 'invite', 'password'));
