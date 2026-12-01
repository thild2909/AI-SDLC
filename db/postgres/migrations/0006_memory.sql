-- 0006 memory: S8 Memory Engineering subsystem (docs/07, docs/08 §7).
-- Deviations from docs/08 §7 (see packages/memory/README.md):
--   * embedding is vector(256) (matches HashingEmbedder default dimension). Changing the embedder
--     dimension requires a fix-forward migration that ALTERs the column type and rebuilds the HNSW index.
--   * primary keys are prefixed with tenant_id (defence in depth; ids from different tenants never collide).
--   * versioned rows carry is_current / idempotency_key / forgotten_at / last_used_at / meta.
--   * requirement_profiles and skills_index carry tenant_id ('global_msn' = platform-wide, readable by all tenants).
--   * extra tables: audit_log (memory audit), consolidation_jobs.
-- No cross-module foreign keys.

CREATE TABLE memory.memory_units (
  memory_id text NOT NULL,
  version int NOT NULL CHECK (version > 0),
  tenant_id text NOT NULL,
  project_id text,
  scope text NOT NULL CHECK (scope IN ('agent','project','team','tenant','global_msn')),
  form text NOT NULL CHECK (form IN ('working','episodic','semantic','procedural','sensory')),
  domain text NOT NULL CHECK (domain IN ('project','repository','architecture','decision','environment',
      'task','failure','verification','organization','shared','learning','preference','strategic',
      'security','negative','glossary')),
  subject text NOT NULL,
  cue text,
  action text,
  kind text CHECK (kind IN ('positive','negative','caution')),
  content jsonb NOT NULL,
  text text NOT NULL,
  authoritative_source jsonb,
  provenance jsonb NOT NULL,
  trust_level text NOT NULL CHECK (trust_level IN ('system','approved','internal','untrusted')),
  confidence numeric,
  support_count int NOT NULL DEFAULT 0,
  lifecycle_status text NOT NULL CHECK (lifecycle_status IN ('candidate','observed','validated','approved',
      'superseded','rejected','retired')),
  injection_mode text NOT NULL DEFAULT 'shadow' CHECK (injection_mode IN ('off','shadow','inject')),
  classification text NOT NULL DEFAULT 'internal' CHECK (classification IN ('public','internal','confidential','restricted')),
  sensitivity text[] NOT NULL DEFAULT '{}',
  access_roles text[] NOT NULL DEFAULT '{}',
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  supersedes text,
  superseded_by text,
  retention_policy text NOT NULL,
  embedding vector(256),
  tsv tsvector,
  is_current boolean NOT NULL DEFAULT true,
  idempotency_key text,
  forgotten_at timestamptz,
  last_used_at timestamptz,
  meta jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, memory_id, version)
);
CREATE UNIQUE INDEX memory_units_current_uq ON memory.memory_units (tenant_id, memory_id) WHERE is_current;
CREATE UNIQUE INDEX memory_units_idem_uq ON memory.memory_units (tenant_id, idempotency_key) WHERE version = 1 AND idempotency_key IS NOT NULL;
CREATE INDEX memory_units_embedding_hnsw ON memory.memory_units USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memory_units_tsv_gin ON memory.memory_units USING gin (tsv);
CREATE INDEX memory_units_lookup ON memory.memory_units (tenant_id, project_id, domain, lifecycle_status) WHERE is_current;
CREATE INDEX memory_units_subject ON memory.memory_units (tenant_id, subject) WHERE is_current;
ALTER TABLE memory.memory_units ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.memory_units USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Evidence rows: support_count = count(*) WHERE withdrawn_at IS NULL (maintained by the store).
-- validated/approved memories whose support drops to 0 are retired (ARTEX RSI lesson, docs/07 §6).
CREATE TABLE memory.memory_evidence (
  tenant_id text NOT NULL,
  memory_id text NOT NULL,
  evidence_id text NOT NULL,
  source_kind text NOT NULL,
  added_by text,
  added_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  withdraw_reason text,
  PRIMARY KEY (tenant_id, memory_id, evidence_id)
);
CREATE INDEX memory_evidence_by_evidence ON memory.memory_evidence (tenant_id, evidence_id);
ALTER TABLE memory.memory_evidence ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.memory_evidence USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.memory_links (
  tenant_id text NOT NULL,
  from_id text NOT NULL,
  to_id text NOT NULL,
  relation text NOT NULL CHECK (relation IN ('similar','derived_from','contradicts','refines','supersedes','part_of_pattern')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, from_id, to_id, relation)
);
CREATE INDEX memory_links_to ON memory.memory_links (tenant_id, to_id);
ALTER TABLE memory.memory_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.memory_links USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.retrievals (
  retrieval_id text NOT NULL,
  tenant_id text NOT NULL,
  project_id text,
  task_id text,
  agent_run_id text,
  principal text NOT NULL,
  role text NOT NULL,
  profile_id text NOT NULL,
  query_hash text,
  mode text NOT NULL CHECK (mode IN ('shadow','inject')),
  abstained boolean NOT NULL,
  conflicts jsonb,
  stats jsonb NOT NULL DEFAULT '{}',
  task_outcome text CHECK (task_outcome IN ('success','failure')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, retrieval_id)
);
ALTER TABLE memory.retrievals ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.retrievals USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.memory_usage (            -- shadow/inject usage log + feedback
  tenant_id text NOT NULL,
  retrieval_id text NOT NULL,
  memory_id text NOT NULL,
  memory_version int NOT NULL,
  mode text NOT NULL CHECK (mode IN ('shadow','inject')),
  rank int,
  score numeric,
  tokens int NOT NULL DEFAULT 0,
  feedback text CHECK (feedback IN ('used','helpful','irrelevant','wrong')),
  task_outcome text,
  PRIMARY KEY (tenant_id, retrieval_id, memory_id)
);
CREATE INDEX memory_usage_by_memory ON memory.memory_usage (tenant_id, memory_id);
ALTER TABLE memory.memory_usage ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.memory_usage USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.requirement_profiles (
  tenant_id text NOT NULL DEFAULT 'global_msn',
  profile_id text NOT NULL,
  version int NOT NULL,
  definition jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('active','shadow','deprecated')),
  PRIMARY KEY (tenant_id, profile_id, version)
);
ALTER TABLE memory.requirement_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.requirement_profiles
  USING (tenant_id = aeip_tenant() OR tenant_id = 'global_msn') WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.skills_index (            -- procedural: source of truth is the Git repo msn-skills
  tenant_id text NOT NULL,
  skill_id text NOT NULL,
  version text NOT NULL,
  tenant_scope text NOT NULL,                 -- 'global_msn' | tenant_id
  git_ref text NOT NULL,
  signature text NOT NULL,
  description text NOT NULL,
  entry_tokens int NOT NULL,
  health jsonb,
  status text NOT NULL CHECK (status IN ('proposed','active','deprecated')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, skill_id, version)
);
ALTER TABLE memory.skills_index ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.skills_index
  USING (tenant_id = aeip_tenant() OR tenant_id = 'global_msn') WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.audit_log (               -- write / transition / forget / restricted reads (docs/07 §12)
  tenant_id text NOT NULL,
  audit_id text NOT NULL,
  action text NOT NULL,
  principal text NOT NULL,
  role text,
  memory_ids text[] NOT NULL DEFAULT '{}',
  reason text,
  detail jsonb NOT NULL DEFAULT '{}',
  at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, audit_id)
);
ALTER TABLE memory.audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.audit_log USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE memory.consolidation_jobs (
  tenant_id text NOT NULL,
  job_id text NOT NULL,
  scope text NOT NULL,
  project_id text,
  mode text NOT NULL CHECK (mode IN ('incremental','batch')),
  watermark timestamptz,
  report jsonb NOT NULL DEFAULT '{}',
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, job_id)
);
ALTER TABLE memory.consolidation_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.consolidation_jobs USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
