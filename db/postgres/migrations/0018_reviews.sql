-- 0018 reviews (platform src/reviews, docs/modules/reviews.md): Code & Reviews.
--   review.change_sets     reviewable unit linked to a work item / task; source = harness workspace diff | GitHub PR | manual
--   review.revisions       immutable diff revisions of a change set (ingest, re-ingest, applied-finding proposals)
--   review.files           parsed files of a revision (hunks + numbered lines as JSON, parsed server-side)
--   review.threads         inline threads anchored to (revision, file, line, side); open ⇄ resolved
--   review.comments        comments of a thread (human or agent author)
--   review.decisions       append-only review decisions (approve | request_changes | comment) per revision
--   review.analysis_runs   Code Review Agent runs (deterministic analyzers + LLM pass) per revision
--   review.findings        structured findings (severity, category, file, line, rationale, suggested patch) + apply/reject
--   review.security_checks evidence produced by the review service (secret_scan, sca, sast, docs_links, api_docs_sync)
-- Every table is tenant-scoped with the standard RLS policy (tenant_id = aeip_tenant()), RLS enabled AND forced.

CREATE SCHEMA IF NOT EXISTS review;
GRANT USAGE ON SCHEMA review TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA review GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;

CREATE OR REPLACE FUNCTION review.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'review.% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TABLE IF NOT EXISTS review.change_sets (
  change_set_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  project_id text NOT NULL,
  work_item_id text,
  task_id text,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  source text NOT NULL CHECK (source IN ('harness', 'github_pr', 'manual')),
  source_ref text NOT NULL,                       -- workspace_diff evidence id | owner/repo#n | manual id
  author text NOT NULL,                           -- principal ref of the change author (agent:developer, human:ann, github:octo)
  author_kind text NOT NULL CHECK (author_kind IN ('human', 'agent', 'external')),
  risk_tier text NOT NULL CHECK (risk_tier IN ('T0', 'T1', 'T2', 'T3', 'T4')),
  status text NOT NULL CHECK (status IN ('open', 'changes_requested', 'approved', 'merged', 'closed')),
  current_revision int NOT NULL CHECK (current_revision >= 1),
  base_commit text,
  head_commit text,
  url text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source, source_ref));
CREATE INDEX IF NOT EXISTS change_sets_list_idx ON review.change_sets (tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS change_sets_task_idx ON review.change_sets (tenant_id, task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS change_sets_wi_idx ON review.change_sets (tenant_id, work_item_id) WHERE work_item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS review.revisions (
  tenant_id text NOT NULL,
  change_set_id text NOT NULL REFERENCES review.change_sets,
  revision int NOT NULL CHECK (revision >= 1),
  kind text NOT NULL CHECK (kind IN ('ingest', 'reingest', 'proposal')),
  status text NOT NULL CHECK (status IN ('active', 'proposed', 'superseded', 'discarded')),
  diff_sha256 text NOT NULL CHECK (diff_sha256 ~ '^[0-9a-f]{64}$'),
  unified_diff text NOT NULL,
  stats jsonb NOT NULL,                           -- {files, additions, deletions}
  base_commit text,
  head_commit text,
  finding_id text,                                -- proposal: the finding whose patch produced it
  limitations jsonb NOT NULL DEFAULT '[]',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (change_set_id, revision));

CREATE TABLE IF NOT EXISTS review.files (
  tenant_id text NOT NULL,
  change_set_id text NOT NULL,
  revision int NOT NULL,
  file_index int NOT NULL CHECK (file_index >= 0),
  old_path text,
  new_path text,
  status text NOT NULL CHECK (status IN ('added', 'modified', 'deleted', 'renamed', 'copied')),
  is_binary boolean NOT NULL DEFAULT false,
  additions int NOT NULL DEFAULT 0,
  deletions int NOT NULL DEFAULT 0,
  hunks jsonb NOT NULL,
  PRIMARY KEY (change_set_id, revision, file_index),
  FOREIGN KEY (change_set_id, revision) REFERENCES review.revisions (change_set_id, revision));
CREATE TRIGGER files_append_only BEFORE UPDATE OR DELETE ON review.files FOR EACH ROW EXECUTE FUNCTION review.forbid_mutation();

CREATE TABLE IF NOT EXISTS review.threads (
  thread_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  change_set_id text NOT NULL REFERENCES review.change_sets,
  revision int NOT NULL,
  file_path text NOT NULL,
  line int NOT NULL CHECK (line >= 1),
  side text NOT NULL CHECK (side IN ('old', 'new')),
  status text NOT NULL CHECK (status IN ('open', 'resolved')),
  finding_id text,
  created_by text NOT NULL,
  author_kind text NOT NULL CHECK (author_kind IN ('human', 'agent')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_by text,
  resolved_at timestamptz);
CREATE INDEX IF NOT EXISTS threads_cs_idx ON review.threads (tenant_id, change_set_id);

CREATE TABLE IF NOT EXISTS review.comments (
  comment_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  thread_id text NOT NULL REFERENCES review.threads,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  author text NOT NULL,
  author_kind text NOT NULL CHECK (author_kind IN ('human', 'agent')),
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS comments_thread_idx ON review.comments (tenant_id, thread_id, created_at);
CREATE TRIGGER comments_append_only BEFORE UPDATE OR DELETE ON review.comments FOR EACH ROW EXECUTE FUNCTION review.forbid_mutation();

CREATE TABLE IF NOT EXISTS review.decisions (
  decision_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  change_set_id text NOT NULL REFERENCES review.change_sets,
  revision int NOT NULL,
  reviewer text NOT NULL,
  reviewer_kind text NOT NULL CHECK (reviewer_kind IN ('human', 'agent')),
  reviewer_roles text[] NOT NULL DEFAULT '{}',
  decision text NOT NULL CHECK (decision IN ('approve', 'request_changes', 'comment')),
  body text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  -- an agent can never approve (also enforced in code)
  CHECK (NOT (reviewer_kind = 'agent' AND decision = 'approve')));
CREATE INDEX IF NOT EXISTS decisions_cs_idx ON review.decisions (tenant_id, change_set_id, created_at);
CREATE TRIGGER decisions_append_only BEFORE UPDATE OR DELETE ON review.decisions FOR EACH ROW EXECUTE FUNCTION review.forbid_mutation();

CREATE TABLE IF NOT EXISTS review.analysis_runs (
  run_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  change_set_id text NOT NULL REFERENCES review.change_sets,
  revision int NOT NULL,
  status text NOT NULL CHECK (status IN ('completed', 'failed')),
  llm_status text NOT NULL CHECK (llm_status IN ('completed', 'skipped', 'failed', 'not_run')),
  analyzers text[] NOT NULL DEFAULT '{}',
  summary jsonb NOT NULL DEFAULT '{}',
  error text,
  requested_by text NOT NULL,
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS analysis_runs_cs_idx ON review.analysis_runs (tenant_id, change_set_id, started_at DESC);

CREATE TABLE IF NOT EXISTS review.findings (
  finding_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  change_set_id text NOT NULL REFERENCES review.change_sets,
  revision int NOT NULL,
  run_id text NOT NULL REFERENCES review.analysis_runs,
  source text NOT NULL CHECK (source IN ('analyzer', 'llm', 'security')),
  rule_id text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  category text NOT NULL CHECK (category IN ('correctness', 'security', 'perf', 'style', 'test')),
  file_path text NOT NULL,
  line int,
  title text NOT NULL,
  rationale text NOT NULL,
  suggested_patch text,
  status text NOT NULL CHECK (status IN ('open', 'proposed', 'applied', 'rejected')),
  proposal_revision int,
  decided_by text,
  decided_at timestamptz,
  rejection_reason text,
  memory_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'rejected' OR (rejection_reason IS NOT NULL AND length(rejection_reason) > 0)));
CREATE INDEX IF NOT EXISTS findings_cs_idx ON review.findings (tenant_id, change_set_id, revision);

CREATE TABLE IF NOT EXISTS review.security_checks (
  check_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  change_set_id text NOT NULL REFERENCES review.change_sets,
  revision int NOT NULL,
  run_id text NOT NULL REFERENCES review.analysis_runs,
  method text NOT NULL CHECK (method IN ('secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync')),
  result text NOT NULL CHECK (result IN ('passed', 'failed', 'skipped', 'not_run', 'blocked')),
  evidence_id text,
  evidence_version int,
  bound_to_task text,
  examined int NOT NULL DEFAULT 0,
  total int NOT NULL DEFAULT 0,
  findings_count int NOT NULL DEFAULT 0,
  summary text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS security_checks_cs_idx ON review.security_checks (tenant_id, change_set_id, revision);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['change_sets','revisions','files','threads','comments','decisions','analysis_runs','findings','security_checks'] LOOP
    EXECUTE format('ALTER TABLE review.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE review.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'review' AND tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON review.%I USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant())', t);
    END IF;
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON review.change_sets, review.revisions, review.threads, review.analysis_runs, review.findings, review.security_checks TO aeip_app;
GRANT SELECT, INSERT ON review.files, review.comments, review.decisions TO aeip_app;
