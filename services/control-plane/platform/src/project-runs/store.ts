/** Persistence of project runs (work.project_runs), the autonomy decision log (work.autonomy_decisions) and the project autonomy mode (0045). */
import { createHash } from 'node:crypto';
import type { SqlExecutor } from '../db/db.js';
import { iso, json } from '../common/util.js';
import type { AutonomyMode, BusinessSubtype, DecisionClass, DecisionOutcome } from './autonomy.js';

export const RUN_STATUSES = ['starting', 'running', 'waiting_user', 'done', 'failed', 'cancelled', 'stopped'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['starting', 'running', 'waiting_user']);

/** Stop conditions of a run (ProjectLifecycle checks them between steps). */
export interface RunBudget {
  maxUsd?: number; maxTokens?: number; deadlineAt?: string;
  /** Scheduling rounds (poll / submit cycles) before the run stops and asks. */
  maxRounds?: number;
  /** Automatic rework rounds per story before escalating to the requester. */
  maxReworkPerStory?: number;
  /** Stories in flight at once. */
  wipLimit?: number;
  /** Also deliver `should` stories when budget and time allow (default true). */
  includeShould?: boolean;
}
export interface PhaseEntry { phase: string; at: string; note?: string }
export interface ProjectRunRecord {
  runId: string; tenantId: string; projectId: string; epicWorkItemId: string | null; title: string; request: string; mode: AutonomyMode;
  status: RunStatus; phase: string; workflowId: string | null; workflowRunId: string | null; budget: RunBudget; detail: Record<string, unknown> & { phases?: PhaseEntry[] };
  delivery: Record<string, unknown> | null; prdConfirmedAt: string | null; prdConfirmedBy: string | null; statusReason: string | null;
  requestedBy: string; createdAt: string; updatedAt: string; finishedAt: string | null;
}
export interface AutonomyDecisionRecord {
  decisionId: string; tenantId: string; projectId: string | null; runId: string | null; workItemId: string | null; inboxItemId: string | null;
  action: string; decisionClass: DecisionClass; subtype: BusinessSubtype | null; rule: string; outcome: DecisionOutcome; mode: AutonomyMode;
  reversible: boolean; evidence: Record<string, unknown>; reason: string; decidedBy: string; createdAt: string;
}
export type NewAutonomyDecision = Omit<AutonomyDecisionRecord, 'decisionId' | 'createdAt' | 'tenantId'> & { decisionId?: string };

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const toRun = (r: Row): ProjectRunRecord => ({
  runId: String(r.run_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), epicWorkItemId: s(r.epic_work_item_id), title: String(r.title), request: String(r.request),
  mode: r.mode as AutonomyMode, status: r.status as RunStatus, phase: String(r.phase), workflowId: s(r.workflow_id), workflowRunId: s(r.workflow_run_id),
  budget: json<RunBudget>(r.budget ?? {}), detail: json<ProjectRunRecord['detail']>(r.detail ?? {}), delivery: r.delivery ? json<Record<string, unknown>>(r.delivery) : null,
  prdConfirmedAt: r.prd_confirmed_at ? iso(r.prd_confirmed_at) : null, prdConfirmedBy: s(r.prd_confirmed_by), statusReason: s(r.status_reason), requestedBy: String(r.requested_by),
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), finishedAt: r.finished_at ? iso(r.finished_at) : null,
});
const toDecision = (r: Row): AutonomyDecisionRecord => ({
  decisionId: String(r.decision_id), tenantId: String(r.tenant_id), projectId: s(r.project_id), runId: s(r.run_id), workItemId: s(r.work_item_id), inboxItemId: s(r.inbox_item_id),
  action: String(r.action), decisionClass: r.decision_class as DecisionClass, subtype: (r.subtype as BusinessSubtype | null) ?? null, rule: String(r.rule), outcome: r.outcome as DecisionOutcome,
  mode: r.mode as AutonomyMode, reversible: r.reversible === true, evidence: json<Record<string, unknown>>(r.evidence ?? {}), reason: String(r.reason ?? ''), decidedBy: String(r.decided_by), createdAt: iso(r.created_at),
});

/** Deterministic id: the same (item | action, outcome) is logged once (retries, replicas, restarts). */
export function decisionIdOf(d: Pick<NewAutonomyDecision, 'inboxItemId' | 'action' | 'outcome' | 'runId' | 'workItemId'>, key?: string): string {
  const basis = key ?? `${d.inboxItemId ?? ''}|${d.runId ?? ''}|${d.workItemId ?? ''}|${d.action}|${d.outcome}`;
  return `ad_${createHash('sha256').update(basis).digest('hex').slice(0, 26)}`;
}

export const RUN_PATCH_COLUMNS = { status: 'status', phase: 'phase', workflowId: 'workflow_id', workflowRunId: 'workflow_run_id', epicWorkItemId: 'epic_work_item_id', statusReason: 'status_reason', prdConfirmedAt: 'prd_confirmed_at', prdConfirmedBy: 'prd_confirmed_by', finishedAt: 'finished_at' } as const;
export type RunPatch = Partial<Pick<ProjectRunRecord, keyof typeof RUN_PATCH_COLUMNS>> & { detail?: Record<string, unknown>; delivery?: Record<string, unknown> };

export class PgProjectRunStore {
  async insertRun(tx: SqlExecutor, r: ProjectRunRecord): Promise<void> {
    await tx.query(
      `INSERT INTO work.project_runs (run_id, tenant_id, project_id, epic_work_item_id, title, request, mode, status, phase, workflow_id, workflow_run_id, budget, detail, requested_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$15)`,
      [r.runId, r.tenantId, r.projectId, r.epicWorkItemId, r.title, r.request, r.mode, r.status, r.phase, r.workflowId, r.workflowRunId, JSON.stringify(r.budget), JSON.stringify(r.detail), r.requestedBy, r.createdAt]);
  }
  async getRun(tx: SqlExecutor, runId: string, forUpdate = false): Promise<ProjectRunRecord | null> {
    const r = await tx.query<Row>(`SELECT * FROM work.project_runs WHERE run_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [runId]);
    return r.rows[0] ? toRun(r.rows[0]) : null;
  }
  async listRuns(tx: SqlExecutor, projectId: string, limit = 20): Promise<ProjectRunRecord[]> {
    return (await tx.query<Row>('SELECT * FROM work.project_runs WHERE project_id = $1 ORDER BY created_at DESC, run_id DESC LIMIT $2', [projectId, limit])).rows.map(toRun);
  }
  async activeRun(tx: SqlExecutor, projectId: string): Promise<ProjectRunRecord | null> {
    const r = await tx.query<Row>(`SELECT * FROM work.project_runs WHERE project_id = $1 AND status IN ('starting','running','waiting_user') ORDER BY created_at DESC LIMIT 1`, [projectId]);
    return r.rows[0] ? toRun(r.rows[0]) : null;
  }
  /** Latest run whose epic is one of `ids` (the parent chain of a work item). */
  async runOfEpics(tx: SqlExecutor, ids: string[]): Promise<ProjectRunRecord | null> {
    if (!ids.length) return null;
    const r = await tx.query<Row>('SELECT * FROM work.project_runs WHERE epic_work_item_id = ANY($1) ORDER BY created_at DESC LIMIT 1', [ids]);
    return r.rows[0] ? toRun(r.rows[0]) : null;
  }
  /** Patches columns; `detail` is merged (shallow) into the stored JSON; `phase` appends to the phase timeline. */
  async patchRun(tx: SqlExecutor, runId: string, p: RunPatch, at: string, note?: string): Promise<void> {
    const sets: string[] = ['updated_at = $2']; const params: unknown[] = [runId, at];
    for (const [k, col] of Object.entries(RUN_PATCH_COLUMNS)) {
      const v = (p as Record<string, unknown>)[k];
      if (v === undefined) continue;
      params.push(v); sets.push(`${col} = $${params.length}`);
    }
    if (p.delivery) { params.push(JSON.stringify(p.delivery)); sets.push(`delivery = $${params.length}::jsonb`); }
    // detail: shallow merge, then (phase change) append to the timeline — one assignment per statement
    let detail = 'detail';
    if (p.detail) { params.push(JSON.stringify(p.detail)); detail = `(detail || $${params.length}::jsonb)`; }
    if (p.phase) {
      params.push(JSON.stringify([{ phase: p.phase, at, ...(note ? { note: note.slice(0, 500) } : {}) }]));
      detail = `jsonb_set(${detail}, '{phases}', COALESCE(detail->'phases', '[]'::jsonb) || $${params.length}::jsonb)`;
    }
    if (detail !== 'detail') sets.push(`detail = ${detail}`);
    await tx.query(`UPDATE work.project_runs SET ${sets.join(', ')} WHERE run_id = $1`, params);
  }

  // ---------------------------------------------------------------- autonomy mode
  async projectMode(tx: SqlExecutor, projectId: string): Promise<{ mode: AutonomyMode; by: string | null; at: string | null } | null> {
    const r = await tx.query<Row>('SELECT autonomy_mode, autonomy_mode_by, autonomy_mode_at FROM core.projects WHERE project_id = $1', [projectId]);
    const row = r.rows[0];
    return row ? { mode: (row.autonomy_mode as AutonomyMode) ?? 'supervised', by: s(row.autonomy_mode_by), at: row.autonomy_mode_at ? iso(row.autonomy_mode_at) : null } : null;
  }
  async setProjectMode(tx: SqlExecutor, projectId: string, mode: AutonomyMode, by: string, at: string): Promise<boolean> {
    return ((await tx.query('UPDATE core.projects SET autonomy_mode = $2, autonomy_mode_by = $3, autonomy_mode_at = $4 WHERE project_id = $1', [projectId, mode, by, at])).rowCount ?? 0) > 0;
  }
  /** Parent chain of a work item (self first, at most 6 levels) with project + tier + level. */
  async chain(tx: SqlExecutor, workItemId: string): Promise<Array<{ workItemId: string; parent: string | null; level: string; projectId: string; tier: string; status: string }>> {
    const r = await tx.query<Row>(
      `WITH RECURSIVE chain AS (
         SELECT work_item_id, parent_work_item_id, level, project_id, risk_tier, status, 0 AS depth FROM work.work_items WHERE work_item_id = $1
         UNION ALL
         SELECT w.work_item_id, w.parent_work_item_id, w.level, w.project_id, w.risk_tier, w.status, c.depth + 1 FROM work.work_items w JOIN chain c ON w.work_item_id = c.parent_work_item_id WHERE c.depth < 5)
       SELECT * FROM chain ORDER BY depth`, [workItemId]);
    return r.rows.map((x) => ({ workItemId: String(x.work_item_id), parent: s(x.parent_work_item_id), level: String(x.level ?? 'story'), projectId: String(x.project_id), tier: String(x.risk_tier ?? ''), status: String(x.status) }));
  }

  // ---------------------------------------------------------------- decision log (append-only)
  async insertDecision(tx: SqlExecutor, d: AutonomyDecisionRecord): Promise<boolean> {
    const r = await tx.query(
      `INSERT INTO work.autonomy_decisions (decision_id, tenant_id, project_id, run_id, work_item_id, inbox_item_id, action, decision_class, subtype, rule, outcome, mode, reversible, evidence, reason, decided_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17) ON CONFLICT (decision_id) DO NOTHING`,
      [d.decisionId, d.tenantId, d.projectId, d.runId, d.workItemId, d.inboxItemId, d.action, d.decisionClass, d.subtype, d.rule, d.outcome, d.mode, d.reversible, JSON.stringify(d.evidence), d.reason.slice(0, 2000), d.decidedBy, d.createdAt]);
    return (r.rowCount ?? 0) > 0;
  }
  async listDecisions(tx: SqlExecutor, q: { projectId?: string; runId?: string; workItemIds?: string[]; limit?: number }): Promise<AutonomyDecisionRecord[]> {
    const where: string[] = []; const params: unknown[] = [];
    if (q.projectId) { params.push(q.projectId); where.push(`project_id = $${params.length}`); }
    if (q.runId && q.workItemIds?.length) { params.push(q.runId, q.workItemIds); where.push(`(run_id = $${params.length - 1} OR work_item_id = ANY($${params.length}))`); }
    else if (q.runId) { params.push(q.runId); where.push(`run_id = $${params.length}`); }
    else if (q.workItemIds?.length) { params.push(q.workItemIds); where.push(`work_item_id = ANY($${params.length})`); }
    params.push(Math.min(Math.max(q.limit ?? 200, 1), 1000));
    const sql = `SELECT * FROM work.autonomy_decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, decision_id DESC LIMIT $${params.length}`;
    return (await tx.query<Row>(sql, params)).rows.map(toDecision);
  }
}
