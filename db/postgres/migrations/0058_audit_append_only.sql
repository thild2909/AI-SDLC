-- 0058 audit trail tamper-resistance (docs/03 §15.1, docs/08 §4, §11) + auto-remediation settings (§2, appended).
--
-- §1 audit trail
-- 0001 left aeip_app with UPDATE/DELETE on events.event_log (default privileges); the hash chain only DETECTED edits.
-- This makes the log append-only in the database itself:
--   * REVOKE UPDATE, DELETE, TRUNCATE on event_log (+ partitions), audit_exports, idempotency_keys from aeip_app;
--   * row triggers reject UPDATE/DELETE on event_log for every role (owner included) unless the session is in
--     an explicit, non-app maintenance mode (`SET LOCAL msn.audit_maintenance = 'on'` as the owner — never aeip_app);
--   * chain_heads: no DELETE; INSERT only at genesis; UPDATE only advances the head by exactly one entry to an
--     existing event row whose prev_hash is the old head (the only shape appendEventTx produces);
--   * audit_exports gains the chain head at export time, object-lock retention and verification status columns.

CREATE OR REPLACE FUNCTION events.audit_maintenance_mode() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('msn.audit_maintenance', true), '') = 'on' AND current_user <> 'aeip_app' $$;

CREATE OR REPLACE FUNCTION events.reject_event_log_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF events.audit_maintenance_mode() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  RAISE EXCEPTION 'events.% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;

CREATE OR REPLACE FUNCTION events.reject_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF events.audit_maintenance_mode() THEN RETURN NULL; END IF;
  RAISE EXCEPTION 'events.% is append-only (TRUNCATE rejected)', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;

-- Row triggers on the partitioned parent are cloned onto every existing and future partition.
DROP TRIGGER IF EXISTS event_log_append_only ON events.event_log;
CREATE TRIGGER event_log_append_only BEFORE UPDATE OR DELETE ON events.event_log
  FOR EACH ROW EXECUTE FUNCTION events.reject_event_log_mutation();
DROP TRIGGER IF EXISTS event_log_no_truncate ON events.event_log_default;
CREATE TRIGGER event_log_no_truncate BEFORE TRUNCATE ON events.event_log_default
  FOR EACH STATEMENT EXECUTE FUNCTION events.reject_truncate();

DROP TRIGGER IF EXISTS audit_exports_append_only ON events.audit_exports;
CREATE TRIGGER audit_exports_append_only BEFORE DELETE ON events.audit_exports
  FOR EACH ROW EXECUTE FUNCTION events.reject_event_log_mutation();

-- chain head: controlled advance only.
CREATE OR REPLACE FUNCTION events.guard_chain_head() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ev record;
BEGIN
  IF events.audit_maintenance_mode() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'events.chain_heads rows cannot be deleted' USING ERRCODE = '42501';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.last_seq <> 0 OR NEW.entry_count <> 0 OR NEW.last_hash <> repeat('0', 64) THEN
      RAISE EXCEPTION 'events.chain_heads may only be created at genesis' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF NEW.tenant_id <> OLD.tenant_id THEN
    RAISE EXCEPTION 'events.chain_heads.tenant_id is immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.entry_count <> OLD.entry_count + 1 OR NEW.last_seq <= OLD.last_seq THEN
    RAISE EXCEPTION 'events.chain_heads may only advance by one entry (count % -> %, seq % -> %)',
      OLD.entry_count, NEW.entry_count, OLD.last_seq, NEW.last_seq USING ERRCODE = '42501';
  END IF;
  SELECT prev_hash, entry_hash INTO ev FROM events.event_log WHERE tenant_id = NEW.tenant_id AND seq = NEW.last_seq LIMIT 1;
  IF NOT FOUND OR ev.entry_hash <> NEW.last_hash OR ev.prev_hash <> OLD.last_hash THEN
    RAISE EXCEPTION 'events.chain_heads advance does not match the appended event (seq %)', NEW.last_seq USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS chain_heads_guard ON events.chain_heads;
CREATE TRIGGER chain_heads_guard BEFORE INSERT OR UPDATE OR DELETE ON events.chain_heads
  FOR EACH ROW EXECUTE FUNCTION events.guard_chain_head();
DROP TRIGGER IF EXISTS chain_heads_no_truncate ON events.chain_heads;
CREATE TRIGGER chain_heads_no_truncate BEFORE TRUNCATE ON events.chain_heads
  FOR EACH STATEMENT EXECUTE FUNCTION events.reject_truncate();

-- Privileges (defence in depth on top of the triggers).
REVOKE UPDATE, DELETE, TRUNCATE ON events.event_log FROM aeip_app;
REVOKE UPDATE, DELETE, TRUNCATE ON events.event_log_default FROM aeip_app;
REVOKE DELETE, TRUNCATE ON events.chain_heads FROM aeip_app;
REVOKE UPDATE, DELETE, TRUNCATE ON events.idempotency_keys FROM aeip_app;
-- audit_exports: the exporter records verification results (UPDATE of the verify_* columns only).
REVOKE UPDATE, DELETE, TRUNCATE ON events.audit_exports FROM aeip_app;
DO $$ DECLARE p text; BEGIN
  FOR p IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class pc ON pc.oid = i.inhparent
           JOIN pg_namespace n ON n.oid = pc.relnamespace WHERE n.nspname = 'events' AND pc.relname = 'event_log' LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON events.%I FROM aeip_app', p);
    EXECUTE format('DROP TRIGGER IF EXISTS event_log_no_truncate ON events.%I', p);
    EXECUTE format('CREATE TRIGGER event_log_no_truncate BEFORE TRUNCATE ON events.%I FOR EACH STATEMENT EXECUTE FUNCTION events.reject_truncate()', p);
  END LOOP;
END $$;

-- Future monthly partitions: same RLS, no UPDATE/DELETE/TRUNCATE for the app role, truncate trigger.
CREATE OR REPLACE FUNCTION events.ensure_month_partition(p_month date) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  start_d date := date_trunc('month', p_month)::date;
  end_d date := (date_trunc('month', p_month) + interval '1 month')::date;
  part text := format('event_log_%s', to_char(start_d, 'YYYYMM'));
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'events' AND c.relname = part) THEN
    EXECUTE format('CREATE TABLE events.%I PARTITION OF events.event_log FOR VALUES FROM (%L) TO (%L)', part, start_d, end_d);
    EXECUTE format('ALTER TABLE events.%I ENABLE ROW LEVEL SECURITY', part);
    EXECUTE format('CREATE POLICY tenant_isolation ON events.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', part);
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON events.%I FROM aeip_app', part);
    EXECUTE format('CREATE TRIGGER event_log_no_truncate BEFORE TRUNCATE ON events.%I FOR EACH STATEMENT EXECUTE FUNCTION events.reject_truncate()', part);
  END IF;
  RETURN part;
END $$;
REVOKE ALL ON FUNCTION events.ensure_month_partition(date) FROM PUBLIC;

-- Audit export ledger: chain head at export time, object lock, verification.
ALTER TABLE events.audit_exports
  ADD COLUMN IF NOT EXISTS chain_head_hash text,
  ADD COLUMN IF NOT EXISTS chain_head_seq bigint,
  ADD COLUMN IF NOT EXISTS object_lock_mode text CHECK (object_lock_mode IS NULL OR object_lock_mode IN ('COMPLIANCE', 'GOVERNANCE', 'metadata')),
  ADD COLUMN IF NOT EXISTS retain_until timestamptz,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verify_status text CHECK (verify_status IS NULL OR verify_status IN ('ok', 'failed')),
  ADD COLUMN IF NOT EXISTS verify_detail text;
CREATE INDEX IF NOT EXISTS audit_exports_tenant_seq_idx ON events.audit_exports (tenant_id, to_seq DESC);
GRANT UPDATE (verified_at, verify_status, verify_detail) ON events.audit_exports TO aeip_app;

-- Ledger rows are immutable except for their verification columns.
CREATE OR REPLACE FUNCTION events.guard_audit_export_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF events.audit_maintenance_mode() THEN RETURN NEW; END IF;
  IF (NEW.export_id, NEW.tenant_id, NEW.from_seq, NEW.to_seq, NEW.entry_count, NEW.first_prev_hash, NEW.last_entry_hash, NEW.object_key,
      NEW.content_sha256, NEW.exported_at, NEW.chain_head_hash, NEW.chain_head_seq, NEW.object_lock_mode, NEW.retain_until)
     IS DISTINCT FROM
     (OLD.export_id, OLD.tenant_id, OLD.from_seq, OLD.to_seq, OLD.entry_count, OLD.first_prev_hash, OLD.last_entry_hash, OLD.object_key,
      OLD.content_sha256, OLD.exported_at, OLD.chain_head_hash, OLD.chain_head_seq, OLD.object_lock_mode, OLD.retain_until) THEN
    RAISE EXCEPTION 'events.audit_exports rows are immutable (only verification columns may change)' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS audit_exports_guard_update ON events.audit_exports;
CREATE TRIGGER audit_exports_guard_update BEFORE UPDATE ON events.audit_exports
  FOR EACH ROW EXECUTE FUNCTION events.guard_audit_export_update();

-- §2 auto-remediation (task 6)
-- Policy-gated automatic rollback of a release that the incident RCA links to with high confidence
-- (services/control-plane/platform/src/monitoring/remediation.ts). Opt-in per environment, default OFF:
--   remediation_settings  one row per environment (absent row = disabled); optimistic revision.
--   remediations          one row per incident that was acted on (requested → recovered | escalated | failed) or that
--                         qualified but was blocked (freeze / rate limit / PDP); never deleted (audit).
CREATE TABLE IF NOT EXISTS monitoring.remediation_settings (
  tenant_id text NOT NULL,
  environment_id text NOT NULL,
  project_id text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  min_confidence numeric(3,2) NOT NULL DEFAULT 0.80 CHECK (min_confidence >= 0.50 AND min_confidence <= 1.00),
  min_severity text NOT NULL DEFAULT 'sev2' CHECK (min_severity IN ('sev1','sev2','sev3','sev4')),
  max_per_window int NOT NULL DEFAULT 1 CHECK (max_per_window BETWEEN 1 AND 10),
  window_minutes int NOT NULL DEFAULT 60 CHECK (window_minutes BETWEEN 5 AND 1440),
  verify_minutes int NOT NULL DEFAULT 15 CHECK (verify_minutes BETWEEN 1 AND 240),
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, environment_id));
CREATE INDEX IF NOT EXISTS remediation_settings_enabled_idx ON monitoring.remediation_settings (tenant_id) WHERE enabled;

CREATE TABLE IF NOT EXISTS monitoring.remediations (
  remediation_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  environment_id text NOT NULL,
  incident_id text NOT NULL,
  release_id text NOT NULL,
  deployment_id text,
  workflow_id text,
  status text NOT NULL CHECK (status IN ('requested','recovered','escalated','failed','blocked')),
  confidence numeric(3,2) NOT NULL,
  severity text NOT NULL CHECK (severity IN ('sev1','sev2','sev3','sev4')),
  gates jsonb NOT NULL DEFAULT '[]',
  policy_decision_id text,
  policy_verdict text,
  reason text NOT NULL DEFAULT '',
  inbox_item_id text,
  requested_at timestamptz NOT NULL,
  verify_by timestamptz,
  finished_at timestamptz,
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  UNIQUE (tenant_id, incident_id));
CREATE INDEX IF NOT EXISTS remediations_env_idx ON monitoring.remediations (tenant_id, environment_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS remediations_pending_idx ON monitoring.remediations (tenant_id) WHERE status = 'requested';

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['remediation_settings','remediations'] LOOP
    EXECUTE format('ALTER TABLE monitoring.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE monitoring.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'monitoring' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON monitoring.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON monitoring.remediation_settings, monitoring.remediations TO aeip_app;
