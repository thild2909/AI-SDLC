-- 0030 work-item autopilot (console Workspace "Autonomous" mode).
--   With autopilot on, the platform decides the work item's open Inbox items itself after a grace period
--   (platform src/inbox/autopilot.ts): questions → recommended option, single-approver approvals → approved,
--   escalations → recommended / retry / replan (capped, then cancel). SE4 / two-person approvals always stay human.
--   autopilot_by = principal ref of whoever enabled it (decisions are recorded as `autopilot:<autopilot_by>`),
--   autopilot_since = when it was last enabled (NULL while off). work.work_items already has RLS (0002).
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS autopilot boolean NOT NULL DEFAULT false;
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS autopilot_by text;
ALTER TABLE work.work_items ADD COLUMN IF NOT EXISTS autopilot_since timestamptz;
CREATE INDEX IF NOT EXISTS work_items_autopilot_idx ON work.work_items (tenant_id) WHERE autopilot;
