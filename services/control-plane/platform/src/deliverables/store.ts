/**
 * Persistence of deliverable sources (work.deliverables, migration 0061) + the read-only platform facts the derivation
 * needs (work item, backlog, plan tasks, review change sets, releases, and the fallbacks for runs recorded before
 * deliverable capture). PostgreSQL (RLS, tenant from withTenant) and an in-memory twin for unit tests.
 *
 * Recording is idempotent:
 *  - with a version (orchestrator events): the (work item, kind, version) row is inserted once; a later event for the
 *    same version replaces the content and moves the status FORWARD only (draft → in_review → approved);
 *  - without a version (harness outputs): identical content (canonical hash) for the same (work item, kind) maps to
 *    the existing row; new content becomes max(version) + 1. Serialised per (work item, kind) by an advisory lock.
 */
import type { Db, SqlExecutor } from '../db/db.js';
import { renderUnifiedDiff, type DiffFile } from '../reviews/diff.js';
import { hashObject, iso, json, optIso, optStr } from '../common/util.js';
import { isSourceKind, type DeliverableStatus, type SourceKind } from './catalog.js';
import type { BacklogFacts, ChangeSetFacts, ReleaseFacts, SourceRecord, TaskFacts, WorkItemFacts } from './derive.js';
import { obj, objs, str, strs } from './render.js';

export interface RecordInput {
  workItemId: string; projectId?: string | null; kind: SourceKind; version?: number; status: DeliverableStatus; producedBy: string;
  taskId?: string | null; evidenceId?: string | null; data: Record<string, unknown>;
}
export interface StoredDeliverable extends SourceRecord { workItemId: string; projectId: string | null; contentHash: string; updatedAt: string }
export interface RecordResult { record: StoredDeliverable; created: boolean; changed: boolean }

export interface DeliverablesRepo {
  record(tenantId: string, input: RecordInput, at: string): Promise<RecordResult>;
  list(tenantId: string, workItemIds: string[]): Promise<StoredDeliverable[]>;
}

const STATUS_RANK: Record<string, number> = { draft: 0, recorded: 0, in_review: 1, approved: 2, superseded: 3 };
/** Status never moves backwards for one version (a late `draft` event after `approved` keeps `approved`). */
export const forwardStatus = (prev: string, next: string): string => ((STATUS_RANK[next] ?? 0) >= (STATUS_RANK[prev] ?? 0) ? next : prev);
export const contentHashOf = (data: Record<string, unknown>) => hashObject(data);

export function validateRecord(input: RecordInput): void {
  if (!isSourceKind(input.kind)) throw Object.assign(new Error(`unknown deliverable source kind '${input.kind}'`), { code: 'BAD_INPUT' });
  if (!input.workItemId) throw Object.assign(new Error('deliverable requires a work item'), { code: 'BAD_INPUT' });
  if (input.version !== undefined && (!Number.isInteger(input.version) || input.version < 0)) throw Object.assign(new Error(`invalid deliverable version ${input.version}`), { code: 'BAD_INPUT' });
}

// ------------------------------------------------------------------ in-memory (unit tests)
export class InMemoryDeliverablesRepo implements DeliverablesRepo {
  private readonly rows = new Map<string, StoredDeliverable[]>();
  private all(t: string) { let l = this.rows.get(t); if (!l) { l = []; this.rows.set(t, l); } return l; }

  async record(tenantId: string, input: RecordInput, at: string): Promise<RecordResult> {
    validateRecord(input);
    const rows = this.all(tenantId);
    const mine = rows.filter((r) => r.workItemId === input.workItemId && r.kind === input.kind);
    const hash = contentHashOf(input.data);
    if (input.version === undefined) {
      const same = mine.find((r) => r.contentHash === hash);
      if (same) return { record: same, created: false, changed: false };
      const rec = toStored(input, Math.max(0, ...mine.map((r) => r.version)) + 1, input.status, hash, at, at);
      rows.push(rec);
      return { record: rec, created: true, changed: true };
    }
    const ex = mine.find((r) => r.version === input.version);
    if (!ex) { const rec = toStored(input, input.version, input.status, hash, at, at); rows.push(rec); return { record: rec, created: true, changed: true }; }
    const status = forwardStatus(ex.status, input.status);
    if (ex.contentHash === hash && ex.status === status) return { record: ex, created: false, changed: false };
    Object.assign(ex, { status, data: input.data, contentHash: hash, producedBy: input.producedBy, taskId: input.taskId ?? ex.taskId, evidenceId: input.evidenceId ?? ex.evidenceId, updatedAt: at });
    return { record: ex, created: false, changed: true };
  }
  async list(tenantId: string, workItemIds: string[]) {
    return this.all(tenantId).filter((r) => workItemIds.includes(r.workItemId)).sort((a, b) => a.kind.localeCompare(b.kind) || a.version - b.version);
  }
}
function toStored(i: RecordInput, version: number, status: string, hash: string, createdAt: string, updatedAt: string): StoredDeliverable {
  return { workItemId: i.workItemId, projectId: i.projectId ?? null, kind: i.kind, version, status, producedBy: i.producedBy, taskId: i.taskId ?? null, evidenceId: i.evidenceId ?? null,
    data: i.data, contentHash: hash, createdAt, updatedAt, origin: 'recorded' };
}

// ------------------------------------------------------------------ PostgreSQL
type Row = Record<string, unknown>;
const COLS = 'work_item_id, project_id, kind, version, status, produced_by, task_id, evidence_id, data, content_hash, created_at, updated_at';
function rowTo(r: Row): StoredDeliverable {
  return {
    workItemId: String(r.work_item_id), projectId: optStr(r.project_id) ?? null, kind: String(r.kind) as SourceKind, version: Number(r.version), status: String(r.status),
    producedBy: String(r.produced_by), taskId: optStr(r.task_id) ?? null, evidenceId: optStr(r.evidence_id) ?? null, data: json<Record<string, unknown>>(r.data) ?? {},
    contentHash: String(r.content_hash), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), origin: 'recorded',
  };
}

export class PgDeliverablesRepo implements DeliverablesRepo {
  constructor(private readonly db: Db) {}

  record(tenantId: string, input: RecordInput, at: string): Promise<RecordResult> {
    validateRecord(input);
    const hash = contentHashOf(input.data);
    return this.db.withTenant(tenantId, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`deliverable:${tenantId}:${input.workItemId}:${input.kind}`]);
      const projectId = input.projectId ?? optStr((await tx.query<Row>('SELECT project_id FROM work.work_items WHERE work_item_id = $1', [input.workItemId])).rows[0]?.project_id) ?? null;
      const insert = async (version: number) => rowTo((await tx.query<Row>(
        `INSERT INTO work.deliverables (tenant_id, work_item_id, project_id, kind, version, status, produced_by, task_id, evidence_id, data, content_hash, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12) RETURNING ${COLS}`,
        [tenantId, input.workItemId, projectId, input.kind, version, input.status, input.producedBy, input.taskId ?? null, input.evidenceId ?? null, JSON.stringify(input.data), hash, at])).rows[0]!);
      if (input.version === undefined) {
        const same = (await tx.query<Row>(`SELECT ${COLS} FROM work.deliverables WHERE work_item_id = $1 AND kind = $2 AND content_hash = $3 ORDER BY version LIMIT 1`, [input.workItemId, input.kind, hash])).rows[0];
        if (same) return { record: rowTo(same), created: false, changed: false };
        const max = Number((await tx.query<Row>('SELECT COALESCE(max(version), 0) AS v FROM work.deliverables WHERE work_item_id = $1 AND kind = $2', [input.workItemId, input.kind])).rows[0]?.v ?? 0);
        return { record: await insert(max + 1), created: true, changed: true };
      }
      const ex = (await tx.query<Row>(`SELECT ${COLS} FROM work.deliverables WHERE work_item_id = $1 AND kind = $2 AND version = $3`, [input.workItemId, input.kind, input.version])).rows[0];
      if (!ex) return { record: await insert(input.version), created: true, changed: true };
      const prev = rowTo(ex);
      const status = forwardStatus(prev.status, input.status);
      if (prev.contentHash === hash && prev.status === status) return { record: prev, created: false, changed: false };
      const upd = (await tx.query<Row>(`UPDATE work.deliverables SET status = $4, data = $5, content_hash = $6, produced_by = $7, task_id = COALESCE($8, task_id), evidence_id = COALESCE($9, evidence_id), updated_at = $10
          WHERE work_item_id = $1 AND kind = $2 AND version = $3 RETURNING ${COLS}`,
        [input.workItemId, input.kind, input.version, status, JSON.stringify(input.data), hash, input.producedBy, input.taskId ?? null, input.evidenceId ?? null, at])).rows[0]!;
      return { record: rowTo(upd), created: false, changed: true };
    });
  }

  list(tenantId: string, workItemIds: string[]): Promise<StoredDeliverable[]> {
    if (!workItemIds.length) return Promise.resolve([]);
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT ${COLS} FROM work.deliverables WHERE work_item_id = ANY($1::text[]) ORDER BY work_item_id, kind, version`, [workItemIds])).rows.map(rowTo));
  }
}

// ------------------------------------------------------------------ legacy fallbacks (pure)
const pick = (o: Record<string, unknown>, ...keys: string[]) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const pkgDetails = (pkg: unknown) => { const p = obj(json(pkg)); return obj(p.details && typeof p.details === 'object' ? p.details : p); };
const approvalStatus = (decision: unknown) => (decision === 'approved' ? 'approved' : decision === null || decision === undefined ? 'in_review' : 'draft');

/** `spec:<wi>` approval package (snake or camel keys) → spec source data (model.Spec JSON shape). */
export function specFromPackage(pkg: unknown): Record<string, unknown> {
  const d = pkgDetails(pkg);
  return {
    spec_id: str(pick(d, 'spec_id', 'specId')), version: Number(pick(d, 'spec_version', 'specVersion') ?? 0), goal: str(d.goal),
    non_goals: strs(pick(d, 'non_goals', 'nonGoals')), behaviors_ears: strs(pick(d, 'behaviors', 'behaviors_ears', 'behaviorsEars')), rules: strs(d.rules), constraints: strs(d.constraints),
    acceptance: objs(d.acceptance), open_questions: objs(pick(d, 'open_questions', 'openQuestions')), requirements: objs(d.requirements),
    ...(d.tier ? { tier: str(d.tier) } : {}), ...(pick(d, 'replay_score', 'replayScore') !== undefined ? { replay_score: Number(pick(d, 'replay_score', 'replayScore')) } : {}),
  };
}
/** `discovery_signoff:<wi>` approval package → discovery_brief source data. */
export function briefFromPackage(pkg: unknown): Record<string, unknown> {
  const d = pkgDetails(pkg);
  return { brief: obj(d.brief), ready: d.ready === true, phase: str(d.phase), gaps: strs(d.gaps), required_topics: strs(pick(d, 'required_topics', 'requiredTopics')), round: Number(d.round ?? 0), tier: str(d.tier) };
}

/**
 * Best-effort repair of a JSON text cut at an arbitrary position (the 2000-char evidence summary): closes the open
 * string, drops a dangling key / separator, closes the open containers. Null when the result still does not parse.
 */
export function repairTruncatedJson(text: string): unknown {
  try { return JSON.parse(text); } catch { /* repair below */ }
  let out = '';
  const stack: string[] = [];
  let inStr = false; let esc = false;
  for (const ch of text) {
    out += ch;
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true; else if (ch === '{' || ch === '[') stack.push(ch); else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inStr) { if (esc) out = out.slice(0, -1); out += '"'; }
  for (let guard = 0; guard < 8; guard++) {
    const before = out;
    out = out.replace(/\s+$/, '');
    if (/[,:]$/.test(out)) out = out.slice(0, -1);
    // a dangling object key ("…" after `{` or `,` inside an object) or a cut literal (tru / 12.)
    if (stack[stack.length - 1] === '{') out = out.replace(/([{,])\s*"(?:[^"\\]|\\.)*"$/, '$1');
    out = out.replace(/([{,[:])\s*(?:t|tr|tru|f|fa|fal|fals|n|nu|nul|-?\d+\.)$/, '$1');
    if (out === before) break;
  }
  out = out.replace(/,\s*$/, '');
  let closed = out;
  for (let i = stack.length - 1; i >= 0; i--) closed = closed.replace(/,\s*$/, '') + (stack[i] === '{' ? '}' : ']');
  try { return JSON.parse(closed); } catch { return null; }
}

/** `harness_completion` evidence summary → harness source (kind, artifact, truncated) or null. */
export function harnessSourceFromSummary(summary: string): { kind: SourceKind; data: Record<string, unknown>; truncated: boolean } | null {
  let parsed: unknown; let truncated = false;
  try { parsed = JSON.parse(summary); } catch { parsed = repairTruncatedJson(summary); truncated = true; }
  const d = obj(parsed);
  const schema = str(d.output_schema) || (/"output_schema"\s*:\s*"([a-z-]+)@\d+"/.exec(summary)?.[1] ? `${/"output_schema"\s*:\s*"([a-z-]+)@\d+"/.exec(summary)![1]}@1` : '');
  const kind = schema.split('@')[0] ?? '';
  if (!isSourceKind(kind)) return null;
  const art = kind === 'api-spec' ? obj(d.api_spec) : obj(d.design_artifact);
  if (!Object.keys(art).length) return null;
  return { kind, data: art, truncated };
}

// ------------------------------------------------------------------ platform facts
export interface DeliverableFacts {
  workItem(tenantId: string, workItemId: string): Promise<WorkItemFacts | null>;
  backlog(tenantId: string, workItemId: string): Promise<BacklogFacts>;
  tasks(tenantId: string, workItemId: string): Promise<TaskFacts[]>;
  changeSets(tenantId: string, workItemId: string): Promise<ChangeSetFacts[]>;
  releases(tenantId: string, workItemId: string): Promise<ReleaseFacts[]>;
  /** Fallback sources for runs recorded before deliverable capture (spec / brief packages, design evidence summaries). */
  legacySources(tenantId: string, workItemId: string, have: ReadonlySet<SourceKind>): Promise<SourceRecord[]>;
}

const MAX_CHANGE_SETS = 20;
/** Files per change set read for the code views (the rendered diffs are bounded again by the 400 KB view budget). */
const MAX_FILES_PER_CHANGE_SET = 300;
const MAX_FILE_DIFF = 200 * 1024;

export class PgDeliverableFacts implements DeliverableFacts {
  constructor(private readonly db: Db) {}

  workItem(tenantId: string, workItemId: string): Promise<WorkItemFacts | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>('SELECT work_item_id, project_id, title, description, status, level, risk_tier, priority FROM work.work_items WHERE work_item_id = $1', [workItemId])).rows[0];
      return r ? { workItemId: String(r.work_item_id), projectId: optStr(r.project_id) ?? null, title: String(r.title), description: optStr(r.description) ?? null, status: String(r.status),
        level: optStr(r.level) ?? 'story', riskTier: optStr(r.risk_tier) ?? '', priority: optStr(r.priority) ?? null } : null;
    });
  }

  backlog(tenantId: string, workItemId: string): Promise<BacklogFacts> {
    return this.db.withTenant(tenantId, async (tx) => {
      const up = async (id: string | null) => (id ? (await tx.query<Row>('SELECT work_item_id, title, level, parent_work_item_id FROM work.work_items WHERE work_item_id = $1', [id])).rows[0] : undefined);
      const me = await up(workItemId);
      const p = await up(optStr(me?.parent_work_item_id) ?? null);
      const gp = await up(optStr(p?.parent_work_item_id) ?? null);
      const ref = (r: Row | undefined) => (r ? { workItemId: String(r.work_item_id), title: String(r.title), level: optStr(r.level) ?? 'story' } : null);
      const children = (await tx.query<Row>(`SELECT work_item_id, title, level, status, priority FROM work.work_items WHERE parent_work_item_id = $1 ORDER BY
          CASE priority WHEN 'must' THEN 0 WHEN 'should' THEN 1 WHEN 'could' THEN 2 WHEN 'wont' THEN 3 ELSE 4 END, created_at LIMIT 200`, [workItemId])).rows
        .map((r) => ({ workItemId: String(r.work_item_id), title: String(r.title), level: optStr(r.level) ?? 'story', status: String(r.status), priority: optStr(r.priority) ?? null }));
      const parent = ref(p);
      return { parent: parent ? { ...parent, parent: ref(gp) } : null, children };
    });
  }

  tasks(tenantId: string, workItemId: string): Promise<TaskFacts[]> {
    return this.db.withTenant(tenantId, async (tx) => {
      const wf = (await tx.query<Row>('SELECT workflow_id, descriptor FROM work.workflows WHERE work_item_id = $1 ORDER BY created_at DESC LIMIT 1', [workItemId])).rows[0];
      if (!wf) return [];
      const nodes = new Map(objs(obj(json(wf.descriptor)).nodes).map((n) => [str(n.id), n]));
      return (await tx.query<Row>('SELECT task_id, node_id, title, role, status FROM work.tasks WHERE workflow_id = $1 ORDER BY node_id', [String(wf.workflow_id)])).rows.map((t) => {
        const n = nodes.get(String(t.node_id)) ?? {};
        return { taskId: String(t.task_id), nodeId: String(t.node_id), title: String(t.title), role: optStr(t.role) ?? str(n.role), status: String(t.status), dependsOn: strs(n.dependsOn), acceptanceRefs: strs(n.acceptanceRefs) };
      });
    });
  }

  changeSets(tenantId: string, workItemId: string): Promise<ChangeSetFacts[]> {
    return this.db.withTenant(tenantId, async (tx) => {
      const cs = (await tx.query<Row>(`SELECT change_set_id, title, source, source_ref, status, url, head_commit, base_commit, task_id, current_revision FROM review.change_sets
          WHERE work_item_id = $1 OR source_ref = $2 OR task_id IN (SELECT task_id FROM work.tasks WHERE work_item_id = $1)
          ORDER BY (source_ref = $2) DESC, updated_at DESC LIMIT ${MAX_CHANGE_SETS}`, [workItemId, `wi:${workItemId}`])).rows;
      const out: ChangeSetFacts[] = [];
      for (const c of cs) {
        const id = String(c.change_set_id); const rev = Number(c.current_revision);
        const files = (await tx.query<Row>(`SELECT old_path, new_path, status, is_binary, additions, deletions, hunks FROM review.files WHERE change_set_id = $1 AND revision = $2 ORDER BY file_index LIMIT ${MAX_FILES_PER_CHANGE_SET}`, [id, rev])).rows.map((f) => {
          const df: DiffFile = { oldPath: optStr(f.old_path) ?? null, newPath: optStr(f.new_path) ?? null, status: String(f.status) as DiffFile['status'], binary: f.is_binary === true, additions: Number(f.additions), deletions: Number(f.deletions), hunks: json(f.hunks) ?? [] };
          let diff: string | undefined;
          try { diff = df.binary ? undefined : renderUnifiedDiff([df]); } catch { diff = undefined; }
          return { path: df.newPath ?? df.oldPath ?? '', status: df.status, additions: df.additions, deletions: df.deletions, ...(diff && diff.length <= MAX_FILE_DIFF ? { diff } : {}) };
        });
        const findings = (await tx.query<Row>(`SELECT source, severity, category, title, file_path, line, status, rationale FROM review.findings WHERE change_set_id = $1 AND revision = $2
            ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, created_at LIMIT 200`, [id, rev])).rows
          .map((f) => ({ source: String(f.source), severity: String(f.severity), category: String(f.category), title: String(f.title), filePath: String(f.file_path), line: f.line == null ? null : Number(f.line), status: String(f.status), rationale: String(f.rationale ?? '') }));
        const decisions = (await tx.query<Row>('SELECT reviewer, decision, body, created_at FROM review.decisions WHERE change_set_id = $1 ORDER BY created_at LIMIT 50', [id])).rows
          .map((d) => ({ reviewer: String(d.reviewer), decision: String(d.decision), body: String(d.body ?? ''), createdAt: iso(d.created_at) }));
        out.push({ changeSetId: id, title: String(c.title), source: String(c.source), sourceRef: String(c.source_ref), status: String(c.status), url: optStr(c.url) ?? null,
          headCommit: optStr(c.head_commit) ?? null, baseCommit: optStr(c.base_commit) ?? null, taskId: optStr(c.task_id) ?? null, files, findings, decisions });
      }
      return out;
    });
  }

  /** Releases containing the work item (deploy.release_items) with their deployments and rollbacks. */
  releases(tenantId: string, workItemId: string): Promise<ReleaseFacts[]> {
    return this.db.withTenant(tenantId, async (tx) => {
      const rs = (await tx.query<Row>(`SELECT r.release_id, r.version, r.title, r.notes, r.status, r.artifacts, r.released_at, r.created_at FROM deploy.releases r
          JOIN deploy.release_items i ON i.release_id = r.release_id WHERE i.work_item_id = $1 ORDER BY r.created_at LIMIT 20`, [workItemId])).rows;
      const out: ReleaseFacts[] = [];
      for (const r of rs) {
        const id = String(r.release_id);
        const deployments = (await tx.query<Row>(`SELECT d.deployment_id, d.kind, d.status, COALESCE(e.name, d.environment_id) AS environment, d.version, d.created_at, d.finished_at, d.error
            FROM deploy.deployments d LEFT JOIN deploy.environments e ON e.environment_id = d.environment_id WHERE d.release_id = $1 ORDER BY d.created_at LIMIT 50`, [id])).rows
          .map((d) => ({ deploymentId: String(d.deployment_id), kind: String(d.kind), status: String(d.status), environment: String(d.environment), version: String(d.version), createdAt: iso(d.created_at), finishedAt: optIso(d.finished_at) ?? null, error: optStr(d.error) ?? null }));
        const rollbacks = (await tx.query<Row>('SELECT rollback_id, trigger, reason, status, created_at FROM deploy.rollbacks WHERE release_id = $1 ORDER BY created_at LIMIT 50', [id])).rows
          .map((x) => ({ rollbackId: String(x.rollback_id), trigger: String(x.trigger), reason: String(x.reason), status: String(x.status), createdAt: iso(x.created_at) }));
        out.push({ releaseId: id, version: String(r.version), title: String(r.title), notes: String(r.notes ?? ''), status: String(r.status),
          artifacts: objs(json(r.artifacts ?? [])).map((a) => ({ name: str(a.name), digest: str(a.digest) })), releasedAt: optIso(r.released_at) ?? null, createdAt: iso(r.created_at), deployments, rollbacks });
      }
      return out;
    });
  }

  legacySources(tenantId: string, workItemId: string, have: ReadonlySet<SourceKind>): Promise<SourceRecord[]> {
    return this.db.withTenant(tenantId, async (tx) => {
      const out: SourceRecord[] = [];
      if (!have.has('spec')) { const s = await this.legacySpec(tx, workItemId); if (s) out.push(s); }
      if (!have.has('discovery_brief')) {
        const a = (await tx.query<Row>(`SELECT package, decision, requested_at, decided_at FROM evidence.approvals WHERE work_item_id = $1 AND action = $2 ORDER BY requested_at DESC LIMIT 1`,
          [workItemId, `discovery_signoff:${workItemId}`])).rows[0];
        if (a) {
          const data = briefFromPackage(a.package);
          out.push({ kind: 'discovery_brief', version: Number(data.round) || 1, status: approvalStatus(a.decision), producedBy: 'product', data, createdAt: iso(a.requested_at), updatedAt: optIso(a.decided_at) ?? iso(a.requested_at), origin: 'fallback' });
        }
      }
      // design / role outputs carried only by their (2000-char) harness_completion evidence summary
      const ev = (await tx.query<Row>(`SELECT e.evidence_id, e.subject_id AS task_id, e.summary, e.created_at FROM evidence.evidence e JOIN work.tasks k ON k.task_id = e.subject_id
          WHERE e.subject_kind = 'task' AND e.method = 'harness_completion' AND k.work_item_id = $1 AND e.summary LIKE '%"output_schema"%'
            AND NOT EXISTS (SELECT 1 FROM work.deliverables d WHERE d.work_item_id = $1 AND d.evidence_id = e.evidence_id)
            AND NOT EXISTS (SELECT 1 FROM work.deliverables d WHERE d.work_item_id = $1 AND d.task_id = e.subject_id) -- the task's output was captured in full
          ORDER BY e.created_at, e.evidence_id LIMIT 50`, [workItemId])).rows;
      const seq = new Map<string, number>();
      for (const e of ev) {
        const h = harnessSourceFromSummary(String(e.summary ?? ''));
        if (!h) continue;
        const v = (seq.get(h.kind) ?? 0) + 1; seq.set(h.kind, v);
        out.push({ kind: h.kind, version: v, status: 'recorded', producedBy: 'harness', taskId: String(e.task_id), evidenceId: String(e.evidence_id), data: h.data, createdAt: iso(e.created_at), truncated: h.truncated, origin: 'fallback' });
      }
      return out;
    });
  }

  private async legacySpec(tx: SqlExecutor, workItemId: string): Promise<SourceRecord | null> {
    const a = (await tx.query<Row>(`SELECT package, decision, requested_at, decided_at FROM evidence.approvals WHERE work_item_id = $1 AND action = $2 ORDER BY requested_at DESC LIMIT 1`,
      [workItemId, `spec:${workItemId}`])).rows[0];
    const reqRows = (await tx.query<Row>(`SELECT spec_version, requirement_id, kind, text, priority, acceptance_refs, source, status, updated_at FROM work.spec_requirements
        WHERE work_item_id = $1 ORDER BY spec_version DESC, requirement_id`, [workItemId])).rows;
    const topVersion = reqRows.length ? Number(reqRows[0]!.spec_version) : null;
    const reqs = reqRows.filter((r) => Number(r.spec_version) === topVersion).map((r) => ({ id: String(r.requirement_id), kind: String(r.kind), text: String(r.text), priority: str(r.priority), acceptance_refs: (r.acceptance_refs as string[] | null) ?? [], source: str(r.source) }));
    if (a) {
      const data = specFromPackage(a.package);
      if (!objs(data.requirements).length && reqs.length) data.requirements = reqs;
      return { kind: 'spec', version: Number(data.version) || topVersion || 1, status: approvalStatus(a.decision), producedBy: 'product', data, createdAt: iso(a.requested_at), updatedAt: optIso(a.decided_at) ?? iso(a.requested_at), origin: 'fallback' };
    }
    // platform spec (API-created work items): goal + acceptance criteria
    const ps = (await tx.query<Row>(`SELECT v.version, v.status, v.body, v.created_at FROM work.specs s JOIN work.spec_versions v ON v.spec_id = s.spec_id WHERE s.work_item_id = $1 ORDER BY v.version DESC LIMIT 1`, [workItemId])).rows[0];
    if (ps) {
      const b = obj(json(ps.body));
      const data: Record<string, unknown> = {
        goal: str(b.goal), non_goals: strs(b.nonGoals), constraints: strs(b.constraints), rules: strs(b.rules), requirements: reqs,
        acceptance: objs(b.acceptanceCriteria).map((x) => ({ id: str(x.acId), statement: str(x.statement), verification_methods: strs(x.verificationMethods), min_proof_level: str(x.minProofLevel) })),
      };
      return { kind: 'spec', version: Number(ps.version), status: String(ps.status) === 'approved' ? 'approved' : 'draft', producedBy: 'platform', data, createdAt: iso(ps.created_at), origin: 'fallback' };
    }
    if (reqs.length) {
      const st = String(reqRows[0]!.status);
      return { kind: 'spec', version: topVersion ?? 1, status: st === 'approved' ? 'approved' : 'draft', producedBy: 'product', data: { requirements: reqs }, createdAt: iso(reqRows[0]!.updated_at), origin: 'fallback' };
    }
    return null;
  }
}
