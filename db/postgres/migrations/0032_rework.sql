-- 0032 rework: a work item whose lifecycle run ended in `in_progress` (release changes requested) or `rolled_back`
-- gets a rework run (OrchestratorService.SubmitWorkItem with `rework`): a new Temporal run under the same workflow id.
-- work.orchestrations.rework_round counts those runs (0 = the first run only).
ALTER TABLE work.orchestrations ADD COLUMN IF NOT EXISTS rework_round integer NOT NULL DEFAULT 0;
