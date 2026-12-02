-- 0044 team roles: ai_engineer + integration (builders), compliance, test_planner, estimator (read-only specialists) and
-- supervisor (team supervisor, parameterised by team) — agents/roles/{ai_engineer,integration,compliance,test_planner,estimator,supervisor}.*
ALTER TABLE agents.role_skill_bindings DROP CONSTRAINT IF EXISTS role_skill_bindings_role_check;
ALTER TABLE agents.role_skill_bindings ADD CONSTRAINT role_skill_bindings_role_check CHECK (role IN ('product','ba','architect','planner','developer','qa','security','devops',
                                     'reviewer','verifier','docs','release','designer','database','frontend','backend','monitoring',
                                     'ai_engineer','integration','compliance','test_planner','estimator','supervisor'));
