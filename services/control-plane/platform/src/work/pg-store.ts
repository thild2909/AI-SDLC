/** PostgreSQL WorkStore (schema `work`, RLS via Db.withTenant). */
import type { Db, SqlExecutor } from '../db/db.js';
import type { DecidedBy, RiskTier, SpecBody, SpecVersionStatus, TaskStatus, WorkItemStatus, WorkflowDescriptor } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { iso, json, optIso, optNum, optStr } from '../common/util.js';
import type { AcAmendment, AutopilotPatch, BacklogPatch, Lease, SpecRecord, SpecVersionRecord, TaskPatch, TaskRecord, WorkItemListQuery, WorkItemRecord, WorkStore, WorkflowRecord, WorkflowStatus } from './types.js';

type Row = Record<string, unknown>;
function x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgWorkStore requires a transaction context (use runInTx)'); return ctx.tx; }

const toWorkItem = (r: Row): WorkItemRecord => {
  const w: WorkItemRecord = {
    workItemId: String(r.work_item_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), kind: r.kind as WorkItemRecord['kind'],
    title: String(r.title), description: String(r.description ?? ''), riskTier: r.risk_tier as WorkItemRecord['riskTier'], riskDecidedBy: r.risk_decided_by as WorkItemRecord['riskDecidedBy'],
    autonomy: r.autonomy as WorkItemRecord['autonomy'], status: r.status as WorkItemStatus, createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
  const a = optNum(r.ambiguity_score); if (a !== undefined) w.ambiguityScore = a;
  w.autopilot = r.autopilot === true;
  const ab = optStr(r.autopilot_by); if (ab) w.autopilotBy = ab;
  const as = optIso(r.autopilot_since); if (as) w.autopilotSince = as;
  if (r.level !== undefined) w.level = (r.level ?? 'story') as NonNullable<WorkItemRecord['level']>;
  const pw = optStr(r.parent_work_item_id); if (pw) w.parentWorkItemId = pw;
  const pr = optStr(r.priority); if (pr) w.priority = pr as NonNullable<WorkItemRecord['priority']>;
  const vs = optNum(r.value_score); if (vs !== undefined) w.valueScore = vs;
  return w;
};
const toVersion = (r: Row): SpecVersionRecord => {
  const v: SpecVersionRecord = {
    specId: String(r.spec_id), version: Number(r.version), tenantId: String(r.tenant_id), workItemId: String(r.work_item_id), lifecycleMode: r.lifecycle_mode as SpecVersionRecord['lifecycleMode'],
    body: json<SpecBody>(r.body), status: r.status as SpecVersionStatus, contentHash: String(r.content_hash), createdBy: String(r.created_by), createdAt: iso(r.created_at),
  };
  const rs = optNum(r.replay_score); if (rs !== undefined) v.replayScore = rs;
  const ab = optStr(r.approved_by); if (ab) v.approvedBy = ab;
  const at = optIso(r.approved_at); if (at) v.approvedAt = at;
  return v;
};
const toWorkflow = (r: Row): WorkflowRecord => ({
  workflowId: String(r.workflow_id), tenantId: String(r.tenant_id), workItemId: String(r.work_item_id), specId: String(r.spec_id), specVersion: Number(r.spec_version),
  descriptor: json<WorkflowDescriptor>(r.descriptor), profileHash: String(r.profile_hash), temporalWorkflowId: String(r.temporal_workflow_id), status: r.status as WorkflowStatus,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
interface ContractJson { contract?: unknown; outputContract?: string; acceptanceRefs?: string[]; description?: string }
const toTask = (r: Row, deps: string[]): TaskRecord => {
  const extra = json<ContractJson | null>(r.contract) ?? {};
  const t: TaskRecord = {
    taskId: String(r.task_id), tenantId: String(r.tenant_id), workflowId: String(r.workflow_id), workItemId: String(r.work_item_id), nodeId: String(r.node_id), title: String(r.title),
    nodeKind: r.node_kind as TaskRecord['nodeKind'], sideEffectClass: r.side_effect_class as TaskRecord['sideEffectClass'], effectPolicy: json(r.effect_policy),
    status: r.status as TaskStatus, verificationStatus: r.verification_status as TaskRecord['verificationStatus'], attempt: Number(r.attempt), maxAttempts: Number(r.max_attempts),
    budget: json(r.budget), spent: json(r.spent) ?? {}, ownershipPaths: (r.ownership_paths as string[]) ?? [], priority: Number(r.priority), blocked: Boolean(r.blocked),
    dependsOn: deps, acceptanceRefs: extra.acceptanceRefs ?? [], updatedAt: iso(r.updated_at),
  };
  if (r.role) t.role = String(r.role);
  if (extra.contract !== undefined && extra.contract !== null) t.contract = extra.contract;
  if (extra.outputContract) t.outputContract = extra.outputContract;
  if (extra.description) t.description = extra.description;
  if (r.contract_hash) t.contractHash = String(r.contract_hash);
  if (r.proof_level) t.proofLevel = r.proof_level as TaskRecord['proofLevel'];
  const ft = optNum(r.fencing_token); if (ft !== undefined) t.fencingToken = ft;
  if (r.gate_summary) t.gateSummary = json(r.gate_summary);
  return t;
};
const toLease = (r: Row): Lease => ({ taskId: String(r.task_id), tenantId: String(r.tenant_id), holder: String(r.holder), fencingToken: Number(r.fencing_token), heartbeatAt: iso(r.heartbeat_at), expiresAt: iso(r.expires_at) });
const toAmendment = (r: Row): AcAmendment => ({
  amendmentId: String(r.amendment_id), tenantId: String(r.tenant_id), specId: String(r.spec_id), acId: String(r.ac_id), fromVersion: Number(r.from_version), toVersion: Number(r.to_version),
  kind: r.kind as AcAmendment['kind'], beforeText: String(r.before_text), afterText: String(r.after_text), before: json(r.before_ac), after: r.after_ac ? json(r.after_ac) : null,
  reason: String(r.reason), approvedBy: String(r.approved_by), createdAt: iso(r.created_at),
});

export class PgWorkStore implements WorkStore {
  constructor(private readonly db: Db) {}

  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) {
      if (outer.tenantId !== tenantId) throw new PlatformError('BAD_INPUT', 'outer transaction belongs to another tenant');
      return fn(outer);
    }
    return this.db.withTenant(tenantId, (t) => fn({ tenantId, tx: t }));
  }

  async insertWorkItem(ctx: TxContext, w: WorkItemRecord) {
    await x(ctx).query(
      `INSERT INTO work.work_items (work_item_id, tenant_id, project_id, kind, title, description, risk_tier, risk_decided_by, autonomy, status, ambiguity_score, created_by, created_at, updated_at, autopilot, autopilot_by, autopilot_since,
         level, parent_work_item_id, priority, value_score)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [w.workItemId, w.tenantId, w.projectId, w.kind, w.title, w.description, w.riskTier, w.riskDecidedBy, w.autonomy, w.status, w.ambiguityScore ?? null, w.createdBy, w.createdAt, w.updatedAt,
        w.autopilot === true, w.autopilotBy ?? null, w.autopilot ? (w.autopilotSince ?? w.createdAt) : null, w.level ?? 'story', w.parentWorkItemId ?? null, w.priority ?? null, w.valueScore ?? null]);
  }
  async getWorkItem(ctx: TxContext, id: string) { const r = await x(ctx).query<Row>('SELECT * FROM work.work_items WHERE work_item_id = $1', [id]); return r.rows[0] ? toWorkItem(r.rows[0]) : null; }
  async listWorkItems(ctx: TxContext, q: WorkItemListQuery) {
    const r = await x(ctx).query<Row>(`SELECT * FROM work.work_items WHERE ($1::text IS NULL OR project_id = $1) AND ($2::text IS NULL OR status = $2) AND ($3::text IS NULL OR risk_tier = $3)
         AND ($4::text IS NULL OR level = $4) AND (NOT $5::boolean OR parent_work_item_id IS NOT DISTINCT FROM $6::text) ORDER BY created_at DESC, work_item_id`,
      [q.projectId ?? null, q.status ?? null, q.riskTier ?? null, q.level ?? null, q.parentWorkItemId !== undefined, q.parentWorkItemId ?? null]);
    return r.rows.map(toWorkItem);
  }
  async updateWorkItemBacklog(ctx: TxContext, id: string, p: BacklogPatch, at: string) {
    const cols: Array<[string, unknown]> = [];
    if (p.parentWorkItemId !== undefined) cols.push(['parent_work_item_id', p.parentWorkItemId]);
    if (p.priority !== undefined) cols.push(['priority', p.priority]);
    if (p.valueScore !== undefined) cols.push(['value_score', p.valueScore]);
    if (p.title !== undefined) cols.push(['title', p.title]);
    if (p.description !== undefined) cols.push(['description', p.description]);
    const sets = ['updated_at = $2', ...cols.map(([k], i) => `${k} = $${i + 3}`)];
    return (await x(ctx).query(`UPDATE work.work_items SET ${sets.join(', ')} WHERE work_item_id = $1`, [id, at, ...cols.map(([, v]) => v)])).rowCount === 1;
  }
  async updateWorkItemStatus(ctx: TxContext, id: string, from: WorkItemStatus, to: WorkItemStatus, at: string) {
    return (await x(ctx).query('UPDATE work.work_items SET status = $3, updated_at = $4 WHERE work_item_id = $1 AND status = $2', [id, from, to, at])).rowCount === 1;
  }

  async setWorkItemRiskTier(ctx: TxContext, id: string, p: { tier: RiskTier; decidedBy: DecidedBy; at: string }) {
    return (await x(ctx).query('UPDATE work.work_items SET risk_tier = $2, risk_decided_by = $3, updated_at = $4 WHERE work_item_id = $1',
      [id, p.tier, p.decidedBy, p.at])).rowCount === 1;
  }

  async setWorkItemAutopilot(ctx: TxContext, id: string, p: AutopilotPatch) {
    return (await x(ctx).query('UPDATE work.work_items SET autopilot = $2, autopilot_by = $3, autopilot_since = CASE WHEN $2 THEN $4::timestamptz ELSE NULL END, updated_at = $4 WHERE work_item_id = $1',
      [id, p.enabled, p.by, p.at])).rowCount === 1;
  }

  async insertSpec(ctx: TxContext, s: SpecRecord) {
    await x(ctx).query('INSERT INTO work.specs (spec_id, tenant_id, work_item_id, lifecycle_mode, current_version, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [s.specId, s.tenantId, s.workItemId, s.lifecycleMode, s.currentVersion, s.createdAt]);
  }
  private toSpec = (r: Row): SpecRecord => ({ specId: String(r.spec_id), tenantId: String(r.tenant_id), workItemId: String(r.work_item_id), lifecycleMode: r.lifecycle_mode as SpecRecord['lifecycleMode'], currentVersion: Number(r.current_version), createdAt: iso(r.created_at) });
  async getSpec(ctx: TxContext, id: string) { const r = await x(ctx).query<Row>('SELECT * FROM work.specs WHERE spec_id = $1', [id]); return r.rows[0] ? this.toSpec(r.rows[0]) : null; }
  async getSpecByWorkItem(ctx: TxContext, wi: string) { const r = await x(ctx).query<Row>('SELECT * FROM work.specs WHERE work_item_id = $1 ORDER BY created_at LIMIT 1', [wi]); return r.rows[0] ? this.toSpec(r.rows[0]) : null; }
  async setSpecCurrentVersion(ctx: TxContext, id: string, v: number) { await x(ctx).query('UPDATE work.specs SET current_version = $2 WHERE spec_id = $1', [id, v]); }
  private async writeAcRows(t: SqlExecutor, v: Pick<SpecVersionRecord, 'specId' | 'version' | 'tenantId' | 'body'>) {
    await t.query('DELETE FROM work.acceptance_criteria WHERE spec_id = $1 AND spec_version = $2', [v.specId, v.version]);
    for (const ac of v.body.acceptanceCriteria) {
      const gwt = ac.given || ac.when || ac.then ? JSON.stringify({ given: ac.given, when: ac.when, then: ac.then }) : null;
      await t.query(`INSERT INTO work.acceptance_criteria (ac_id, spec_id, spec_version, tenant_id, statement, given_when_then, verification_methods, min_proof_level) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ac.acId, v.specId, v.version, v.tenantId, ac.statement, gwt, ac.verificationMethods, ac.minProofLevel]);
    }
  }
  async insertSpecVersion(ctx: TxContext, v: SpecVersionRecord) {
    await x(ctx).query(`INSERT INTO work.spec_versions (spec_id, version, tenant_id, body, replay_score, status, approved_by, approved_at, content_hash, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [v.specId, v.version, v.tenantId, JSON.stringify(v.body), v.replayScore ?? null, v.status, v.approvedBy ?? null, v.approvedAt ?? null, v.contentHash, v.createdBy, v.createdAt]);
    await this.writeAcRows(x(ctx), v);
  }
  private versionSelect = 'SELECT v.*, s.work_item_id, s.lifecycle_mode FROM work.spec_versions v JOIN work.specs s USING (spec_id)';
  async getSpecVersion(ctx: TxContext, id: string, v: number) { const r = await x(ctx).query<Row>(`${this.versionSelect} WHERE v.spec_id = $1 AND v.version = $2`, [id, v]); return r.rows[0] ? toVersion(r.rows[0]) : null; }
  async listSpecVersions(ctx: TxContext, id: string) { return (await x(ctx).query<Row>(`${this.versionSelect} WHERE v.spec_id = $1 ORDER BY v.version`, [id])).rows.map(toVersion); }
  async updateDraftBody(ctx: TxContext, id: string, v: number, body: SpecBody, hash: string) {
    const r = await x(ctx).query(`UPDATE work.spec_versions SET body = $3, content_hash = $4 WHERE spec_id = $1 AND version = $2 AND status = 'draft'`, [id, v, JSON.stringify(body), hash]);
    if (r.rowCount !== 1) return false;
    await this.writeAcRows(x(ctx), { specId: id, version: v, tenantId: ctx.tenantId, body });
    return true;
  }
  async updateSpecVersionStatus(ctx: TxContext, id: string, v: number, from: SpecVersionStatus, to: SpecVersionStatus, approval?: { approvedBy: string; approvedAt: string }) {
    const r = approval
      ? await x(ctx).query('UPDATE work.spec_versions SET status = $4, approved_by = $5, approved_at = $6 WHERE spec_id = $1 AND version = $2 AND status = $3', [id, v, from, to, approval.approvedBy, approval.approvedAt])
      : await x(ctx).query('UPDATE work.spec_versions SET status = $4 WHERE spec_id = $1 AND version = $2 AND status = $3', [id, v, from, to]);
    return r.rowCount === 1;
  }
  async setReplayScore(ctx: TxContext, id: string, v: number, score: number) { await x(ctx).query('UPDATE work.spec_versions SET replay_score = $3 WHERE spec_id = $1 AND version = $2', [id, v, score]); }
  async insertAmendment(ctx: TxContext, a: AcAmendment) {
    await x(ctx).query(`INSERT INTO work.ac_amendments (amendment_id, tenant_id, spec_id, ac_id, from_version, to_version, kind, before_text, after_text, before_ac, after_ac, reason, approved_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [a.amendmentId, a.tenantId, a.specId, a.acId, a.fromVersion, a.toVersion, a.kind, a.beforeText, a.afterText, JSON.stringify(a.before), a.after ? JSON.stringify(a.after) : null, a.reason, a.approvedBy, a.createdAt]);
  }
  async listAmendments(ctx: TxContext, specId: string) { return (await x(ctx).query<Row>('SELECT * FROM work.ac_amendments WHERE spec_id = $1 ORDER BY created_at, amendment_id', [specId])).rows.map(toAmendment); }

  async insertWorkflow(ctx: TxContext, w: WorkflowRecord) {
    await x(ctx).query(`INSERT INTO work.workflows (workflow_id, tenant_id, work_item_id, spec_id, spec_version, descriptor, profile_hash, temporal_workflow_id, status, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [w.workflowId, w.tenantId, w.workItemId, w.specId, w.specVersion, JSON.stringify(w.descriptor), w.profileHash, w.temporalWorkflowId, w.status, w.createdAt, w.updatedAt]);
  }
  async getWorkflow(ctx: TxContext, id: string) { const r = await x(ctx).query<Row>('SELECT * FROM work.workflows WHERE workflow_id = $1', [id]); return r.rows[0] ? toWorkflow(r.rows[0]) : null; }
  async getWorkflowByWorkItem(ctx: TxContext, wi: string) { const r = await x(ctx).query<Row>('SELECT * FROM work.workflows WHERE work_item_id = $1 ORDER BY created_at DESC LIMIT 1', [wi]); return r.rows[0] ? toWorkflow(r.rows[0]) : null; }
  async replaceWorkflowDescriptor(ctx: TxContext, id: string, expectedHash: string, d: WorkflowDescriptor, hash: string, at: string) {
    return (await x(ctx).query(`UPDATE work.workflows SET descriptor = $3, profile_hash = $4, updated_at = $5 WHERE workflow_id = $1 AND profile_hash = $2 AND status = 'sealed'`, [id, expectedHash, JSON.stringify(d), hash, at])).rowCount === 1;
  }
  async updateWorkflowStatus(ctx: TxContext, id: string, from: WorkflowStatus, to: WorkflowStatus, at: string) {
    return (await x(ctx).query('UPDATE work.workflows SET status = $3, updated_at = $4 WHERE workflow_id = $1 AND status = $2', [id, from, to, at])).rowCount === 1;
  }

  async insertTasks(ctx: TxContext, tasks: TaskRecord[]) {
    const t = x(ctx);
    for (const k of tasks) {
      const contract: ContractJson = { acceptanceRefs: k.acceptanceRefs, ...(k.outputContract ? { outputContract: k.outputContract } : {}), ...(k.description ? { description: k.description } : {}), ...(k.contract !== undefined ? { contract: k.contract } : {}) };
      await t.query(`INSERT INTO work.tasks (task_id, tenant_id, workflow_id, work_item_id, node_id, title, node_kind, role, side_effect_class, effect_policy, contract, contract_hash,
           status, verification_status, proof_level, attempt, max_attempts, budget, spent, ownership_paths, priority, blocked, fencing_token, gate_summary, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
        [k.taskId, k.tenantId, k.workflowId, k.workItemId, k.nodeId, k.title, k.nodeKind, k.role ?? null, k.sideEffectClass, JSON.stringify(k.effectPolicy), JSON.stringify(contract), k.contractHash ?? null,
          k.status, k.verificationStatus, k.proofLevel ?? null, k.attempt, k.maxAttempts, JSON.stringify(k.budget), JSON.stringify(k.spent), k.ownershipPaths, k.priority, k.blocked, k.fencingToken ?? null,
          k.gateSummary ? JSON.stringify(k.gateSummary) : null, k.updatedAt]);
    }
    for (const k of tasks) for (const d of k.dependsOn) await t.query('INSERT INTO work.task_deps (task_id, depends_on, tenant_id) VALUES ($1,$2,$3)', [k.taskId, d, k.tenantId]);
  }
  async deleteTasksOfWorkflow(ctx: TxContext, workflowId: string) { await x(ctx).query('DELETE FROM work.tasks WHERE workflow_id = $1', [workflowId]); }
  private async deps(t: SqlExecutor, ids: string[]) {
    const m = new Map<string, string[]>(ids.map((id) => [id, []]));
    if (!ids.length) return m;
    for (const r of (await t.query<{ task_id: string; depends_on: string }>('SELECT task_id, depends_on FROM work.task_deps WHERE task_id = ANY($1::text[]) ORDER BY depends_on', [ids])).rows) m.get(r.task_id)?.push(r.depends_on);
    return m;
  }
  async getTask(ctx: TxContext, id: string) {
    const r = await x(ctx).query<Row>('SELECT * FROM work.tasks WHERE task_id = $1', [id]);
    return r.rows[0] ? toTask(r.rows[0], (await this.deps(x(ctx), [id])).get(id) ?? []) : null;
  }
  async listTasks(ctx: TxContext, workflowId: string) {
    const r = await x(ctx).query<Row>('SELECT * FROM work.tasks WHERE workflow_id = $1 ORDER BY task_id', [workflowId]);
    const deps = await this.deps(x(ctx), r.rows.map((y) => String(y.task_id)));
    return r.rows.map((y) => toTask(y, deps.get(String(y.task_id)) ?? []));
  }
  async updateTask(ctx: TxContext, id: string, expected: TaskStatus, patch: TaskPatch, at: string) {
    const cols: Record<string, unknown> = {};
    if (patch.status !== undefined) cols.status = patch.status;
    if (patch.verificationStatus !== undefined) cols.verification_status = patch.verificationStatus;
    if (patch.proofLevel !== undefined) cols.proof_level = patch.proofLevel;
    if (patch.attempt !== undefined) cols.attempt = patch.attempt;
    if (patch.fencingToken !== undefined) cols.fencing_token = patch.fencingToken;
    if (patch.gateSummary !== undefined) cols.gate_summary = JSON.stringify(patch.gateSummary);
    if (patch.priority !== undefined) cols.priority = patch.priority;
    if (patch.blocked !== undefined) cols.blocked = patch.blocked;
    if (patch.spent !== undefined) cols.spent = JSON.stringify(patch.spent);
    if (patch.contractHash !== undefined) cols.contract_hash = patch.contractHash;
    const keys = Object.keys(cols);
    const params: unknown[] = [id, expected, at, ...keys.map((k) => cols[k])];
    const sets = ['updated_at = $3', ...keys.map((k, i) => `${k} = $${i + 4}`)];
    if (patch.contract !== undefined) { params.push(JSON.stringify(patch.contract ?? null)); sets.push(`contract = jsonb_set(coalesce(contract, '{}'::jsonb), '{contract}', $${params.length}::jsonb)`); }
    const r = await x(ctx).query(`UPDATE work.tasks SET ${sets.join(', ')} WHERE task_id = $1 AND status = $2`, params);
    return r.rowCount === 1 ? this.getTask(ctx, id) : null;
  }

  async getLease(ctx: TxContext, taskId: string) { const r = await x(ctx).query<Row>('SELECT * FROM work.task_leases WHERE task_id = $1', [taskId]); return r.rows[0] ? toLease(r.rows[0]) : null; }
  async nextFencingToken(ctx: TxContext) { return Number((await x(ctx).query<{ t: string }>(`SELECT nextval('work.fencing_seq') AS t`)).rows[0]!.t); }
  async casLease(ctx: TxContext, expected: number | null, l: Lease) {
    if (expected === null) {
      return (await x(ctx).query(`INSERT INTO work.task_leases (task_id, tenant_id, holder, fencing_token, heartbeat_at, expires_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (task_id) DO NOTHING`,
        [l.taskId, l.tenantId, l.holder, l.fencingToken, l.heartbeatAt, l.expiresAt])).rowCount === 1;
    }
    return (await x(ctx).query('UPDATE work.task_leases SET holder = $3, fencing_token = $4, heartbeat_at = $5, expires_at = $6 WHERE task_id = $1 AND fencing_token = $2',
      [l.taskId, expected, l.holder, l.fencingToken, l.heartbeatAt, l.expiresAt])).rowCount === 1;
  }
  async deleteLease(ctx: TxContext, taskId: string, token: number) { return (await x(ctx).query('DELETE FROM work.task_leases WHERE task_id = $1 AND fencing_token = $2', [taskId, token])).rowCount === 1; }
  async listExpiredLeases(ctx: TxContext, now: string) { return (await x(ctx).query<Row>('SELECT * FROM work.task_leases WHERE expires_at <= $1 ORDER BY task_id', [now])).rows.map(toLease); }

  async recordPlanApproval(ctx: TxContext, a: { approvalId: string; workflowId: string; profileHash: string; approvedBy: string; approvedAt: string }) {
    await x(ctx).query('INSERT INTO work.plan_approvals (approval_id, tenant_id, workflow_id, profile_hash, approved_by, approved_at) VALUES ($1,$2,$3,$4,$5,$6)', [a.approvalId, ctx.tenantId, a.workflowId, a.profileHash, a.approvedBy, a.approvedAt]);
  }
  async getPlanApproval(ctx: TxContext, workflowId: string) {
    const r = await x(ctx).query<Row>('SELECT * FROM work.plan_approvals WHERE workflow_id = $1', [workflowId]);
    const y = r.rows[0];
    return y ? { approvalId: String(y.approval_id), profileHash: String(y.profile_hash), approvedBy: String(y.approved_by), approvedAt: iso(y.approved_at) } : null;
  }
}
