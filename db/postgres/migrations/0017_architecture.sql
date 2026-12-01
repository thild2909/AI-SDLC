-- 0017 architecture: Architecture & Diagrams module (services/control-plane/platform/src/architecture, docs/modules/architecture.md).
-- Per project: architecture documents with IMMUTABLE, content-hashed versions; each version holds diagrams (typed JSON
-- model + rendered Mermaid); ADRs with a status lifecycle, supersedes links and work-item links; component → code links.
-- Immutability is enforced by privileges: the app role may only INSERT versions/diagrams and may UPDATE only the
-- approval columns of a version (status, approval_id, decided_*), never its content.

CREATE SCHEMA IF NOT EXISTS arch;
GRANT USAGE ON SCHEMA arch TO aeip_app;

-- ---------------------------------------------------------------- documents
CREATE TABLE IF NOT EXISTS arch.documents (
  document_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  description text NOT NULL DEFAULT '',
  risk_tier text NOT NULL DEFAULT 'T1' CHECK (risk_tier IN ('T0','T1','T2','T3','T4')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  current_version int NOT NULL DEFAULT 0 CHECK (current_version >= 0),   -- latest version in force (0 = none yet)
  latest_version int NOT NULL DEFAULT 0 CHECK (latest_version >= 0),     -- highest version number ever saved
  work_item_id text,                                                     -- origin work item (drafted from), if any
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS documents_project_idx ON arch.documents (tenant_id, project_id, updated_at DESC);

-- ---------------------------------------------------------------- versions (immutable content)
CREATE TABLE IF NOT EXISTS arch.document_versions (
  tenant_id text NOT NULL,
  document_id text NOT NULL REFERENCES arch.documents (document_id),
  version int NOT NULL CHECK (version >= 1),
  parent_version int,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  summary text NOT NULL DEFAULT '',
  message text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','repo','agent')),
  generator text,
  work_item_id text,                                  -- the work item whose design change this version records
  status text NOT NULL CHECK (status IN ('current','superseded','pending_approval','rejected')),
  approval_id text,
  decided_by text,
  decided_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, version));
CREATE INDEX IF NOT EXISTS document_versions_wi_idx ON arch.document_versions (tenant_id, work_item_id) WHERE work_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS document_versions_approval_idx ON arch.document_versions (tenant_id, approval_id) WHERE approval_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS arch.diagrams (
  tenant_id text NOT NULL,
  document_id text NOT NULL,
  version int NOT NULL,
  diagram_key text NOT NULL CHECK (diagram_key ~ '^[A-Za-z0-9_.:-]{1,120}$'),
  kind text NOT NULL CHECK (kind IN ('c4_context','c4_container','c4_component','sequence','dataflow','erd','api','deployment')),
  title text NOT NULL,
  model jsonb NOT NULL,
  mermaid text NOT NULL,
  model_hash text NOT NULL CHECK (model_hash ~ '^[0-9a-f]{64}$'),
  sources text[] NOT NULL DEFAULT '{}',
  position int NOT NULL DEFAULT 0,
  PRIMARY KEY (document_id, version, diagram_key),
  FOREIGN KEY (document_id, version) REFERENCES arch.document_versions (document_id, version));

-- ---------------------------------------------------------------- ADRs
CREATE TABLE IF NOT EXISTS arch.adrs (
  adr_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  number int NOT NULL CHECK (number >= 1),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','superseded','deprecated')),
  context text NOT NULL DEFAULT '',
  options jsonb NOT NULL DEFAULT '[]',
  decision text NOT NULL DEFAULT '',
  consequences text NOT NULL DEFAULT '',
  supersedes_adr_id text REFERENCES arch.adrs (adr_id),
  superseded_by_adr_id text REFERENCES arch.adrs (adr_id),
  document_id text REFERENCES arch.documents (document_id),
  revision int NOT NULL DEFAULT 1 CHECK (revision >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  pending_approval_id text,
  last_decision jsonb,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','agent')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  decided_by text,
  decided_at timestamptz,
  UNIQUE (tenant_id, project_id, number),
  CHECK (supersedes_adr_id IS NULL OR supersedes_adr_id <> adr_id));
CREATE INDEX IF NOT EXISTS adrs_project_idx ON arch.adrs (tenant_id, project_id, number);
CREATE INDEX IF NOT EXISTS adrs_approval_idx ON arch.adrs (tenant_id, pending_approval_id) WHERE pending_approval_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS arch.adr_work_items (
  tenant_id text NOT NULL,
  adr_id text NOT NULL REFERENCES arch.adrs (adr_id),
  work_item_id text NOT NULL,
  linked_by text NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (adr_id, work_item_id));
CREATE INDEX IF NOT EXISTS adr_work_items_wi_idx ON arch.adr_work_items (tenant_id, work_item_id);

-- ---------------------------------------------------------------- component → code links
CREATE TABLE IF NOT EXISTS arch.component_links (
  link_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  component_key text NOT NULL CHECK (length(component_key) BETWEEN 1 AND 200),
  repo text NOT NULL CHECK (length(repo) BETWEEN 1 AND 300),
  paths text[] NOT NULL DEFAULT '{}',
  owners text[] NOT NULL DEFAULT '{}',
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','extractor','kg','agent')),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id, component_key, repo));

-- ---------------------------------------------------------------- RLS (tenant isolation, also for the table owner)
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['documents','document_versions','diagrams','adrs','adr_work_items','component_links'] LOOP
    EXECUTE format('ALTER TABLE arch.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE arch.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'arch' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON arch.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- privileges (immutability by grant)
GRANT SELECT, INSERT, UPDATE ON arch.documents, arch.adrs TO aeip_app;
GRANT SELECT, INSERT ON arch.document_versions, arch.diagrams TO aeip_app;
GRANT UPDATE (status, approval_id, decided_by, decided_at) ON arch.document_versions TO aeip_app;
GRANT SELECT, INSERT, DELETE ON arch.adr_work_items TO aeip_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON arch.component_links TO aeip_app;
