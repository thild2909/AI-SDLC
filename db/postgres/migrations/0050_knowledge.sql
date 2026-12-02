-- 0050 Knowledge Infrastructure (docs/modules/knowledge.md): 5 knowledge bases × 12 SDLC knowledge domains.
--
-- The existing stores stay the source of truth for what they already own (memory.* = agent memory / learning,
-- kg.* = graph, arch.* = architecture docs + ADRs, work.* = specs / requirements, agents.* = skills, policy.* = harness
-- policy settings). This migration adds what was missing:
--   * knowledge.domains            the 12 SDLC knowledge domains (platform-wide catalogue, read-only for tenants)
--   * knowledge.role_domain_access least-privilege matrix: which agent role may read / write which domain
--                                  ('global_msn' rows = platform default; a tenant row overrides the default for a role)
--   * knowledge.items / item_versions
--                                  first-class knowledge artifacts the platform had no home for: business model /
--                                  process / rules, product vision / PRD, UX flow / wireframe / design system, coding
--                                  standards / approved tech stack / license policy, ERD / data dictionary, test plan /
--                                  test case, security policy / compliance control, runbook, architecture constraints.
--                                  Versions are immutable documents; the item row only tracks status + current version.
--   * knowledge.relations          typed relations between knowledge refs (ki:/kg:/mem:/wi:/adr:/spec:) — traversed with
--                                  recursive CTEs (no graph database, ADR-003)
--   * knowledge.sources / chunks   document ingestion (PDF / DOCX / Markdown / text …): original bytes in the S3 blob
--                                  store, extracted text chunked + embedded (pgvector) + full-text indexed
--   * knowledge.code_chunks        persistent code-search index (was in-process memory only)
--   * knowledge.catalog            one view over all 5 knowledge bases (security_invoker: RLS of every source applies)
--   * sdlc_domain columns          on memory.memory_units and kg.nodes (nullable: classification is additive)
--   * policy.bundle_settings_history   append-only history of the (overwritten) policy bundle settings
--   * memory.learning_effectiveness    per-memory before/after usage outcome (learning evaluation)
-- Embedding columns are vector(256) to match memory.memory_units (msn_ai settings.embedding_dim).

CREATE SCHEMA IF NOT EXISTS knowledge;
GRANT USAGE ON SCHEMA knowledge TO aeip_app;

-- ---------------------------------------------------------------- domains (platform catalogue)
CREATE TABLE IF NOT EXISTS knowledge.domains (
  domain_id text PRIMARY KEY CHECK (domain_id ~ '^[a-z][a-z_]*$'),
  stage_no int NOT NULL CHECK (stage_no BETWEEN 0 AND 7),        -- 0 = cross-SDLC
  stage text NOT NULL,
  title text NOT NULL,
  description text NOT NULL,
  examples text[] NOT NULL DEFAULT '{}',
  position int NOT NULL);
INSERT INTO knowledge.domains (domain_id, stage_no, stage, title, description, examples, position) VALUES
  ('business',     1, 'requirement',  'Business Knowledge',     'Business model, business rules and processes',          '{business_model,business_process,business_rule}', 1),
  ('requirement',  1, 'requirement',  'Requirement Knowledge',  'Functional / non-functional / user requirements and acceptance criteria', '{fr,nfr,user_requirement,acceptance_criteria}', 2),
  ('product',      2, 'product',      'Product Knowledge',      'Vision, PRD, epics, features and stories',              '{product_vision,prd,epic,feature,story}', 3),
  ('architecture', 3, 'architecture', 'Architecture Knowledge', 'System design, ADRs, components and API design',        '{system_design,adr,component,api_design}', 4),
  ('design',       3, 'architecture', 'Design Knowledge',       'UX flows, wireframes and the design system',            '{ux_flow,wireframe,design_system}', 5),
  ('technical',    3, 'architecture', 'Technical Knowledge',    'Frameworks, libraries, coding standards, approved stack', '{coding_standard,tech_stack,license_policy}', 6),
  ('codebase',     4, 'development',  'Codebase Knowledge',     'Repositories, modules, dependencies and source code',   '{repository,module,dependency,source_code}', 7),
  ('data',         4, 'development',  'Data Knowledge',         'ERD, schemas and the data dictionary',                  '{erd,schema,data_dictionary}', 8),
  ('testing',      5, 'testing',      'Testing Knowledge',      'Test plans, test cases and test results',               '{test_plan,test_case,test_result}', 9),
  ('security',     6, 'security',     'Security Knowledge',     'Security policy, RBAC, vulnerabilities and compliance', '{security_policy,compliance_control,vulnerability}', 10),
  ('devops',       7, 'deployment',   'DevOps Knowledge',       'Infrastructure, CI/CD, environments and releases',      '{infrastructure,pipeline,release}', 11),
  ('operational',  7, 'deployment',   'Operational Knowledge',  'Logs, incidents, metrics, monitoring and feedback',     '{incident,runbook,metric,feedback}', 12)
ON CONFLICT (domain_id) DO NOTHING;
GRANT SELECT ON knowledge.domains TO aeip_app;

-- ---------------------------------------------------------------- role × domain access (least privilege)
CREATE TABLE IF NOT EXISTS knowledge.role_domain_access (
  tenant_id text NOT NULL DEFAULT 'global_msn',
  role text NOT NULL CHECK (role ~ '^[a-z][a-z_]*$'),
  domain_id text NOT NULL REFERENCES knowledge.domains (domain_id),
  access text NOT NULL CHECK (access IN ('read','write')),          -- write implies read
  updated_by text NOT NULL DEFAULT 'system',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, role, domain_id));
ALTER TABLE knowledge.role_domain_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.role_domain_access FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge.role_domain_access
  USING (tenant_id = aeip_tenant() OR tenant_id = 'global_msn') WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge.role_domain_access TO aeip_app;

-- platform default matrix (the system bypasses RLS here: migrations run as the owner)
ALTER TABLE knowledge.role_domain_access NO FORCE ROW LEVEL SECURITY;
INSERT INTO knowledge.role_domain_access (tenant_id, role, domain_id, access)
SELECT 'global_msn', m.role, d.domain_id, CASE WHEN d.domain_id = ANY (m.writes) THEN 'write' ELSE 'read' END
FROM (VALUES
  ('product',      '{business,requirement,product}'::text[],                                  '{product}'::text[]),
  ('ba',           '{business,requirement,product}'::text[],                                  '{business,requirement}'::text[]),
  ('architect',    '{requirement,product,architecture,technical,security,data}'::text[],      '{architecture,technical}'::text[]),
  ('planner',      '{requirement,product,architecture}'::text[],                              '{}'::text[]),
  ('estimator',    '{requirement,product,architecture}'::text[],                              '{}'::text[]),
  ('designer',     '{business,product,requirement,design,technical}'::text[],                 '{design}'::text[]),
  ('database',     '{business,architecture,technical,data}'::text[],                          '{data}'::text[]),
  ('frontend',     '{product,requirement,design,architecture,technical,codebase}'::text[],    '{codebase}'::text[]),
  ('backend',      '{requirement,architecture,technical,codebase,data,security}'::text[],     '{codebase}'::text[]),
  ('developer',    '{requirement,architecture,design,technical,codebase,data}'::text[],       '{codebase}'::text[]),
  ('ai_engineer',  '{requirement,architecture,technical,codebase,data}'::text[],              '{codebase}'::text[]),
  ('integration',  '{requirement,architecture,technical,codebase,security}'::text[],          '{codebase}'::text[]),
  ('test_planner', '{requirement,product,testing}'::text[],                                   '{testing}'::text[]),
  ('qa',           '{requirement,product,testing,codebase,security}'::text[],                 '{testing}'::text[]),
  ('verifier',     '{requirement,testing,codebase}'::text[],                                  '{}'::text[]),
  ('reviewer',     '{architecture,technical,codebase,security,testing}'::text[],              '{}'::text[]),
  ('security',     '{architecture,technical,codebase,security,devops}'::text[],               '{security}'::text[]),
  ('compliance',   '{requirement,architecture,data,security}'::text[],                        '{security}'::text[]),
  ('devops',       '{architecture,technical,devops,operational}'::text[],                     '{devops}'::text[]),
  ('release',      '{testing,devops,operational}'::text[],                                    '{devops}'::text[]),
  ('monitoring',   '{architecture,devops,operational}'::text[],                               '{operational}'::text[]),
  ('docs',         '{product,requirement,architecture,technical}'::text[],                    '{}'::text[]),
  ('supervisor',   '{requirement,architecture,testing,security}'::text[],                     '{}'::text[]),
  ('orchestrator', '{business,requirement,product}'::text[],                                  '{}'::text[])
) AS m(role, reads, writes)
JOIN knowledge.domains d ON d.domain_id = ANY (m.reads || m.writes)
ON CONFLICT DO NOTHING;
ALTER TABLE knowledge.role_domain_access FORCE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------- knowledge items + immutable versions
CREATE TABLE IF NOT EXISTS knowledge.items (
  tenant_id text NOT NULL,
  item_id text NOT NULL,
  project_id text,                                                   -- NULL = organization scope
  kb text NOT NULL CHECK (kb IN ('organization','project','agent','harness','learning')),
  sdlc_domain text NOT NULL REFERENCES knowledge.domains (domain_id),
  item_type text NOT NULL CHECK (item_type IN (
    'business_model','business_process','business_rule',
    'product_vision','prd',
    'ux_flow','wireframe','design_system',
    'coding_standard','tech_stack','license_policy','technical_decision',
    'architecture_constraint','system_design','api_design',
    'erd','data_dictionary',
    'test_plan','test_case',
    'security_policy','compliance_control',
    'runbook','operational_note',
    'project_constraint','document')),
  item_key text NOT NULL CHECK (length(item_key) BETWEEN 1 AND 120),  -- stable human key (e.g. PRD, TC-001)
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','proposed','approved','superseded','retired')),
  current_version int NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  approved_version int CHECK (approved_version IS NULL OR approved_version <= current_version),
  access_roles text[] NOT NULL DEFAULT '{}',                          -- extra restriction on top of the domain matrix
  classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','internal','confidential','restricted')),
  tags text[] NOT NULL DEFAULT '{}',
  source_ref text,                                                     -- origin (spec:…, adr:…, attachment:…, event:…)
  created_by text NOT NULL,
  approved_by text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, item_id),
  CHECK ((kb = 'organization') = (project_id IS NULL)),
  CHECK (status <> 'approved' OR (approved_by IS NOT NULL AND approved_version IS NOT NULL)));
CREATE UNIQUE INDEX IF NOT EXISTS items_key_uq ON knowledge.items (tenant_id, COALESCE(project_id, ''), item_type, item_key);
CREATE INDEX IF NOT EXISTS items_domain_idx ON knowledge.items (tenant_id, project_id, sdlc_domain, status);
CREATE INDEX IF NOT EXISTS items_kb_idx ON knowledge.items (tenant_id, kb, status);

CREATE TABLE IF NOT EXISTS knowledge.item_versions (
  tenant_id text NOT NULL,
  item_id text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  content jsonb NOT NULL DEFAULT '{}',                                 -- typed body (validated per item_type in code)
  body text NOT NULL DEFAULT '',                                       -- rendered text used for retrieval / context
  blob_sha256 text CHECK (blob_sha256 IS NULL OR blob_sha256 ~ '^[0-9a-f]{64}$'),
  content_type text,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  change_note text NOT NULL DEFAULT '',
  source_event text,                                                   -- stage gate that produced it (event id)
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, item_id, version),
  FOREIGN KEY (tenant_id, item_id) REFERENCES knowledge.items (tenant_id, item_id));

-- ---------------------------------------------------------------- relations (recursive CTE traversal)
CREATE TABLE IF NOT EXISTS knowledge.relations (
  tenant_id text NOT NULL,
  from_ref text NOT NULL CHECK (from_ref ~ '^[a-z]+:.+$'),
  to_ref text NOT NULL CHECK (to_ref ~ '^[a-z]+:.+$'),
  relation text NOT NULL CHECK (relation IN ('decomposed_into','implemented_by','produces','verified_by',
      'execution_result','derived_from','constrains','supersedes','references','applies_to','documents','covers')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, from_ref, to_ref, relation),
  CHECK (from_ref <> to_ref));
CREATE INDEX IF NOT EXISTS relations_to_idx ON knowledge.relations (tenant_id, to_ref, relation);

-- ---------------------------------------------------------------- document ingestion
CREATE TABLE IF NOT EXISTS knowledge.sources (
  tenant_id text NOT NULL,
  source_id text NOT NULL,
  project_id text,
  kb text NOT NULL CHECK (kb IN ('organization','project','agent','harness','learning')),
  sdlc_domain text NOT NULL REFERENCES knowledge.domains (domain_id),
  item_id text,                                                        -- the knowledge item it documents (optional)
  kind text NOT NULL CHECK (kind IN ('document','attachment','url','note')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  uri text,
  blob_sha256 text CHECK (blob_sha256 IS NULL OR blob_sha256 ~ '^[0-9a-f]{64}$'),
  content_type text,
  bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','extracted','indexed','failed','retired')),
  extractor text,
  chunk_count int NOT NULL DEFAULT 0,
  access_roles text[] NOT NULL DEFAULT '{}',
  error text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  indexed_at timestamptz,
  PRIMARY KEY (tenant_id, source_id),
  CHECK ((kb = 'organization') = (project_id IS NULL)));
CREATE INDEX IF NOT EXISTS sources_project_idx ON knowledge.sources (tenant_id, project_id, sdlc_domain);

CREATE TABLE IF NOT EXISTS knowledge.chunks (
  tenant_id text NOT NULL,
  chunk_id text NOT NULL,
  source_id text NOT NULL,
  project_id text,
  kb text NOT NULL,
  sdlc_domain text NOT NULL,
  ord int NOT NULL CHECK (ord >= 0),
  heading text,
  text text NOT NULL,
  tokens int NOT NULL DEFAULT 0,
  access_roles text[] NOT NULL DEFAULT '{}',
  embedding vector(256),
  tsv tsvector,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, chunk_id),
  FOREIGN KEY (tenant_id, source_id) REFERENCES knowledge.sources (tenant_id, source_id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS chunks_source_idx ON knowledge.chunks (tenant_id, source_id, ord);
CREATE INDEX IF NOT EXISTS chunks_domain_idx ON knowledge.chunks (tenant_id, project_id, sdlc_domain);
CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw ON knowledge.chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS chunks_tsv_gin ON knowledge.chunks USING gin (tsv);

-- ---------------------------------------------------------------- persistent code index
CREATE TABLE IF NOT EXISTS knowledge.code_chunks (
  tenant_id text NOT NULL,
  chunk_id text NOT NULL,
  repo_id text NOT NULL,
  ref_doc_id text NOT NULL,
  path text NOT NULL,
  kind text NOT NULL,
  symbol text,
  start_line int NOT NULL DEFAULT 0,
  end_line int NOT NULL DEFAULT 0,
  language text,
  text text NOT NULL,
  embedding vector(256),
  tsv tsvector,
  indexed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, chunk_id));
CREATE INDEX IF NOT EXISTS code_chunks_repo_idx ON knowledge.code_chunks (tenant_id, repo_id, ref_doc_id);
CREATE INDEX IF NOT EXISTS code_chunks_embedding_hnsw ON knowledge.code_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS code_chunks_tsv_gin ON knowledge.code_chunks USING gin (tsv);

-- ---------------------------------------------------------------- RLS + grants (tenant tables)
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['items','item_versions','relations','sources','chunks','code_chunks'] LOOP
    EXECUTE format('ALTER TABLE knowledge.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE knowledge.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON knowledge.%I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON knowledge.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge.%I TO aeip_app', t);
  END LOOP;
END $$;
-- versions are immutable documents
REVOKE UPDATE, DELETE ON knowledge.item_versions FROM aeip_app;

-- ---------------------------------------------------------------- SDLC domain on existing stores (additive)
ALTER TABLE memory.memory_units ADD COLUMN IF NOT EXISTS sdlc_domain text;
ALTER TABLE memory.memory_units ADD CONSTRAINT memory_units_sdlc_domain_check CHECK (sdlc_domain IS NULL OR sdlc_domain IN
  ('business','requirement','product','architecture','design','technical','codebase','data','testing','security','devops','operational'));
CREATE INDEX IF NOT EXISTS memory_units_sdlc_idx ON memory.memory_units (tenant_id, project_id, sdlc_domain) WHERE is_current;
-- learning records: applicable roles live in content (msn_ai.learning.LearningRecord)
CREATE INDEX IF NOT EXISTS memory_units_learning_roles_idx ON memory.memory_units USING gin ((content -> 'applicable_roles'))
  WHERE is_current AND domain = 'learning';

ALTER TABLE kg.nodes ADD COLUMN IF NOT EXISTS sdlc_domain text;
ALTER TABLE kg.nodes ADD CONSTRAINT kg_nodes_sdlc_domain_check CHECK (sdlc_domain IS NULL OR sdlc_domain IN
  ('business','requirement','product','architecture','design','technical','codebase','data','testing','security','devops','operational'));
-- backfill: classify existing nodes by kind (new nodes are classified by msn_ai.knowledge.kb.domains.domain_for_kind)
UPDATE kg.nodes SET sdlc_domain = CASE kind
  WHEN 'requirement' THEN 'requirement' WHEN 'spec' THEN 'requirement' WHEN 'glossary_term' THEN 'business'
  WHEN 'project' THEN 'product' WHEN 'work_item' THEN 'product'
  WHEN 'adr' THEN 'architecture' WHEN 'component' THEN 'architecture' WHEN 'service' THEN 'architecture'
  WHEN 'api_endpoint' THEN 'architecture' WHEN 'design' THEN 'design'
  WHEN 'technology' THEN 'technical' WHEN 'dependency' THEN 'codebase'
  WHEN 'repository' THEN 'codebase' WHEN 'module' THEN 'codebase' WHEN 'code_change' THEN 'codebase'
  WHEN 'datastore' THEN 'data' WHEN 'table' THEN 'data'
  WHEN 'test_run' THEN 'testing' WHEN 'finding' THEN 'security'
  WHEN 'environment' THEN 'devops' WHEN 'release' THEN 'devops'
  WHEN 'incident' THEN 'operational' WHEN 'failure' THEN 'operational' WHEN 'recovery' THEN 'operational'
  ELSE NULL END
WHERE sdlc_domain IS NULL;
CREATE INDEX IF NOT EXISTS kg_nodes_sdlc_idx ON kg.nodes (tenant_id, sdlc_domain) WHERE sdlc_domain IS NOT NULL;

-- ---------------------------------------------------------------- policy bundle settings history (append-only)
CREATE TABLE IF NOT EXISTS policy.bundle_settings_history (
  tenant_id text NOT NULL,
  bundle text NOT NULL,
  version int NOT NULL,
  settings jsonb NOT NULL,
  settings_hash text NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, bundle, version, settings_hash));
ALTER TABLE policy.bundle_settings_history ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.bundle_settings_history USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT ON policy.bundle_settings_history TO aeip_app;
INSERT INTO policy.bundle_settings_history (tenant_id, bundle, version, settings, settings_hash, updated_by, updated_at)
  SELECT tenant_id, bundle, version, settings, settings_hash, updated_by, updated_at FROM policy.bundle_settings
  ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION policy.record_bundle_settings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO policy.bundle_settings_history (tenant_id, bundle, version, settings, settings_hash, updated_by, updated_at)
  VALUES (NEW.tenant_id, NEW.bundle, NEW.version, NEW.settings, NEW.settings_hash, NEW.updated_by, NEW.updated_at)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bundle_settings_history ON policy.bundle_settings;
CREATE TRIGGER bundle_settings_history AFTER INSERT OR UPDATE ON policy.bundle_settings
  FOR EACH ROW EXECUTE FUNCTION policy.record_bundle_settings();

-- ---------------------------------------------------------------- learning evaluation (before / after a memory is used)
-- For every memory: outcome of retrievals that INJECTED it vs. the outcome of the same role's other retrievals.
CREATE OR REPLACE VIEW memory.learning_effectiveness WITH (security_invoker = true) AS
WITH used AS (
  SELECT u.tenant_id, u.memory_id, r.role, r.task_outcome
  FROM memory.memory_usage u JOIN memory.retrievals r ON r.tenant_id = u.tenant_id AND r.retrieval_id = u.retrieval_id
  WHERE u.mode = 'inject' AND r.task_outcome IS NOT NULL),
base AS (
  SELECT tenant_id, role, count(*) AS n, count(*) FILTER (WHERE task_outcome = 'success') AS ok
  FROM memory.retrievals WHERE task_outcome IS NOT NULL GROUP BY tenant_id, role)
SELECT used.tenant_id, used.memory_id, used.role,
       count(*) AS injected_runs,
       count(*) FILTER (WHERE used.task_outcome = 'success') AS injected_successes,
       round(count(*) FILTER (WHERE used.task_outcome = 'success')::numeric / NULLIF(count(*), 0), 4) AS success_rate_with,
       round(max(base.ok)::numeric / NULLIF(max(base.n), 0), 4) AS role_success_rate
FROM used JOIN base ON base.tenant_id = used.tenant_id AND base.role = used.role
GROUP BY used.tenant_id, used.memory_id, used.role;
GRANT SELECT ON memory.learning_effectiveness TO aeip_app;

-- ---------------------------------------------------------------- catalog: one view over the 5 knowledge bases
CREATE OR REPLACE VIEW knowledge.catalog WITH (security_invoker = true) AS
  SELECT i.tenant_id, i.kb, i.sdlc_domain, i.project_id, 'ki:' || i.item_id AS ref, i.item_type AS kind, i.title,
         i.status, i.current_version AS version, i.updated_at
  FROM knowledge.items i
  UNION ALL
  SELECT s.tenant_id, s.kb, s.sdlc_domain, s.project_id, 'ks:' || s.source_id, 'source:' || s.kind, s.title,
         s.status, s.version, COALESCE(s.indexed_at, s.created_at)
  FROM knowledge.sources s
  UNION ALL
  SELECT m.tenant_id,
         CASE WHEN m.domain IN ('learning','failure','negative','verification') THEN 'learning'
              WHEN m.scope IN ('tenant','global_msn') THEN 'organization' ELSE 'project' END,
         m.sdlc_domain, m.project_id, 'mem:' || m.memory_id, 'memory:' || m.domain, left(m.subject, 300),
         m.lifecycle_status, m.version, m.updated_at
  FROM memory.memory_units m WHERE m.is_current AND m.forgotten_at IS NULL
  UNION ALL
  SELECT a.tenant_id, 'project', 'architecture', a.project_id, 'adr:' || a.adr_id, 'adr',
         'ADR-' || a.number || ' ' || a.title, a.status, a.revision, a.updated_at
  FROM arch.adrs a
  UNION ALL
  SELECT r.tenant_id, 'project', 'requirement', r.project_id,
         'req:' || r.spec_id || '@' || r.spec_version || '/' || r.requirement_id, 'requirement:' || r.kind,
         left(r.text, 300), r.status, r.spec_version, r.updated_at
  FROM work.spec_requirements r
  UNION ALL
  SELECT k.tenant_id, 'agent', NULL, NULL, 'skill:' || k.skill_id || '@' || k.version, 'skill', k.title, k.status,
         NULL, k.created_at
  FROM agents.skills k
  UNION ALL
  SELECT b.tenant_id, 'harness', NULL, NULL, 'policy:' || b.bundle, 'policy_bundle', b.bundle, 'active', b.version,
         b.updated_at
  FROM policy.bundle_settings b
  UNION ALL
  SELECT t.tenant_id, 'agent', NULL, NULL, 'ctxtpl:' || t.template_id || '@' || t.version, 'context_template',
         t.template_id, t.status, t.version, t.created_at
  FROM ctx.templates t;
GRANT SELECT ON knowledge.catalog TO aeip_app;
