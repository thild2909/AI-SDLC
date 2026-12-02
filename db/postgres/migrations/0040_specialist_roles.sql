-- 0040 specialist agent roles: database (data model / migration plan), frontend + backend (layer builders),
-- monitoring (incident triage / root-cause analysis) — agents/roles/{database,frontend,backend,monitoring}.*
ALTER TABLE agents.role_skill_bindings DROP CONSTRAINT IF EXISTS role_skill_bindings_role_check;
ALTER TABLE agents.role_skill_bindings ADD CONSTRAINT role_skill_bindings_role_check CHECK (role IN ('product','ba','architect','planner','developer','qa','security','devops',
                                     'reviewer','verifier','docs','release','designer','database','frontend','backend','monitoring'));
