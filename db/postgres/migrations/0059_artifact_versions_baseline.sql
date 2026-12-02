-- 0059 artifact versions + release baselines (services/control-plane/platform/src/versions).
--
-- ---------------------------------------------------------------- section: artifact versions + release baseline
-- Design outputs of the harness (design-note@1 / ui-spec@1 / data-model@1, carried by `harness_completion` evidence) are
-- versioned per design key (<work item>:<schema>): a new version is recorded only when the canonical content hash changes,
-- and each version supersedes the previous one (version - 1). Every design evidence maps to exactly one version
-- (re-runs with identical content map to the existing version). A release baseline is an immutable snapshot of the
-- spec + architecture + design + release versions in force when the release was released, with its own content hash.
-- All tables are append-only for the application role (INSERT + SELECT; no UPDATE / DELETE) and tenant-isolated (RLS).

CREATE TABLE IF NOT EXISTS evidence.design_versions (
  tenant_id text NOT NULL,
  design_key text NOT NULL CHECK (design_key ~ '^[A-Za-z0-9_.:@-]{1,200}$'),
  version int NOT NULL CHECK (version >= 1),
  schema_ref text NOT NULL CHECK (schema_ref IN ('design-note@1','ui-spec@1','data-model@1')),
  project_id text,
  work_item_id text NOT NULL,
  task_id text NOT NULL,
  evidence_id text NOT NULL,                                   -- evidence that introduced this content
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  content_truncated boolean NOT NULL DEFAULT false,            -- hash taken over the (truncated) evidence summary text
  supersedes_version int CHECK ((version = 1 AND supersedes_version IS NULL) OR supersedes_version = version - 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, design_key, version),
  UNIQUE (tenant_id, design_key, content_hash));
CREATE INDEX IF NOT EXISTS design_versions_wi_idx ON evidence.design_versions (tenant_id, work_item_id, design_key, version DESC);

CREATE TABLE IF NOT EXISTS evidence.design_version_evidence (
  tenant_id text NOT NULL,
  evidence_id text NOT NULL,
  design_key text NOT NULL,
  version int NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, design_key, version) REFERENCES evidence.design_versions (tenant_id, design_key, version));

CREATE TABLE IF NOT EXISTS deploy.release_baselines (
  baseline_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  release_id text NOT NULL REFERENCES deploy.releases (release_id),
  project_id text NOT NULL,
  release_version text NOT NULL,
  release_revision int NOT NULL CHECK (release_revision >= 1),
  deployment_id text,                                          -- run whose success triggered the capture (null = manual)
  snapshot jsonb NOT NULL,                                     -- release-baseline@1
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  captured_by text NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, release_id, release_revision));
CREATE INDEX IF NOT EXISTS release_baselines_project_idx ON deploy.release_baselines (tenant_id, project_id, captured_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['evidence.design_versions','evidence.design_version_evidence','deploy.release_baselines'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
  END LOOP;
END $$;

-- append-only for the application role (the evidence schema's default privileges grant UPDATE / DELETE: take them back)
GRANT SELECT, INSERT ON evidence.design_versions, evidence.design_version_evidence, deploy.release_baselines TO aeip_app;
REVOKE UPDATE, DELETE, TRUNCATE ON evidence.design_versions, evidence.design_version_evidence, deploy.release_baselines FROM aeip_app;

CREATE OR REPLACE FUNCTION evidence.reject_version_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (versions and baselines are immutable)', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
DROP TRIGGER IF EXISTS design_versions_append_only ON evidence.design_versions;
CREATE TRIGGER design_versions_append_only BEFORE UPDATE OR DELETE ON evidence.design_versions FOR EACH ROW EXECUTE FUNCTION evidence.reject_version_mutation();
DROP TRIGGER IF EXISTS design_version_evidence_append_only ON evidence.design_version_evidence;
CREATE TRIGGER design_version_evidence_append_only BEFORE UPDATE OR DELETE ON evidence.design_version_evidence FOR EACH ROW EXECUTE FUNCTION evidence.reject_version_mutation();
DROP TRIGGER IF EXISTS release_baselines_append_only ON deploy.release_baselines;
CREATE TRIGGER release_baselines_append_only BEFORE UPDATE OR DELETE ON deploy.release_baselines FOR EACH ROW EXECUTE FUNCTION evidence.reject_version_mutation();
-- ---------------------------------------------------------------- end section: artifact versions + release baseline
