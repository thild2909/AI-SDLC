/** InboxStore implementations: PostgreSQL (exec.inbox_items, evidence.approvals/approval_decisions, exec.interventions) and in-memory. */
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { InMemoryTx, type TxContext } from '../common/tx.js';
import { iso, json, optIso } from '../common/util.js';
import { toApproval } from '../evidence/pg-repo.js';
import type { ApprovalDecision, ApprovalRow, InboxItem, InboxKind, InboxStatus, InboxStore, InterventionFilter, InterventionRecord } from './types.js';

type Row = Record<string, unknown>;
const toItem = (r: Row): InboxItem => {
  const i: InboxItem = {
    itemId: String(r.item_id), tenantId: String(r.tenant_id), kind: r.kind as InboxKind, status: r.status as InboxStatus, title: String(r.title), requestedBy: String(r.requested_by),
    payload: json(r.payload), slaDueAt: iso(r.sla_due_at), expiresAt: iso(r.expires_at), escalationLevel: Number(r.escalation_level), createdAt: iso(r.created_at),
  };
  if (r.project_id) i.projectId = String(r.project_id);
  if (r.work_item_id) i.workItemId = String(r.work_item_id);
  if (r.task_id) i.taskId = String(r.task_id);
  if (r.assignee) i.assignee = String(r.assignee);
  if (r.response) i.response = json(r.response);
  if (r.approval_id) i.approvalId = String(r.approval_id);
  const ea = optIso(r.escalated_at); if (ea) i.escalatedAt = ea;
  const ra = optIso(r.resolved_at); if (ra) i.resolvedAt = ra;
  return i;
};
const toIntervention = (r: Row): InterventionRecord => ({
  interventionId: String(r.intervention_id), tenantId: String(r.tenant_id), type: r.type as InterventionRecord['type'], actor: String(r.actor), reasonCode: r.reason_code as InterventionRecord['reasonCode'], createdAt: iso(r.created_at),
  ...(r.task_id ? { taskId: String(r.task_id) } : {}), ...(r.work_item_id ? { workItemId: String(r.work_item_id) } : {}), ...(r.linked_attribution ? { linkedAttribution: String(r.linked_attribution) } : {}),
  ...(r.duration_min !== null && r.duration_min !== undefined ? { durationMin: Number(r.duration_min) } : {}), ...(r.payload_ref ? { payloadRef: String(r.payload_ref) } : {}),
});

export class PgInboxStore implements InboxStore {
  constructor(private readonly db: Db) {}
  private x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgInboxStore requires a transaction context'); return ctx.tx; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) return fn(outer);
    return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx }));
  }
  async insertItem(ctx: TxContext, i: InboxItem) {
    await this.x(ctx).query(`INSERT INTO exec.inbox_items (item_id, tenant_id, kind, status, title, project_id, work_item_id, task_id, requested_by, assignee, payload, response, approval_id, sla_due_at, expires_at, escalated_at, escalation_level, created_at, resolved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [i.itemId, i.tenantId, i.kind, i.status, i.title, i.projectId ?? null, i.workItemId ?? null, i.taskId ?? null, i.requestedBy, i.assignee ?? null, JSON.stringify(i.payload), i.response ? JSON.stringify(i.response) : null,
        i.approvalId ?? null, i.slaDueAt, i.expiresAt, i.escalatedAt ?? null, i.escalationLevel, i.createdAt, i.resolvedAt ?? null]);
  }
  async getItem(ctx: TxContext, id: string) { const r = await this.x(ctx).query<Row>('SELECT * FROM exec.inbox_items WHERE item_id = $1', [id]); return r.rows[0] ? toItem(r.rows[0]) : null; }
  async getItemByApproval(ctx: TxContext, id: string) { const r = await this.x(ctx).query<Row>('SELECT * FROM exec.inbox_items WHERE approval_id = $1', [id]); return r.rows[0] ? toItem(r.rows[0]) : null; }
  async updateItem(ctx: TxContext, i: InboxItem, expected: { status: InboxStatus; escalationLevel: number }) {
    const r = await this.x(ctx).query(`UPDATE exec.inbox_items SET status = $4, assignee = $5, response = $6, escalated_at = $7, escalation_level = $8, resolved_at = $9, sla_due_at = $10
       WHERE item_id = $1 AND status = $2 AND escalation_level = $3`,
      [i.itemId, expected.status, expected.escalationLevel, i.status, i.assignee ?? null, i.response ? JSON.stringify(i.response) : null, i.escalatedAt ?? null, i.escalationLevel, i.resolvedAt ?? null, i.slaDueAt]);
    return r.rowCount === 1;
  }
  async listItems(ctx: TxContext, f: { status?: InboxStatus; kind?: InboxKind; assignee?: string; taskId?: string; workItemId?: string }) {
    const where: string[] = []; const params: unknown[] = [];
    const add = (col: string, v: unknown) => { params.push(v); where.push(`${col} = $${params.length}`); };
    if (f.status) add('status', f.status); if (f.kind) add('kind', f.kind); if (f.assignee) add('assignee', f.assignee); if (f.taskId) add('task_id', f.taskId); if (f.workItemId) add('work_item_id', f.workItemId);
    return (await this.x(ctx).query<Row>(`SELECT * FROM exec.inbox_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY sla_due_at, item_id`, params)).rows.map(toItem);
  }
  async insertApproval(ctx: TxContext, a: ApprovalRow) {
    await this.x(ctx).query(`INSERT INTO evidence.approvals (approval_id, tenant_id, task_id, work_item_id, action, side_effect_class, package_hash, package, requested_by, approver, decision, rationale, second_approver, record_hash, requested_at, decided_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [a.approvalId, a.tenantId, a.taskId ?? null, a.workItemId ?? null, a.action, a.sideEffectClass, a.packageHash, JSON.stringify(a.package), a.requestedBy, a.approver ?? null, a.decision ?? null,
        a.rationale ?? null, a.secondApprover ?? null, a.recordHash ?? null, a.requestedAt, a.decidedAt ?? null, a.expiresAt]);
  }
  async getApproval(ctx: TxContext, id: string) {
    const r = (await this.x(ctx).query<Row>('SELECT * FROM evidence.approvals WHERE approval_id = $1', [id])).rows[0];
    return r ? { ...toApproval(r), package: json(r.package), ...(r.record_hash ? { recordHash: String(r.record_hash) } : {}) } as ApprovalRow : null;
  }
  async updateApproval(ctx: TxContext, a: ApprovalRow, expectedApprover: string | undefined) {
    const r = await this.x(ctx).query(`UPDATE evidence.approvals SET approver = $3, second_approver = $4, decision = $5, rationale = $6, decided_at = $7, record_hash = $8
       WHERE approval_id = $1 AND decision IS NULL AND approver IS NOT DISTINCT FROM $2`,
      [a.approvalId, expectedApprover ?? null, a.approver ?? null, a.secondApprover ?? null, a.decision ?? null, a.rationale ?? null, a.decidedAt ?? null, a.recordHash ?? null]);
    return r.rowCount === 1;
  }
  async insertDecision(ctx: TxContext, d: ApprovalDecision) {
    try {
      await this.x(ctx).query('INSERT INTO evidence.approval_decisions (approval_id, tenant_id, approver, decision, rationale, package_hash, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [d.approvalId, d.tenantId, d.approver, d.decision, d.rationale, d.packageHash, d.decidedAt]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new PlatformError('PERMISSION_DENIED', `${d.approver} already decided ${d.approvalId}`, 'DUPLICATE_APPROVER');
      throw e;
    }
  }
  async listDecisions(ctx: TxContext, id: string) {
    return (await this.x(ctx).query<Row>('SELECT * FROM evidence.approval_decisions WHERE approval_id = $1 ORDER BY decided_at, approver', [id])).rows.map((r) => ({
      approvalId: String(r.approval_id), tenantId: String(r.tenant_id), approver: String(r.approver), decision: r.decision as ApprovalDecision['decision'], rationale: String(r.rationale), packageHash: String(r.package_hash), decidedAt: iso(r.decided_at),
    }));
  }
  async insertIntervention(ctx: TxContext, iv: InterventionRecord) {
    await this.x(ctx).query(`INSERT INTO exec.interventions (intervention_id, tenant_id, task_id, work_item_id, type, actor, reason_code, linked_attribution, duration_min, payload_ref, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [iv.interventionId, iv.tenantId, iv.taskId ?? null, iv.workItemId ?? null, iv.type, iv.actor, iv.reasonCode, iv.linkedAttribution ?? null, iv.durationMin ?? null, iv.payloadRef ?? null, iv.createdAt]);
  }
  async listInterventions(ctx: TxContext, f: InterventionFilter) {
    const where: string[] = []; const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (f.taskId) add('task_id = ?', f.taskId); if (f.workItemId) add('work_item_id = ?', f.workItemId); if (f.since) add('created_at >= ?', f.since); if (f.until) add('created_at < ?', f.until);
    return (await this.x(ctx).query<Row>(`SELECT * FROM exec.interventions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, intervention_id`, params)).rows.map(toIntervention);
  }
}

interface TenantData { items: Map<string, InboxItem>; approvals: Map<string, ApprovalRow>; decisions: ApprovalDecision[]; interventions: InterventionRecord[] }
const c = <T>(v: T): T => structuredClone(v);
export class InMemoryInboxStore implements InboxStore {
  private readonly tx = new InMemoryTx(new Map<string, TenantData>());
  private t(ctx: TxContext) { let d = this.tx.data.get(ctx.tenantId); if (!d) { d = { items: new Map(), approvals: new Map(), decisions: [], interventions: [] }; this.tx.data.set(ctx.tenantId, d); } return d; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext) { return this.tx.run(tenantId, fn, outer); }
  async insertItem(ctx: TxContext, i: InboxItem) { this.t(ctx).items.set(i.itemId, c(i)); }
  async getItem(ctx: TxContext, id: string) { const i = this.t(ctx).items.get(id); return i ? c(i) : null; }
  async getItemByApproval(ctx: TxContext, id: string) { const i = [...this.t(ctx).items.values()].find((x) => x.approvalId === id); return i ? c(i) : null; }
  async updateItem(ctx: TxContext, i: InboxItem, e: { status: InboxStatus; escalationLevel: number }) {
    const cur = this.t(ctx).items.get(i.itemId); if (!cur || cur.status !== e.status || cur.escalationLevel !== e.escalationLevel) return false;
    this.t(ctx).items.set(i.itemId, c(i)); return true;
  }
  async listItems(ctx: TxContext, f: { status?: InboxStatus; kind?: InboxKind; assignee?: string; taskId?: string; workItemId?: string }) {
    return [...this.t(ctx).items.values()].filter((i) => (!f.status || i.status === f.status) && (!f.kind || i.kind === f.kind) && (!f.assignee || i.assignee === f.assignee) && (!f.taskId || i.taskId === f.taskId) && (!f.workItemId || i.workItemId === f.workItemId))
      .sort((a, b) => a.slaDueAt.localeCompare(b.slaDueAt) || a.itemId.localeCompare(b.itemId)).map(c);
  }
  async insertApproval(ctx: TxContext, a: ApprovalRow) { this.t(ctx).approvals.set(a.approvalId, c(a)); }
  async getApproval(ctx: TxContext, id: string) { const a = this.t(ctx).approvals.get(id); return a ? c(a) : null; }
  async updateApproval(ctx: TxContext, a: ApprovalRow, expected: string | undefined) {
    const cur = this.t(ctx).approvals.get(a.approvalId);
    if (!cur || cur.decision !== undefined || cur.approver !== expected) return false;
    // mirror DB CHECKs: approver ≠ requester; SE4 approved needs a distinct second approver
    // (0029: AI-drafted spec:/plan: approvals may be decided by the submitter; the tier rule lives in the service)
    if (a.approver && a.approver === a.requestedBy && !/^(spec|plan|design_review|development_review|qa_signoff|release|discovery_signoff):/.test(a.action)) throw new PlatformError('BAD_INPUT', 'check violated: approver = requester');
    if (a.decision === 'approved' && a.sideEffectClass === 'SE4' && (!a.secondApprover || a.secondApprover === a.approver)) throw new PlatformError('BAD_INPUT', 'check violated: SE4 needs two distinct approvers');
    this.t(ctx).approvals.set(a.approvalId, c(a)); return true;
  }
  async insertDecision(ctx: TxContext, d: ApprovalDecision) {
    if (this.t(ctx).decisions.some((x) => x.approvalId === d.approvalId && x.approver === d.approver)) throw new PlatformError('PERMISSION_DENIED', `${d.approver} already decided ${d.approvalId}`, 'DUPLICATE_APPROVER');
    this.t(ctx).decisions.push(c(d));
  }
  async listDecisions(ctx: TxContext, id: string) { return this.t(ctx).decisions.filter((d) => d.approvalId === id).map(c); }
  async insertIntervention(ctx: TxContext, iv: InterventionRecord) { this.t(ctx).interventions.push(c(iv)); }
  async listInterventions(ctx: TxContext, f: InterventionFilter) {
    return this.t(ctx).interventions.filter((i) => (!f.taskId || i.taskId === f.taskId) && (!f.workItemId || i.workItemId === f.workItemId) && (!f.since || i.createdAt >= f.since) && (!f.until || i.createdAt < f.until)).map(c);
  }
}
