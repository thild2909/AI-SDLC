-- 0036 UI/UX designer agent role (SDLC stage 4: user flow, IA, wireframes, UI spec — agents/roles/designer.*).
ALTER TABLE agents.role_skill_bindings DROP CONSTRAINT IF EXISTS role_skill_bindings_role_check;
ALTER TABLE agents.role_skill_bindings ADD CONSTRAINT role_skill_bindings_role_check CHECK (role IN ('product','ba','architect','planner','developer','qa','security','devops',
                                     'reviewer','verifier','docs','release','designer'));
