-- 0037 product backlog (SDLC stages 1–2: requirement analysis, product planning).
--   * Hierarchy: work items get a backlog `level` (epic | feature | story) and an optional parent. Existing items are
--     stories. Only stories run the delivery lifecycle (orchestrator intake); epics / features are planning containers
--     whose status is rolled up from their descendants (platform src/backlog/). Allowed parents: feature → epic,
--     story → epic | feature, epic → none; same project (enforced by the platform, parent FK here).
--   * Business priority: MoSCoW (must | should | could | wont) + optional numeric value score.
--   * Requirement dependencies: work item → depends on work items (same project, acyclic: enforced by the platform).
--   * Requirement attachments: source documents (text, markdown, html, e-mail, meeting notes, PDF, Word…) stored in the
--     content-addressed blob store; extracted plain text kept here and appended (bounded, delimited as untrusted) to
--     the description the orchestrator receives at intake / rework.
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS level text NOT NULL DEFAULT 'story';
ALTER TABLE work.work_items ADD CONSTRAINT work_items_level_check CHECK (level IN ('epic','feature','story'));
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS parent_work_item_id text REFERENCES work.work_items (work_item_id);
ALTER TABLE work.work_items ADD CONSTRAINT work_items_parent_not_self CHECK (parent_work_item_id IS NULL OR parent_work_item_id <> work_item_id);
ALTER TABLE work.work_items ADD CONSTRAINT work_items_epic_root CHECK (level <> 'epic' OR parent_work_item_id IS NULL);
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS priority text;
ALTER TABLE work.work_items ADD CONSTRAINT work_items_priority_check CHECK (priority IS NULL OR priority IN ('must','should','could','wont'));
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS value_score numeric;
ALTER TABLE work.work_items ADD CONSTRAINT work_items_value_score_check CHECK (value_score IS NULL OR (value_score >= 0 AND value_score <= 1000));
CREATE INDEX IF NOT EXISTS work_items_parent_idx ON work.work_items (tenant_id, parent_work_item_id) WHERE parent_work_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_items_level_idx ON work.work_items (tenant_id, project_id, level);

CREATE TABLE work.work_item_deps (
  work_item_id text NOT NULL REFERENCES work.work_items ON DELETE CASCADE,
  depends_on text NOT NULL REFERENCES work.work_items ON DELETE CASCADE,
  tenant_id text NOT NULL,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (work_item_id, depends_on), CHECK (work_item_id <> depends_on));
CREATE INDEX work_item_deps_rev_idx ON work.work_item_deps (tenant_id, depends_on);
ALTER TABLE work.work_item_deps ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.work_item_deps USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE work.work_item_attachments (
  attachment_id text PRIMARY KEY, tenant_id text NOT NULL,
  work_item_id text NOT NULL REFERENCES work.work_items ON DELETE CASCADE,
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  content_type text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('document','email','meeting_notes','other')),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  blob_key text NOT NULL,
  text_extracted boolean NOT NULL DEFAULT false,
  text_source text CHECK (text_source IS NULL OR text_source IN ('platform','client')),
  extracted_text text,
  extracted_chars int NOT NULL DEFAULT 0,
  extraction_note text,
  uploaded_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (text_extracted = (extracted_text IS NOT NULL)));
CREATE INDEX work_item_attachments_wi_idx ON work.work_item_attachments (tenant_id, work_item_id, created_at);
ALTER TABLE work.work_item_attachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON work.work_item_attachments USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
