-- 0003 inbox: Human Inbox items, approvals (+ per-approver decisions for the SE4 2-person rule),
-- intervention log (docs/03 §15.1, docs/06 §8, docs/08 §5–6). Columns beyond docs/08 are marked "-- ext".

CREATE TABLE exec.inbox_items (
  item_id text PRIMARY KEY, tenant_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('question','approval','escalation')),
  status text NOT NULL CHECK (status IN ('open','answered','decided','expired','cancelled')),
  title text NOT NULL,
  project_id text, work_item_id text, task_id text,          -- references other modules as plain text
  requested_by text NOT NULL, assignee text,
  payload jsonb NOT NULL, response jsonb,
  approval_id text,
  sla_due_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  escalated_at timestamptz, escalation_level int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz,
  CHECK (expires_at >= sla_due_at),
  CHECK (status = 'open' OR resolved_at IS NOT NULL),
  CHECK (kind <> 'approval' OR approval_id IS NOT NULL));
CREATE INDEX inbox_items_open_idx ON exec.inbox_items (tenant_id, status, sla_due_at);
CREATE INDEX inbox_items_task_idx ON exec.inbox_items (tenant_id, task_id) WHERE task_id IS NOT NULL;
ALTER TABLE exec.inbox_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.inbox_items USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE evidence.approvals (
  approval_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  action text NOT NULL, side_effect_class text NOT NULL CHECK (side_effect_class IN ('SE0','SE1','SE2','SE3','SE4')),
  package_hash text NOT NULL,
  package jsonb NOT NULL,                                     -- ext: the approval package itself
  requested_by text NOT NULL, approver text, decision text CHECK (decision IN ('approved','rejected','expired')),
  rationale text, second_approver text,                       -- 2-person rule SE4
  record_hash text,                                           -- ext: hash of the decided approval record (evidence-like)
  requested_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz, expires_at timestamptz NOT NULL,
  CHECK (approver IS NULL OR approver <> requested_by),
  CHECK (second_approver IS NULL OR (second_approver <> requested_by AND second_approver <> approver)),
  CHECK (decision IS DISTINCT FROM 'approved' OR side_effect_class <> 'SE4' OR second_approver IS NOT NULL),
  CHECK (decision IS DISTINCT FROM 'approved' OR approver IS NOT NULL),
  CHECK ((decision IS NULL) = (decided_at IS NULL)));
ALTER TABLE evidence.approvals ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.approvals USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

-- Append-only trail of every individual decision (each approver's rationale is kept).
CREATE TABLE evidence.approval_decisions (
  approval_id text NOT NULL REFERENCES evidence.approvals, tenant_id text NOT NULL,
  approver text NOT NULL, decision text NOT NULL CHECK (decision IN ('approved','rejected')),
  rationale text NOT NULL CHECK (length(rationale) > 0), package_hash text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (approval_id, approver));
ALTER TABLE evidence.approval_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evidence.approval_decisions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());

CREATE TABLE exec.interventions (            -- docs/06 §8
  intervention_id text PRIMARY KEY, tenant_id text NOT NULL, task_id text, work_item_id text,
  type text NOT NULL CHECK (type IN ('clarification','approval','rejection','steering','manual_edit',
       'takeover','policy_override','waiver','cancel','memory_correction')),
  actor text NOT NULL,
  reason_code text NOT NULL CHECK (reason_code IN ('SPEC_GAP','AGENT_WRONG_APPROACH','ENV_ISSUE','POLICY_REQUIRED',
       'QUALITY_CONCERN','SECURITY_CONCERN','SPEED','OTHER')),
  linked_attribution text, duration_min numeric CHECK (duration_min IS NULL OR duration_min >= 0),
  payload_ref text, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX interventions_task_idx ON exec.interventions (tenant_id, task_id);
CREATE INDEX interventions_time_idx ON exec.interventions (tenant_id, created_at);
ALTER TABLE exec.interventions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON exec.interventions USING (tenant_id = aeip_tenant()) WITH CHECK (tenant_id = aeip_tenant());
