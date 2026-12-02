/** PostgreSQL store of the reviews module (schema `review`, migration 0018). Every call runs inside a tenant transaction (RLS). */
import type { RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { iso, json, optIso, optNum } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import type { DiffFile, DiffHunk, DiffStats, FileStatus } from './diff.js';
import type { ReviewDecisionKind, ReviewerKind } from './rules.js';

export type ChangeSetSource = 'harness' | 'github_pr' | 'manual';
export type ChangeSetStatus = 'open' | 'changes_requested' | 'approved' | 'merged' | 'closed';
export type AuthorKind = 'human' | 'agent' | 'external';
export interface ChangeSet {
  changeSetId: string; tenantId: string; projectId: string; workItemId: string | null; taskId: string | null; title: string;
  source: ChangeSetSource; sourceRef: string; author: string; authorKind: AuthorKind; riskTier: RiskTier; status: ChangeSetStatus;
  currentRevision: number; baseCommit: string | null; headCommit: string | null; url: string | null; createdBy: string; createdAt: string; updatedAt: string;
}
export type RevisionKind = 'ingest' | 'reingest' | 'proposal';
export type RevisionStatus = 'active' | 'proposed' | 'superseded' | 'discarded';
export interface Revision {
  changeSetId: string; revision: number; kind: RevisionKind; status: RevisionStatus; diffSha256: string; unifiedDiff: string; stats: DiffStats;
  baseCommit: string | null; headCommit: string | null; findingId: string | null; limitations: string[]; createdBy: string; createdAt: string;
}
export interface Comment { commentId: string; threadId: string; body: string; author: string; authorKind: ReviewerKind; createdAt: string }
export interface Thread {
  threadId: string; changeSetId: string; revision: number; filePath: string; line: number; side: 'old' | 'new'; status: 'open' | 'resolved'; findingId: string | null;
  createdBy: string; authorKind: ReviewerKind; createdAt: string; resolvedBy: string | null; resolvedAt: string | null; comments: Comment[];
}
export interface Decision { decisionId: string; changeSetId: string; revision: number; reviewer: string; reviewerKind: ReviewerKind; reviewerRoles: string[]; decision: ReviewDecisionKind; body: string; createdAt: string }
export type LlmStatus = 'completed' | 'skipped' | 'failed' | 'not_run';
export interface AnalysisRun { runId: string; changeSetId: string; revision: number; status: 'completed' | 'failed'; llmStatus: LlmStatus; analyzers: string[]; summary: Record<string, unknown>; error: string | null; requestedBy: string; startedAt: string; completedAt: string }
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingCategory = 'correctness' | 'security' | 'perf' | 'style' | 'test';
export type FindingStatus = 'open' | 'proposed' | 'applied' | 'rejected';
export interface Finding {
  findingId: string; changeSetId: string; revision: number; runId: string; source: 'analyzer' | 'llm' | 'security'; ruleId: string; severity: FindingSeverity; category: FindingCategory;
  filePath: string; line: number | null; title: string; rationale: string; suggestedPatch: string | null; status: FindingStatus; proposalRevision: number | null;
  decidedBy: string | null; decidedAt: string | null; rejectionReason: string | null; memoryRef: string | null; createdAt: string;
}
export type SecurityMethod = 'secret_scan' | 'sca' | 'sast' | 'iac_scan' | 'docs_links' | 'api_docs_sync' | 'architecture_rules';
export interface SecurityCheck {
  checkId: string; changeSetId: string; revision: number; runId: string; method: SecurityMethod; result: 'passed' | 'failed' | 'skipped' | 'not_run' | 'blocked';
  evidenceId: string | null; evidenceVersion: number | null; boundToTask: string | null; examined: number; total: number; findingsCount: number; summary: string; details: Record<string, unknown>; createdAt: string;
}
export interface StoredFile extends DiffFile { fileIndex: number }

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));

const toChangeSet = (r: Row): ChangeSet => ({
  changeSetId: String(r.change_set_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), workItemId: s(r.work_item_id), taskId: s(r.task_id), title: String(r.title),
  source: r.source as ChangeSetSource, sourceRef: String(r.source_ref), author: String(r.author), authorKind: r.author_kind as AuthorKind, riskTier: r.risk_tier as RiskTier,
  status: r.status as ChangeSetStatus, currentRevision: Number(r.current_revision), baseCommit: s(r.base_commit), headCommit: s(r.head_commit), url: s(r.url),
  createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const toRevision = (r: Row): Revision => ({
  changeSetId: String(r.change_set_id), revision: Number(r.revision), kind: r.kind as RevisionKind, status: r.status as RevisionStatus, diffSha256: String(r.diff_sha256),
  unifiedDiff: String(r.unified_diff ?? ''), stats: json(r.stats), baseCommit: s(r.base_commit), headCommit: s(r.head_commit), findingId: s(r.finding_id),
  limitations: json<string[]>(r.limitations ?? []), createdBy: String(r.created_by), createdAt: iso(r.created_at),
});
const toFile = (r: Row): StoredFile => {
  const hunks = json<DiffHunk[]>(r.hunks);
  return { fileIndex: Number(r.file_index), oldPath: s(r.old_path), newPath: s(r.new_path), status: r.status as FileStatus, binary: Boolean(r.is_binary), additions: Number(r.additions), deletions: Number(r.deletions), hunks };
};
const toComment = (r: Row): Comment => ({ commentId: String(r.comment_id), threadId: String(r.thread_id), body: String(r.body), author: String(r.author), authorKind: r.author_kind as ReviewerKind, createdAt: iso(r.created_at) });
const toThread = (r: Row): Thread => ({
  threadId: String(r.thread_id), changeSetId: String(r.change_set_id), revision: Number(r.revision), filePath: String(r.file_path), line: Number(r.line), side: r.side as 'old' | 'new',
  status: r.status as 'open' | 'resolved', findingId: s(r.finding_id), createdBy: String(r.created_by), authorKind: r.author_kind as ReviewerKind, createdAt: iso(r.created_at),
  resolvedBy: s(r.resolved_by), resolvedAt: optIso(r.resolved_at) ?? null, comments: [],
});
const toDecision = (r: Row): Decision => ({
  decisionId: String(r.decision_id), changeSetId: String(r.change_set_id), revision: Number(r.revision), reviewer: String(r.reviewer), reviewerKind: r.reviewer_kind as ReviewerKind,
  reviewerRoles: (r.reviewer_roles as string[]) ?? [], decision: r.decision as ReviewDecisionKind, body: String(r.body ?? ''), createdAt: iso(r.created_at),
});
const toRun = (r: Row): AnalysisRun => ({
  runId: String(r.run_id), changeSetId: String(r.change_set_id), revision: Number(r.revision), status: r.status as AnalysisRun['status'], llmStatus: r.llm_status as LlmStatus,
  analyzers: (r.analyzers as string[]) ?? [], summary: json(r.summary ?? {}), error: s(r.error), requestedBy: String(r.requested_by), startedAt: iso(r.started_at), completedAt: iso(r.completed_at),
});
const toFinding = (r: Row): Finding => ({
  findingId: String(r.finding_id), changeSetId: String(r.change_set_id), revision: Number(r.revision), runId: String(r.run_id), source: r.source as Finding['source'], ruleId: String(r.rule_id),
  severity: r.severity as FindingSeverity, category: r.category as FindingCategory, filePath: String(r.file_path), line: optNum(r.line) ?? null, title: String(r.title), rationale: String(r.rationale),
  suggestedPatch: s(r.suggested_patch), status: r.status as FindingStatus, proposalRevision: optNum(r.proposal_revision) ?? null, decidedBy: s(r.decided_by), decidedAt: optIso(r.decided_at) ?? null,
  rejectionReason: s(r.rejection_reason), memoryRef: s(r.memory_ref), createdAt: iso(r.created_at),
});
const toCheck = (r: Row): SecurityCheck => ({
  checkId: String(r.check_id), changeSetId: String(r.change_set_id), revision: Number(r.revision), runId: String(r.run_id), method: r.method as SecurityMethod, result: r.result as SecurityCheck['result'],
  evidenceId: s(r.evidence_id), evidenceVersion: optNum(r.evidence_version) ?? null, boundToTask: s(r.bound_to_task), examined: Number(r.examined), total: Number(r.total),
  findingsCount: Number(r.findings_count), summary: String(r.summary ?? ''), details: json(r.details ?? {}), createdAt: iso(r.created_at),
});

export interface ChangeSetQuery { status?: ChangeSetStatus[]; projectId?: string; taskId?: string; workItemId?: string; source?: ChangeSetSource; limit?: number }

export class PgReviewStore {
  constructor(private readonly db: Db) {}
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) return fn(outer);
    return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx }));
  }
  private x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'review store requires a transaction'); return ctx.tx; }

  // ---------------------------------------------------------------- change sets
  async insertChangeSet(ctx: TxContext, c: ChangeSet): Promise<void> {
    await this.x(ctx).query(`INSERT INTO review.change_sets (change_set_id, tenant_id, project_id, work_item_id, task_id, title, source, source_ref, author, author_kind, risk_tier, status,
      current_revision, base_commit, head_commit, url, created_by, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [c.changeSetId, c.tenantId, c.projectId, c.workItemId, c.taskId, c.title, c.source, c.sourceRef, c.author, c.authorKind, c.riskTier, c.status, c.currentRevision, c.baseCommit, c.headCommit, c.url, c.createdBy, c.createdAt, c.updatedAt]);
  }
  async getChangeSet(ctx: TxContext, id: string, forUpdate = false): Promise<ChangeSet | undefined> {
    const r = await this.x(ctx).query<Row>(`SELECT * FROM review.change_sets WHERE change_set_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id]);
    return r.rows[0] ? toChangeSet(r.rows[0]) : undefined;
  }
  async findBySource(ctx: TxContext, source: ChangeSetSource, sourceRef: string): Promise<ChangeSet | undefined> {
    const r = await this.x(ctx).query<Row>('SELECT * FROM review.change_sets WHERE source = $1 AND source_ref = $2 FOR UPDATE', [source, sourceRef]);
    return r.rows[0] ? toChangeSet(r.rows[0]) : undefined;
  }
  async listChangeSets(ctx: TxContext, q: ChangeSetQuery): Promise<ChangeSet[]> {
    const where: string[] = []; const args: unknown[] = [];
    const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('?', `$${args.length}`)); };
    if (q.status?.length) add('status = ANY(?)', q.status);
    if (q.projectId) add('project_id = ?', q.projectId);
    if (q.taskId) add('task_id = ?', q.taskId);
    if (q.workItemId) add('work_item_id = ?', q.workItemId);
    if (q.source) add('source = ?', q.source);
    args.push(Math.min(Math.max(q.limit ?? 500, 1), 1000));
    const r = await this.x(ctx).query<Row>(`SELECT * FROM review.change_sets ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, change_set_id LIMIT $${args.length}`, args);
    return r.rows.map(toChangeSet);
  }
  async updateChangeSet(ctx: TxContext, id: string, patch: Partial<Pick<ChangeSet, 'status' | 'currentRevision' | 'headCommit' | 'baseCommit' | 'title' | 'url' | 'updatedAt'>>): Promise<void> {
    const cols: Record<string, string> = { status: 'status', currentRevision: 'current_revision', headCommit: 'head_commit', baseCommit: 'base_commit', title: 'title', url: 'url', updatedAt: 'updated_at' };
    const sets: string[] = []; const args: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) { if (v === undefined) continue; args.push(v); sets.push(`${cols[k]} = $${args.length}`); }
    if (!sets.length) return;
    args.push(id);
    await this.x(ctx).query(`UPDATE review.change_sets SET ${sets.join(', ')} WHERE change_set_id = $${args.length}`, args);
  }

  // ---------------------------------------------------------------- revisions + files
  async insertRevision(ctx: TxContext, tenantId: string, r: Revision, files: DiffFile[]): Promise<void> {
    const x = this.x(ctx);
    await x.query(`INSERT INTO review.revisions (tenant_id, change_set_id, revision, kind, status, diff_sha256, unified_diff, stats, base_commit, head_commit, finding_id, limitations, created_by, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [tenantId, r.changeSetId, r.revision, r.kind, r.status, r.diffSha256, r.unifiedDiff, JSON.stringify(r.stats), r.baseCommit, r.headCommit, r.findingId, JSON.stringify(r.limitations), r.createdBy, r.createdAt]);
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      await x.query(`INSERT INTO review.files (tenant_id, change_set_id, revision, file_index, old_path, new_path, status, is_binary, additions, deletions, hunks) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [tenantId, r.changeSetId, r.revision, i, f.oldPath, f.newPath, f.status, f.binary, f.additions, f.deletions, JSON.stringify(f.hunks)]);
    }
  }
  async listRevisions(ctx: TxContext, changeSetId: string): Promise<Omit<Revision, 'unifiedDiff'>[]> {
    const r = await this.x(ctx).query<Row>(`SELECT change_set_id, revision, kind, status, diff_sha256, '' AS unified_diff, stats, base_commit, head_commit, finding_id, limitations, created_by, created_at
      FROM review.revisions WHERE change_set_id = $1 ORDER BY revision`, [changeSetId]);
    return r.rows.map(toRevision).map(({ unifiedDiff: _u, ...rest }) => rest);
  }
  async getRevision(ctx: TxContext, changeSetId: string, revision: number): Promise<Revision | undefined> {
    const r = await this.x(ctx).query<Row>('SELECT * FROM review.revisions WHERE change_set_id = $1 AND revision = $2', [changeSetId, revision]);
    return r.rows[0] ? toRevision(r.rows[0]) : undefined;
  }
  async maxRevision(ctx: TxContext, changeSetId: string): Promise<number> {
    const r = await this.x(ctx).query<{ m: number | null }>('SELECT max(revision) AS m FROM review.revisions WHERE change_set_id = $1', [changeSetId]);
    return Number(r.rows[0]?.m ?? 0);
  }
  async setRevisionStatus(ctx: TxContext, changeSetId: string, revision: number, status: RevisionStatus): Promise<void> {
    await this.x(ctx).query('UPDATE review.revisions SET status = $3 WHERE change_set_id = $1 AND revision = $2', [changeSetId, revision, status]);
  }
  async listFiles(ctx: TxContext, changeSetId: string, revision: number): Promise<StoredFile[]> {
    const r = await this.x(ctx).query<Row>('SELECT * FROM review.files WHERE change_set_id = $1 AND revision = $2 ORDER BY file_index', [changeSetId, revision]);
    return r.rows.map(toFile);
  }
  async revisionStats(ctx: TxContext, changeSetIds: string[]): Promise<Map<string, DiffStats>> {
    if (!changeSetIds.length) return new Map();
    const r = await this.x(ctx).query<Row>(`SELECT r.change_set_id, r.stats FROM review.revisions r JOIN review.change_sets c ON c.change_set_id = r.change_set_id AND c.current_revision = r.revision
      WHERE r.change_set_id = ANY($1)`, [changeSetIds]);
    return new Map(r.rows.map((x) => [String(x.change_set_id), json<DiffStats>(x.stats)]));
  }

  // ---------------------------------------------------------------- threads + comments
  async insertThread(ctx: TxContext, tenantId: string, t: Omit<Thread, 'comments'>): Promise<void> {
    await this.x(ctx).query(`INSERT INTO review.threads (thread_id, tenant_id, change_set_id, revision, file_path, line, side, status, finding_id, created_by, author_kind, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [t.threadId, tenantId, t.changeSetId, t.revision, t.filePath, t.line, t.side, t.status, t.findingId, t.createdBy, t.authorKind, t.createdAt]);
  }
  async insertComment(ctx: TxContext, tenantId: string, c: Comment): Promise<void> {
    await this.x(ctx).query('INSERT INTO review.comments (comment_id, tenant_id, thread_id, body, author, author_kind, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [c.commentId, tenantId, c.threadId, c.body, c.author, c.authorKind, c.createdAt]);
  }
  async getThread(ctx: TxContext, threadId: string, forUpdate = false): Promise<Thread | undefined> {
    const r = await this.x(ctx).query<Row>(`SELECT * FROM review.threads WHERE thread_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [threadId]);
    if (!r.rows[0]) return undefined;
    const t = toThread(r.rows[0]);
    t.comments = (await this.x(ctx).query<Row>('SELECT * FROM review.comments WHERE thread_id = $1 ORDER BY created_at, comment_id', [threadId])).rows.map(toComment);
    return t;
  }
  async listThreads(ctx: TxContext, changeSetId: string): Promise<Thread[]> {
    const ts = (await this.x(ctx).query<Row>('SELECT * FROM review.threads WHERE change_set_id = $1 ORDER BY created_at, thread_id', [changeSetId])).rows.map(toThread);
    if (!ts.length) return ts;
    const cs = (await this.x(ctx).query<Row>('SELECT * FROM review.comments WHERE thread_id = ANY($1) ORDER BY created_at, comment_id', [ts.map((t) => t.threadId)])).rows.map(toComment);
    for (const t of ts) t.comments = cs.filter((c) => c.threadId === t.threadId);
    return ts;
  }
  async setThreadStatus(ctx: TxContext, threadId: string, status: 'open' | 'resolved', by: string | null, at: string | null): Promise<void> {
    await this.x(ctx).query('UPDATE review.threads SET status = $2, resolved_by = $3, resolved_at = $4 WHERE thread_id = $1', [threadId, status, by, at]);
  }
  async openThreadCounts(ctx: TxContext, ids: string[]): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const r = await this.x(ctx).query<Row>(`SELECT change_set_id, count(*)::int AS n FROM review.threads WHERE status = 'open' AND change_set_id = ANY($1) GROUP BY change_set_id`, [ids]);
    return new Map(r.rows.map((x) => [String(x.change_set_id), Number(x.n)]));
  }

  // ---------------------------------------------------------------- decisions
  async insertDecision(ctx: TxContext, tenantId: string, d: Decision): Promise<void> {
    await this.x(ctx).query(`INSERT INTO review.decisions (decision_id, tenant_id, change_set_id, revision, reviewer, reviewer_kind, reviewer_roles, decision, body, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [d.decisionId, tenantId, d.changeSetId, d.revision, d.reviewer, d.reviewerKind, d.reviewerRoles, d.decision, d.body, d.createdAt]);
  }
  async listDecisions(ctx: TxContext, changeSetIds: string[]): Promise<Decision[]> {
    if (!changeSetIds.length) return [];
    const r = await this.x(ctx).query<Row>('SELECT * FROM review.decisions WHERE change_set_id = ANY($1) ORDER BY created_at, decision_id', [changeSetIds]);
    return r.rows.map(toDecision);
  }

  // ---------------------------------------------------------------- analysis, findings, security checks
  async insertRun(ctx: TxContext, tenantId: string, r: AnalysisRun): Promise<void> {
    await this.x(ctx).query(`INSERT INTO review.analysis_runs (run_id, tenant_id, change_set_id, revision, status, llm_status, analyzers, summary, error, requested_by, started_at, completed_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [r.runId, tenantId, r.changeSetId, r.revision, r.status, r.llmStatus, r.analyzers, JSON.stringify(r.summary), r.error, r.requestedBy, r.startedAt, r.completedAt]);
  }
  async listRuns(ctx: TxContext, changeSetId: string): Promise<AnalysisRun[]> {
    return (await this.x(ctx).query<Row>('SELECT * FROM review.analysis_runs WHERE change_set_id = $1 ORDER BY started_at DESC, run_id DESC', [changeSetId])).rows.map(toRun);
  }
  async insertFinding(ctx: TxContext, tenantId: string, f: Finding): Promise<void> {
    await this.x(ctx).query(`INSERT INTO review.findings (finding_id, tenant_id, change_set_id, revision, run_id, source, rule_id, severity, category, file_path, line, title, rationale, suggested_patch, status, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [f.findingId, tenantId, f.changeSetId, f.revision, f.runId, f.source, f.ruleId, f.severity, f.category, f.filePath, f.line, f.title, f.rationale, f.suggestedPatch, f.status, f.createdAt]);
  }
  async getFinding(ctx: TxContext, findingId: string, forUpdate = false): Promise<Finding | undefined> {
    const r = await this.x(ctx).query<Row>(`SELECT * FROM review.findings WHERE finding_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [findingId]);
    return r.rows[0] ? toFinding(r.rows[0]) : undefined;
  }
  async listFindings(ctx: TxContext, changeSetId: string): Promise<Finding[]> {
    return (await this.x(ctx).query<Row>(`SELECT * FROM review.findings WHERE change_set_id = $1 ORDER BY revision DESC,
      CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, file_path, line NULLS FIRST, finding_id`, [changeSetId])).rows.map(toFinding);
  }
  async updateFinding(ctx: TxContext, f: Pick<Finding, 'findingId' | 'status' | 'proposalRevision' | 'decidedBy' | 'decidedAt' | 'rejectionReason' | 'memoryRef'>): Promise<void> {
    await this.x(ctx).query(`UPDATE review.findings SET status = $2, proposal_revision = $3, decided_by = $4, decided_at = $5, rejection_reason = $6, memory_ref = $7 WHERE finding_id = $1`,
      [f.findingId, f.status, f.proposalRevision, f.decidedBy, f.decidedAt, f.rejectionReason, f.memoryRef]);
  }
  async insertCheck(ctx: TxContext, tenantId: string, c: SecurityCheck): Promise<void> {
    await this.x(ctx).query(`INSERT INTO review.security_checks (check_id, tenant_id, change_set_id, revision, run_id, method, result, evidence_id, evidence_version, bound_to_task, examined, total, findings_count, summary, details, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [c.checkId, tenantId, c.changeSetId, c.revision, c.runId, c.method, c.result, c.evidenceId, c.evidenceVersion, c.boundToTask, c.examined, c.total, c.findingsCount, c.summary, JSON.stringify(c.details), c.createdAt]);
  }
  async listChecks(ctx: TxContext, changeSetId: string): Promise<SecurityCheck[]> {
    return (await this.x(ctx).query<Row>('SELECT * FROM review.security_checks WHERE change_set_id = $1 ORDER BY created_at DESC, method', [changeSetId])).rows.map(toCheck);
  }
}

