-- 0031 login directory: e-mail → tenant lookup so the console can sign in with just e-mail + password
-- (no "organization / tenant id" field). admin.users is RLS-forced, so a cross-tenant lookup needs its own table.
--   admin.login_directory   (email, tenant_id) of every human user that has an e-mail. NOT tenant-scoped,
--                           NOT granted to aeip_app: only the owner connection (Db.system) reads it, and only the
--                           password sign-in path does. It holds no credential or status: the candidate tenants are
--                           then checked one by one under withTenant (RLS) by PasswordService.loginByEmail.
-- Maintained by a SECURITY DEFINER trigger on admin.users (runs as the owner, so it works under SET ROLE aeip_app).

CREATE TABLE IF NOT EXISTS admin.login_directory (
  email text NOT NULL CHECK (email = lower(email)),
  tenant_id text NOT NULL,
  PRIMARY KEY (email, tenant_id));
REVOKE ALL ON admin.login_directory FROM aeip_app;

CREATE OR REPLACE FUNCTION admin.sync_login_directory() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, admin AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.email IS NOT NULL THEN
    DELETE FROM admin.login_directory d WHERE d.email = OLD.email AND d.tenant_id = OLD.tenant_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.email IS NOT NULL AND NEW.kind = 'human' THEN
    INSERT INTO admin.login_directory (email, tenant_id) VALUES (NEW.email, NEW.tenant_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION admin.sync_login_directory() FROM PUBLIC;

DROP TRIGGER IF EXISTS users_login_directory ON admin.users;
CREATE TRIGGER users_login_directory AFTER INSERT OR DELETE OR UPDATE OF email, tenant_id, kind ON admin.users
  FOR EACH ROW EXECUTE FUNCTION admin.sync_login_directory();

-- backfill: admin.users is FORCE RLS (even the owner is filtered), so lift FORCE just for this statement
ALTER TABLE admin.users NO FORCE ROW LEVEL SECURITY;
INSERT INTO admin.login_directory (email, tenant_id)
  SELECT u.email, u.tenant_id FROM admin.users u WHERE u.email IS NOT NULL AND u.kind = 'human'
  ON CONFLICT DO NOTHING;
ALTER TABLE admin.users FORCE ROW LEVEL SECURITY;
