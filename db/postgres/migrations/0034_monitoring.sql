-- 0034 monitoring: SDLC stage 8 (monitoring & maintenance of the DEPLOYED customer application) + feedback loop
-- (services/control-plane/platform/src/monitoring). Signals (alerts / metric samples / error events ingested from
-- Alertmanager, Sentry, generic JSON or the platform health poller), incidents deduplicated by fingerprint (with the
-- deterministic RCA proposal and the bug work item filed into the backlog), the incident timeline and project-scoped
-- ingest tokens for webhooks. Written to be re-runnable (IF NOT EXISTS).

CREATE SCHEMA IF NOT EXISTS monitoring;
GRANT USAGE ON SCHEMA monitoring TO aeip_app;

-- ---------------------------------------------------------------- monitoring.ingest_tokens
-- Webhook credentials (`msnmon.<tenant>.<token_id>.<secret>`): hash-only, pinned to a project (and optionally one environment).
CREATE TABLE IF NOT EXISTS monitoring.ingest_tokens (
  token_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  environment_id text,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz);
CREATE INDEX IF NOT EXISTS ingest_tokens_project_idx ON monitoring.ingest_tokens (tenant_id, project_id, created_at DESC);

-- ---------------------------------------------------------------- monitoring.incidents
CREATE TABLE IF NOT EXISTS monitoring.incidents (
  incident_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  environment_id text,
  release_id text,                                -- release running on the environment when detected
  deployment_id text,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  status text NOT NULL CHECK (status IN ('open','acknowledged','mitigated','resolved')),
  severity text NOT NULL CHECK (severity IN ('sev1','sev2','sev3','sev4')),
  classification text NOT NULL CHECK (classification IN ('availability','latency','error_rate','saturation','security','data')),
  source text NOT NULL CHECK (source IN ('alertmanager','sentry','generic','health_probe')),
  signal_count int NOT NULL DEFAULT 1 CHECK (signal_count >= 1),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  acknowledged_at timestamptz,
  acknowledged_by text,
  mitigated_at timestamptz,
  resolved_at timestamptz,
  resolved_by text,
  resolution text,
  rca jsonb,                                      -- {suspectedCause, evidence[], suspectedReleaseId, suspectedWorkItemIds, confidence, recommendedAction, ...}
  rollback_suggested boolean NOT NULL DEFAULT false,
  bug_work_item_id text,                          -- the backlog work item (kind incident) filed for this incident; claimed once
  revision int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
-- dedupe: at most one non-resolved incident per fingerprint (repeat signals update it; recurrence after resolve opens a new one)
CREATE UNIQUE INDEX IF NOT EXISTS incidents_open_fingerprint_uq ON monitoring.incidents (tenant_id, fingerprint) WHERE status <> 'resolved';
CREATE INDEX IF NOT EXISTS incidents_project_idx ON monitoring.incidents (tenant_id, project_id, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS incidents_env_idx ON monitoring.incidents (tenant_id, environment_id, last_seen_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS incidents_bug_uq ON monitoring.incidents (tenant_id, bug_work_item_id) WHERE bug_work_item_id IS NOT NULL;

-- ---------------------------------------------------------------- monitoring.signals (append-only)
CREATE TABLE IF NOT EXISTS monitoring.signals (
  signal_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  environment_id text,
  release_id text,
  deployment_id text,
  source text NOT NULL CHECK (source IN ('alertmanager','sentry','generic','health_probe')),
  kind text NOT NULL CHECK (kind IN ('metric','log','alert')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  value double precision,
  threshold double precision,
  severity text CHECK (severity IN ('sev1','sev2','sev3','sev4')),
  message text NOT NULL DEFAULT '',
  labels jsonb NOT NULL DEFAULT '{}'::jsonb,
  classification text NOT NULL CHECK (classification IN ('availability','latency','error_rate','saturation','security','data')),
  fingerprint text NOT NULL,
  resolved boolean NOT NULL DEFAULT false,
  anomalous boolean NOT NULL DEFAULT false,
  incident_id text REFERENCES monitoring.incidents,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS signals_metric_idx ON monitoring.signals (tenant_id, environment_id, name, observed_at DESC);
CREATE INDEX IF NOT EXISTS signals_incident_idx ON monitoring.signals (tenant_id, incident_id, observed_at DESC) WHERE incident_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS signals_project_idx ON monitoring.signals (tenant_id, project_id, observed_at DESC);

-- ---------------------------------------------------------------- monitoring.incident_events (timeline, append-only)
CREATE TABLE IF NOT EXISTS monitoring.incident_events (
  event_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  incident_id text NOT NULL REFERENCES monitoring.incidents,
  at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('opened','signal','status_changed','severity_changed','rca_proposed','bug_created','bug_failed','rollback_requested','note')),
  actor text NOT NULL,
  summary text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}'::jsonb);
CREATE INDEX IF NOT EXISTS incident_events_incident_idx ON monitoring.incident_events (tenant_id, incident_id, at);

-- ---------------------------------------------------------------- RLS (tenant isolation, forced for the owner too)
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ingest_tokens','incidents','signals','incident_events'] LOOP
    EXECUTE format('ALTER TABLE monitoring.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE monitoring.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'monitoring' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON monitoring.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    END IF;
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON monitoring.ingest_tokens, monitoring.incidents TO aeip_app;
-- signals and the timeline are append-only for the application role
GRANT SELECT, INSERT ON monitoring.signals, monitoring.incident_events TO aeip_app;
