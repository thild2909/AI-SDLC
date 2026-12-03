-- 0065 Workspace conversations on the server (console AI Workspace; platform src/work/chats.service.ts).
--   Until now conversations lived only in the browser's localStorage: another browser / device showed an empty project,
--   and deleting a project could not remove them. One row per (tenant, owner, thread): the console keeps a local cache
--   and syncs it here (last write wins on updated_at). Private to their owner (the platform filters by principal).
--   A conversation scoped to a project goes away with it: project_id → core.projects ON DELETE CASCADE, so the project
--   purge (core.purge_project, 0063) removes it with the project row.
CREATE TABLE IF NOT EXISTS core.chat_threads (
  tenant_id text NOT NULL REFERENCES core.tenants,
  owner_id text NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 200),
  thread_id text NOT NULL CHECK (thread_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  project_id text REFERENCES core.projects (project_id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT '' CHECK (length(title) <= 300),
  data jsonb NOT NULL,
  size_bytes int NOT NULL CHECK (size_bytes BETWEEN 0 AND 4000000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, owner_id, thread_id));
CREATE INDEX IF NOT EXISTS chat_threads_recent_idx ON core.chat_threads (tenant_id, owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS chat_threads_project_idx ON core.chat_threads (tenant_id, project_id) WHERE project_id IS NOT NULL;
ALTER TABLE core.chat_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.chat_threads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON core.chat_threads;
CREATE POLICY tenant_isolation ON core.chat_threads USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON core.chat_threads TO aeip_app;
