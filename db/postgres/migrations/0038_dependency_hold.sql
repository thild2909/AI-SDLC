-- 0038: a story whose requirement dependencies are not done is held instead of submitted to the orchestrator
-- (backlog dependencies, 0037). The platform starts it when the last dependency is done (LifecycleService).
ALTER TABLE work.orchestrations DROP CONSTRAINT IF EXISTS orchestrations_status_check;
ALTER TABLE work.orchestrations ADD CONSTRAINT orchestrations_status_check CHECK (status IN ('submitted', 'pending_submit', 'held_dependencies'));
