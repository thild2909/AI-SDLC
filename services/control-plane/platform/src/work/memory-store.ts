/** In-memory WorkStore for unit tests: serialised transactions with snapshot rollback (same CAS semantics as Pg). */
import type { DecidedBy, RiskTier, SpecBody, SpecVersionStatus, TaskStatus, WorkItemStatus, WorkflowDescriptor } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { InMemoryTx, type TxContext } from '../common/tx.js';
import type { AcAmendment, AutopilotPatch, BacklogPatch, Lease, SpecRecord, SpecVersionRecord, TaskPatch, TaskRecord, WorkItemListQuery, WorkItemRecord, WorkStore, WorkflowRecord, WorkflowStatus } from './types.js';

interface TenantData {
  workItems: Map<string, WorkItemRecord>; specs: Map<string, SpecRecord>; versions: Map<string, SpecVersionRecord>; amendments: AcAmendment[];
  workflows: Map<string, WorkflowRecord>; tasks: Map<string, TaskRecord>; leases: Map<string, Lease>;
  planApprovals: Map<string, { approvalId: string; profileHash: string; approvedBy: string; approvedAt: string }>;
}
const empty = (): TenantData => ({ workItems: new Map(), specs: new Map(), versions: new Map(), amendments: [], workflows: new Map(), tasks: new Map(), leases: new Map(), planApprovals: new Map() });
const vkey = (s: string, v: number) => `${s}#${v}`;
const c = <T>(v: T): T => structuredClone(v);

export class InMemoryWorkStore implements WorkStore {
  private readonly tx = new InMemoryTx(new Map<string, TenantData>());
  private fencing = 0;
  private t(ctx: TxContext): TenantData { let d = this.tx.data.get(ctx.tenantId); if (!d) { d = empty(); this.tx.data.set(ctx.tenantId, d); } return d; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext) {
    if (outer && outer.tenantId !== tenantId) throw new PlatformError('BAD_INPUT', 'outer transaction belongs to another tenant');
    return this.tx.run(tenantId, fn, outer);
  }

  async insertWorkItem(ctx: TxContext, w: WorkItemRecord) { if (this.t(ctx).workItems.has(w.workItemId)) throw new PlatformError('BUSY', 'exists'); this.t(ctx).workItems.set(w.workItemId, c(w)); }
  async getWorkItem(ctx: TxContext, id: string) { const w = this.t(ctx).workItems.get(id); return w ? c(w) : null; }
  async listWorkItems(ctx: TxContext, q: WorkItemListQuery) {
    return [...this.t(ctx).workItems.values()].filter((w) => (!q.projectId || w.projectId === q.projectId) && (!q.status || w.status === q.status) && (!q.riskTier || w.riskTier === q.riskTier)
      && (!q.level || (w.level ?? 'story') === q.level) && (q.parentWorkItemId === undefined || (w.parentWorkItemId ?? null) === q.parentWorkItemId)).map(c);
  }
  async updateWorkItemBacklog(ctx: TxContext, id: string, p: BacklogPatch, at: string) {
    const w = this.t(ctx).workItems.get(id); if (!w) return false;
    if (p.parentWorkItemId !== undefined) { if (p.parentWorkItemId === null) delete w.parentWorkItemId; else w.parentWorkItemId = p.parentWorkItemId; }
    if (p.priority !== undefined) { if (p.priority === null) delete w.priority; else w.priority = p.priority; }
    if (p.valueScore !== undefined) { if (p.valueScore === null) delete w.valueScore; else w.valueScore = p.valueScore; }
    if (p.title !== undefined) w.title = p.title;
    if (p.description !== undefined) w.description = p.description;
    w.updatedAt = at;
    return true;
  }
  async updateWorkItemStatus(ctx: TxContext, id: string, from: WorkItemStatus, to: WorkItemStatus, at: string) {
    const w = this.t(ctx).workItems.get(id); if (!w || w.status !== from) return false; w.status = to; w.updatedAt = at; return true;
  }
  async setWorkItemAutopilot(ctx: TxContext, id: string, p: AutopilotPatch) {
    const w = this.t(ctx).workItems.get(id); if (!w) return false;
    w.autopilot = p.enabled; w.autopilotBy = p.by; w.updatedAt = p.at;
    if (p.enabled) w.autopilotSince = p.at; else delete w.autopilotSince;
    return true;
  }
  async setWorkItemRiskTier(ctx: TxContext, id: string, p: { tier: RiskTier; decidedBy: DecidedBy; at: string }) {
    const w = this.t(ctx).workItems.get(id); if (!w) return false;
    w.riskTier = p.tier; w.riskDecidedBy = p.decidedBy; w.updatedAt = p.at;
    return true;
  }
  async insertSpec(ctx: TxContext, s: SpecRecord) { this.t(ctx).specs.set(s.specId, c(s)); }
  async getSpec(ctx: TxContext, id: string) { const s = this.t(ctx).specs.get(id); return s ? c(s) : null; }
  async getSpecByWorkItem(ctx: TxContext, wi: string) { const s = [...this.t(ctx).specs.values()].find((x) => x.workItemId === wi); return s ? c(s) : null; }
  async setSpecCurrentVersion(ctx: TxContext, id: string, v: number) { const s = this.t(ctx).specs.get(id); if (s) s.currentVersion = v; }
  async insertSpecVersion(ctx: TxContext, v: SpecVersionRecord) { if (this.t(ctx).versions.has(vkey(v.specId, v.version))) throw new PlatformError('BUSY', 'exists'); this.t(ctx).versions.set(vkey(v.specId, v.version), c(v)); }
  async getSpecVersion(ctx: TxContext, id: string, v: number) { const x = this.t(ctx).versions.get(vkey(id, v)); return x ? c(x) : null; }
  async listSpecVersions(ctx: TxContext, id: string) { return [...this.t(ctx).versions.values()].filter((v) => v.specId === id).sort((a, b) => a.version - b.version).map(c); }
  async updateDraftBody(ctx: TxContext, id: string, v: number, body: SpecBody, hash: string) { const x = this.t(ctx).versions.get(vkey(id, v)); if (!x || x.status !== 'draft') return false; x.body = c(body); x.contentHash = hash; return true; }
  async updateSpecVersionStatus(ctx: TxContext, id: string, v: number, from: SpecVersionStatus, to: SpecVersionStatus, approval?: { approvedBy: string; approvedAt: string }) {
    const x = this.t(ctx).versions.get(vkey(id, v)); if (!x || x.status !== from) return false; x.status = to;
    if (approval) { x.approvedBy = approval.approvedBy; x.approvedAt = approval.approvedAt; }
    return true;
  }
  async setReplayScore(ctx: TxContext, id: string, v: number, s: number) { const x = this.t(ctx).versions.get(vkey(id, v)); if (x) x.replayScore = s; }
  async insertAmendment(ctx: TxContext, a: AcAmendment) { this.t(ctx).amendments.push(c(a)); }
  async listAmendments(ctx: TxContext, specId: string) { return this.t(ctx).amendments.filter((a) => a.specId === specId).map(c); }
  async insertWorkflow(ctx: TxContext, w: WorkflowRecord) { this.t(ctx).workflows.set(w.workflowId, c(w)); }
  async getWorkflow(ctx: TxContext, id: string) { const w = this.t(ctx).workflows.get(id); return w ? c(w) : null; }
  async getWorkflowByWorkItem(ctx: TxContext, wi: string) { const w = [...this.t(ctx).workflows.values()].filter((x) => x.workItemId === wi).pop(); return w ? c(w) : null; }
  async replaceWorkflowDescriptor(ctx: TxContext, id: string, expected: string, d: WorkflowDescriptor, hash: string, at: string) {
    const w = this.t(ctx).workflows.get(id); if (!w || w.status !== 'sealed' || w.profileHash !== expected) return false;
    w.descriptor = c(d); w.profileHash = hash; w.updatedAt = at; return true;
  }
  async updateWorkflowStatus(ctx: TxContext, id: string, from: WorkflowStatus, to: WorkflowStatus, at: string) { const w = this.t(ctx).workflows.get(id); if (!w || w.status !== from) return false; w.status = to; w.updatedAt = at; return true; }
  async insertTasks(ctx: TxContext, tasks: TaskRecord[]) { for (const t of tasks) this.t(ctx).tasks.set(t.taskId, c(t)); }
  async deleteTasksOfWorkflow(ctx: TxContext, wf: string) { const d = this.t(ctx); for (const [id, t] of d.tasks) if (t.workflowId === wf) { d.tasks.delete(id); d.leases.delete(id); } }
  async getTask(ctx: TxContext, id: string) { const t = this.t(ctx).tasks.get(id); return t ? c(t) : null; }
  async listTasks(ctx: TxContext, wf: string) { return [...this.t(ctx).tasks.values()].filter((t) => t.workflowId === wf).map(c); }
  async updateTask(ctx: TxContext, id: string, expected: TaskStatus, patch: TaskPatch, at: string) {
    const t = this.t(ctx).tasks.get(id); if (!t || t.status !== expected) return null;
    const next: TaskRecord = { ...t, ...c(patch), updatedAt: at };
    // mirrors the DB CHECK (defence in depth for "completed only with passing gates")
    if (next.status === 'completed' && (!next.gateSummary || next.verificationStatus !== 'verified')) throw new PlatformError('BAD_INPUT', 'store invariant: completed requires gate summary and verified status', 'GUARD_FAILED');
    this.t(ctx).tasks.set(id, next);
    return c(next);
  }
  async getLease(ctx: TxContext, id: string) { const l = this.t(ctx).leases.get(id); return l ? c(l) : null; }
  async nextFencingToken() { return ++this.fencing; }
  async casLease(ctx: TxContext, expected: number | null, l: Lease) {
    const d = this.t(ctx); if (!d.tasks.has(l.taskId)) throw new PlatformError('NOT_FOUND', `task ${l.taskId} not found`);
    if ((d.leases.get(l.taskId)?.fencingToken ?? null) !== expected) return false;
    d.leases.set(l.taskId, c(l)); return true;
  }
  async deleteLease(ctx: TxContext, id: string, token: number) { const d = this.t(ctx); if (d.leases.get(id)?.fencingToken !== token) return false; d.leases.delete(id); return true; }
  async listExpiredLeases(ctx: TxContext, now: string) { const n = new Date(now).getTime(); return [...this.t(ctx).leases.values()].filter((l) => new Date(l.expiresAt).getTime() <= n).map(c); }
  async recordPlanApproval(ctx: TxContext, a: { approvalId: string; workflowId: string; profileHash: string; approvedBy: string; approvedAt: string }) { this.t(ctx).planApprovals.set(a.workflowId, { approvalId: a.approvalId, profileHash: a.profileHash, approvedBy: a.approvedBy, approvedAt: a.approvedAt }); }
  async getPlanApproval(ctx: TxContext, wf: string) { const a = this.t(ctx).planApprovals.get(wf); return a ? c(a) : null; }
}
