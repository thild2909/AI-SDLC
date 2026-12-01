-- 0012 agents: schema for the LangGraph Postgres checkpointer (services/intelligence/ai msn_ai.agents, FeatureGraph).
-- LangGraph creates and migrates its own tables (checkpoints, checkpoint_blobs, checkpoint_writes,
-- checkpoint_migrations) via PostgresSaver.setup(); sessions use `search_path=langgraph` and role aeip_app, so the
-- tables are created here and owned by aeip_app. Idempotent (safe to re-run).
-- NOTE: LangGraph's tables carry no tenant_id column, so RLS cannot apply; tenancy is enforced in code
-- (thread state carries tenant_id and every read checks it). Threads never hold secrets or raw source.
CREATE SCHEMA IF NOT EXISTS langgraph;
GRANT USAGE, CREATE ON SCHEMA langgraph TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA langgraph GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aeip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA langgraph GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO aeip_app;
DO $$ BEGIN
  -- the login role used by services must be able to SET ROLE aeip_app (already true for the compose superuser)
  IF NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid
                 JOIN pg_roles u ON u.oid = m.member WHERE r.rolname = 'aeip_app' AND u.rolname = current_user)
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT aeip_app TO %I', current_user);
  END IF;
END $$;
