-- 0061 SDLC deliverables as records (docs/superpowers/plans/2026-12-02-sdlc-deliverables.md, platform src/deliverables).
--   work.deliverables: one row per (tenant, work item, source kind, version) holding the FULL structured source a
--   catalog deliverable is derived from:
--     * orchestrator `deliverable.recorded` events (discovery_brief | spec | plan | prd), every tier, every version;
--       a later event for the same version moves the status forward (draft → in_review → approved), never back;
--     * harness `harness_completion` evidence design / role outputs captured BEFORE the 2000-char evidence summary cut
--       (design-note | ui-spec | data-model | test-plan | security-report | test-report | review-verdict | change-plan |
--       api-spec): versioned per (work item, kind) by content hash (re-recording identical content is a no-op).
--   The 32 catalog deliverables (BR/FR/NFR, PRD, ERD, wireframes, prototype, QA sign-off, release notes …) are rendered
--   on read (platform deliverables/derive.ts); steps 5–7 come from existing platform data. Tenant-isolated (RLS);
--   rows are never deleted by the application role.
CREATE TABLE IF NOT EXISTS work.deliverables (
  tenant_id text NOT NULL,
  work_item_id text NOT NULL REFERENCES work.work_items (work_item_id),
  project_id text,
  kind text NOT NULL CHECK (kind IN ('discovery_brief','spec','plan','prd','design-note','ui-spec','data-model','test-plan',
    'security-report','test-report','review-verdict','change-plan','api-spec')),
  version int NOT NULL CHECK (version >= 0),
  status text NOT NULL CHECK (status IN ('draft','in_review','approved','superseded','recorded')),
  produced_by text NOT NULL CHECK (length(produced_by) BETWEEN 1 AND 128),
  task_id text,
  evidence_id text,
  data jsonb NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, work_item_id, kind, version));
CREATE INDEX IF NOT EXISTS deliverables_hash_idx ON work.deliverables (tenant_id, work_item_id, kind, content_hash);
CREATE INDEX IF NOT EXISTS deliverables_evidence_idx ON work.deliverables (tenant_id, evidence_id) WHERE evidence_id IS NOT NULL;
ALTER TABLE work.deliverables ENABLE ROW LEVEL SECURITY;
ALTER TABLE work.deliverables FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON work.deliverables;
CREATE POLICY tenant_isolation ON work.deliverables USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE ON work.deliverables TO aeip_app;
REVOKE DELETE ON work.deliverables FROM aeip_app;
