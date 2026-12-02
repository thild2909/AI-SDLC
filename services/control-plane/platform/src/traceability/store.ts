/**
 * PostgreSQL side of traceability: read-only facts the projector projects (current platform records, under RLS),
 * the typed spec requirements (work.spec_requirements, 0043) and the projector cursor (work.trace_projection_cursors).
 */
import type { Db, SqlExecutor } from '../db/db.js';
import { iso, json, optIso, optStr } from '../common/util.js';
import { PgImpactFacts } from '../impact/store.js';
import type {
  ApprovalFact, EvidenceFact, IncidentFact, ReleaseFact, RequirementKind, RequirementsWrite, SpecRequirementStatus, SpecVersionFact, TaskFact, TraceFacts, WorkItemFact,
} from './projection.js';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));

export class PgTraceFacts implements TraceFacts {
  private readonly impact: PgImpactFacts;
  constructor(private readonly db: Db) { this.impact = new PgImpactFacts(db); }

  // design → code_change links (projection of work_item.result_merged / design evidence)
  async designs(tenantId: string, workItemId: string) { return (await this.impact.designs(tenantId, workItemId)).map((d) => ({ evidenceId: d.evidenceId, ownershipPaths: d.ownershipPaths })); }
  changedFiles(tenantId: string, workItemId: string) { return this.impact.changedFiles(tenantId, workItemId); }
  async mergedChanges(tenantId: string, workItemId: string) { return (await this.impact.mergedChanges(tenantId, workItemId)).map((m) => ({ repo: m.repo, sha: m.sha })); }
  private one(tenantId: string, sql: string, params: unknown[]): Promise<Row | undefined> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(sql, params)).rows[0]);
  }

  async project(tenantId: string, projectId: string) {
    const r = await this.one(tenantId, 'SELECT project_id, name, status FROM core.projects WHERE project_id = $1', [projectId]);
    return r ? { projectId: s(r.project_id), name: s(r.name), status: s(r.status) } : null;
  }

  workItem(tenantId: string, workItemId: string): Promise<WorkItemFact | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>(`SELECT work_item_id, project_id, title, kind, level, status, risk_tier, parent_work_item_id, priority
        FROM work.work_items WHERE work_item_id = $1`, [workItemId])).rows[0];
      if (!r) return null;
      const deps = (await tx.query<{ depends_on: string }>('SELECT depends_on FROM work.work_item_deps WHERE work_item_id = $1 ORDER BY depends_on', [workItemId])).rows;
      return {
        workItemId: s(r.work_item_id), projectId: s(r.project_id), title: s(r.title), kind: s(r.kind), level: s(r.level) || 'story', status: s(r.status),
        riskTier: s(r.risk_tier), parentWorkItemId: optStr(r.parent_work_item_id) ?? null, priority: optStr(r.priority) ?? null, dependsOn: deps.map((d) => d.depends_on),
      };
    });
  }

  async task(tenantId: string, taskId: string): Promise<TaskFact | null> {
    const r = await this.one(tenantId, 'SELECT task_id, work_item_id, title, role, status FROM work.tasks WHERE task_id = $1', [taskId]);
    return r ? { taskId: s(r.task_id), workItemId: s(r.work_item_id), title: s(r.title), role: optStr(r.role) ?? null, status: s(r.status) } : null;
  }

  async evidence(tenantId: string, evidenceId: string): Promise<EvidenceFact | null> {
    const r = await this.one(tenantId, 'SELECT evidence_id, project_id, subject_kind, subject_id, method, result, summary FROM evidence.evidence WHERE evidence_id = $1', [evidenceId]);
    return r ? { evidenceId: s(r.evidence_id), projectId: s(r.project_id), subjectKind: s(r.subject_kind), subjectId: s(r.subject_id), method: s(r.method), result: s(r.result), summary: s(r.summary) } : null;
  }

  async approval(tenantId: string, approvalId: string): Promise<ApprovalFact | null> {
    const r = await this.one(tenantId, 'SELECT approval_id, work_item_id, action, decision, approver, decided_at, package FROM evidence.approvals WHERE approval_id = $1', [approvalId]);
    if (!r) return null;
    const pkg = json<Record<string, unknown>>(r.package) ?? {};
    const details = (pkg.details && typeof pkg.details === 'object' ? pkg.details : pkg) as Record<string, unknown>;
    return { approvalId: s(r.approval_id), workItemId: optStr(r.work_item_id) ?? null, action: s(r.action), decision: optStr(r.decision) ?? null, approver: optStr(r.approver) ?? null, decidedAt: optIso(r.decided_at) ?? null, details };
  }

  async specVersion(tenantId: string, specId: string, version: number): Promise<SpecVersionFact | null> {
    const r = await this.one(tenantId, `SELECT v.spec_id, v.version, s.work_item_id, v.body FROM work.spec_versions v JOIN work.specs s ON s.spec_id = v.spec_id
      WHERE v.spec_id = $1 AND v.version = $2`, [specId, version]);
    if (!r) return null;
    const body = json<{ acceptanceCriteria?: Array<{ acId: string; statement: string }> }>(r.body) ?? {};
    return { specId: s(r.spec_id), version: Number(r.version), workItemId: s(r.work_item_id), acceptance: (body.acceptanceCriteria ?? []).map((a) => ({ acId: a.acId, statement: s(a.statement) })) };
  }

  release(tenantId: string, releaseId: string): Promise<ReleaseFact | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>(`SELECT r.release_id, r.project_id, r.version, r.title, r.status, e.name AS environment
        FROM deploy.releases r LEFT JOIN deploy.environments e ON e.environment_id = r.target_environment_id WHERE r.release_id = $1`, [releaseId])).rows[0];
      if (!r) return null;
      const items = (await tx.query<{ work_item_id: string }>('SELECT work_item_id FROM deploy.release_items WHERE release_id = $1 ORDER BY work_item_id', [releaseId])).rows;
      return { releaseId: s(r.release_id), projectId: s(r.project_id), version: s(r.version), title: s(r.title), status: s(r.status), environment: optStr(r.environment) ?? null, workItemIds: items.map((i) => i.work_item_id) };
    });
  }

  async incident(tenantId: string, incidentId: string): Promise<IncidentFact | null> {
    const r = await this.one(tenantId, `SELECT i.incident_id, i.project_id, i.title, i.status, i.severity, i.classification, i.release_id, i.bug_work_item_id, i.rca, e.name AS environment
      FROM monitoring.incidents i LEFT JOIN deploy.environments e ON e.environment_id = i.environment_id WHERE i.incident_id = $1`, [incidentId]);
    if (!r) return null;
    const rca = (json<Record<string, unknown> | null>(r.rca) ?? {}) as Record<string, unknown>;
    return {
      incidentId: s(r.incident_id), projectId: s(r.project_id), title: s(r.title), status: s(r.status), severity: s(r.severity), classification: s(r.classification),
      environment: optStr(r.environment) ?? null, releaseId: optStr(r.release_id) ?? null, bugWorkItemId: optStr(r.bug_work_item_id) ?? null,
      suspectedWorkItemIds: Array.isArray(rca.suspectedWorkItemIds) ? rca.suspectedWorkItemIds.map(String) : [],
    };
  }

  /** Monitoring signals observed per release (the "release without monitoring signal" gap of the chain). */
  releaseSignals(tenantId: string, releaseIds: string[]): Promise<Map<string, number>> {
    if (!releaseIds.length) return Promise.resolve(new Map());
    return this.db.withTenant(tenantId, async (tx) => new Map((await tx.query<{ release_id: string; n: string | number }>(
      'SELECT release_id, count(*) AS n FROM monitoring.signals WHERE release_id = ANY($1::text[]) GROUP BY release_id', [releaseIds])).rows.map((r) => [r.release_id, Number(r.n)])));
  }
}

// ------------------------------------------------------------------ typed requirements
export interface StoredSpecRequirement {
  workItemId: string; projectId: string | null; specId: string; specVersion: number; requirementId: string; kind: RequirementKind; text: string;
  priority: string | null; acceptanceRefs: string[]; source: string | null; status: SpecRequirementStatus; approvalId: string | null;
  decidedBy: string | null; decidedAt: string | null; updatedAt: string;
}
export interface SpecRequirementsStore {
  upsert(tenantId: string, w: RequirementsWrite): Promise<number>;
  list(tenantId: string, workItemId: string, opts?: { allVersions?: boolean }): Promise<StoredSpecRequirement[]>;
}

const toReq = (r: Row): StoredSpecRequirement => ({
  workItemId: s(r.work_item_id), projectId: optStr(r.project_id) ?? null, specId: s(r.spec_id), specVersion: Number(r.spec_version), requirementId: s(r.requirement_id),
  kind: s(r.kind) as RequirementKind, text: s(r.text), priority: optStr(r.priority) ?? null, acceptanceRefs: (r.acceptance_refs as string[]) ?? [], source: optStr(r.source) ?? null,
  status: s(r.status) as SpecRequirementStatus, approvalId: optStr(r.approval_id) ?? null, decidedBy: optStr(r.decided_by) ?? null, decidedAt: optIso(r.decided_at) ?? null, updatedAt: iso(r.updated_at),
});

/** Latest spec version of the work item first; with `allVersions: false` only that version (default). */
export function latestVersionOnly(rows: StoredSpecRequirement[]): StoredSpecRequirement[] {
  const top = Math.max(-1, ...rows.map((r) => r.specVersion));
  return rows.filter((r) => r.specVersion === top);
}

export class PgSpecRequirementsStore implements SpecRequirementsStore {
  constructor(private readonly db: Db) {}
  upsert(tenantId: string, w: RequirementsWrite): Promise<number> {
    return this.db.withTenant(tenantId, (tx) => upsertRequirementsTx(tx, tenantId, w));
  }
  async list(tenantId: string, workItemId: string, opts: { allVersions?: boolean } = {}): Promise<StoredSpecRequirement[]> {
    const rows = await this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      'SELECT * FROM work.spec_requirements WHERE work_item_id = $1 ORDER BY spec_version DESC, kind, requirement_id', [workItemId])).rows.map(toReq));
    return opts.allVersions ? rows : latestVersionOnly(rows);
  }
}

async function upsertRequirementsTx(tx: SqlExecutor, tenantId: string, w: RequirementsWrite): Promise<number> {
  for (const r of w.items) {
    await tx.query(`INSERT INTO work.spec_requirements (tenant_id, project_id, work_item_id, spec_id, spec_version, requirement_id, kind, text, priority, acceptance_refs, source, status, approval_id, decided_by, decided_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (tenant_id, spec_id, spec_version, requirement_id) DO UPDATE SET kind = EXCLUDED.kind, text = EXCLUDED.text, priority = EXCLUDED.priority,
        acceptance_refs = EXCLUDED.acceptance_refs, source = EXCLUDED.source, project_id = COALESCE(EXCLUDED.project_id, work.spec_requirements.project_id),
        -- a decision is final for that version: a replayed "requested" never downgrades it
        status = CASE WHEN work.spec_requirements.status IN ('approved','rejected','superseded') AND EXCLUDED.status = 'proposed' THEN work.spec_requirements.status ELSE EXCLUDED.status END,
        approval_id = COALESCE(EXCLUDED.approval_id, work.spec_requirements.approval_id),
        decided_by = COALESCE(EXCLUDED.decided_by, work.spec_requirements.decided_by), decided_at = COALESCE(EXCLUDED.decided_at, work.spec_requirements.decided_at), updated_at = now()`,
    [tenantId, w.projectId, w.workItemId, w.specId, w.specVersion, r.requirementId, r.kind, r.text, r.priority, r.acceptanceRefs, r.source, w.status, w.approvalId, w.decidedBy, w.decidedAt]);
  }
  if (w.status === 'approved') {
    // an approved version supersedes the approved requirements of earlier versions of the same spec
    await tx.query(`UPDATE work.spec_requirements SET status = 'superseded', updated_at = now() WHERE spec_id = $1 AND spec_version < $2 AND status = 'approved'`, [w.specId, w.specVersion]);
  }
  return w.items.length;
}

export class InMemorySpecRequirementsStore implements SpecRequirementsStore {
  readonly rows = new Map<string, StoredSpecRequirement>();
  async upsert(_tenantId: string, w: RequirementsWrite) {
    for (const r of w.items) {
      const k = `${w.specId}|${w.specVersion}|${r.requirementId}`;
      const prev = this.rows.get(k);
      const keep = prev && prev.status !== 'proposed' && w.status === 'proposed';
      this.rows.set(k, { workItemId: w.workItemId, projectId: w.projectId ?? prev?.projectId ?? null, specId: w.specId, specVersion: w.specVersion, ...r,
        status: keep ? prev.status : w.status, approvalId: w.approvalId ?? prev?.approvalId ?? null, decidedBy: w.decidedBy ?? prev?.decidedBy ?? null,
        decidedAt: w.decidedAt ?? prev?.decidedAt ?? null, updatedAt: new Date().toISOString() });
    }
    if (w.status === 'approved') for (const r of this.rows.values()) if (r.specId === w.specId && r.specVersion < w.specVersion && r.status === 'approved') r.status = 'superseded';
    return w.items.length;
  }
  async list(_tenantId: string, workItemId: string, opts: { allVersions?: boolean } = {}) {
    const rows = [...this.rows.values()].filter((r) => r.workItemId === workItemId).sort((a, b) => b.specVersion - a.specVersion || a.kind.localeCompare(b.kind) || a.requirementId.localeCompare(b.requirementId));
    return opts.allVersions ? rows : latestVersionOnly(rows);
  }
}

// ------------------------------------------------------------------ projector cursor
export interface ProjectionCursor { lastSeq: number; lastEventId: string | null; projected: number; lastError: string | null; updatedAt: string | null }
export interface CursorStore {
  get(tenantId: string): Promise<ProjectionCursor>;
  save(tenantId: string, c: { lastSeq: number; lastEventId: string | null; projectedDelta: number; lastError: string | null }): Promise<void>;
  /** Tenants whose event log is ahead of their cursor (owner role: cross-tenant discovery only). */
  pendingTenants(): Promise<string[]>;
}
const EMPTY: ProjectionCursor = { lastSeq: 0, lastEventId: null, projected: 0, lastError: null, updatedAt: null };

export class PgCursorStore implements CursorStore {
  constructor(private readonly db: Db) {}
  async get(tenantId: string): Promise<ProjectionCursor> {
    const r = await this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM work.trace_projection_cursors WHERE tenant_id = $1', [tenantId])).rows[0]);
    return r ? { lastSeq: Number(r.last_seq), lastEventId: optStr(r.last_event_id) ?? null, projected: Number(r.projected), lastError: optStr(r.last_error) ?? null, updatedAt: optIso(r.updated_at) ?? null } : { ...EMPTY };
  }
  async save(tenantId: string, c: { lastSeq: number; lastEventId: string | null; projectedDelta: number; lastError: string | null }) {
    await this.db.withTenant(tenantId, (tx) => tx.query(`INSERT INTO work.trace_projection_cursors (tenant_id, last_seq, last_event_id, projected, last_error, updated_at)
      VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (tenant_id) DO UPDATE SET last_seq = GREATEST(work.trace_projection_cursors.last_seq, EXCLUDED.last_seq),
        last_event_id = COALESCE(EXCLUDED.last_event_id, work.trace_projection_cursors.last_event_id), projected = work.trace_projection_cursors.projected + $4,
        last_error = EXCLUDED.last_error, updated_at = now()`, [tenantId, c.lastSeq, c.lastEventId, c.projectedDelta, c.lastError?.slice(0, 2000) ?? null]));
  }
  pendingTenants(): Promise<string[]> {
    return this.db.system(async (tx) => (await tx.query<{ tenant_id: string }>(`SELECT h.tenant_id FROM events.chain_heads h
      LEFT JOIN work.trace_projection_cursors c ON c.tenant_id = h.tenant_id WHERE h.last_seq > COALESCE(c.last_seq, 0) ORDER BY h.tenant_id`)).rows.map((r) => r.tenant_id));
  }
}

export class InMemoryCursorStore implements CursorStore {
  readonly cursors = new Map<string, ProjectionCursor>();
  heads = new Map<string, number>();
  async get(tenantId: string) { return { ...(this.cursors.get(tenantId) ?? EMPTY) }; }
  async save(tenantId: string, c: { lastSeq: number; lastEventId: string | null; projectedDelta: number; lastError: string | null }) {
    const p = this.cursors.get(tenantId) ?? { ...EMPTY };
    this.cursors.set(tenantId, { lastSeq: Math.max(p.lastSeq, c.lastSeq), lastEventId: c.lastEventId ?? p.lastEventId, projected: p.projected + c.projectedDelta, lastError: c.lastError, updatedAt: new Date().toISOString() });
  }
  async pendingTenants() { return [...this.heads].filter(([t, seq]) => seq > (this.cursors.get(t)?.lastSeq ?? 0)).map(([t]) => t); }
}
