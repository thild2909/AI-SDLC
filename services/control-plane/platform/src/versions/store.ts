/**
 * Persistence of artifact versions (migration 0059): PostgreSQL (RLS, append-only tables) and an in-memory twin for
 * unit tests. Recording a design version is serialised per design key (transaction-scoped advisory lock) so two
 * concurrent recorders never assign the same version number or split one content hash over two versions.
 */
import type { Db, SqlExecutor } from '../db/db.js';
import { hashObject, iso, json } from '../common/util.js';
import {
  isDesignSchema, planDesignVersion, type BaselineFacts, type DesignCandidate, type DesignSchema, type DesignVersionRecord, type ReleaseBaselineRecord,
} from './model.js';

export interface RecordDesignInput { designKey: string; schema: DesignSchema; contentHash: string; truncated: boolean; candidate: DesignCandidate }
export interface RecordDesignResult { record: DesignVersionRecord; created: boolean }

export interface VersionsRepo {
  /** Design evidence (harness_completion of a design schema) not yet mapped to a version, oldest first. */
  unversionedDesigns(tenantId: string, limit: number): Promise<DesignCandidate[]>;
  recordDesign(tenantId: string, input: RecordDesignInput, at: string): Promise<RecordDesignResult>;
  designVersions(tenantId: string, filter: { workItemIds?: string[]; designKey?: string }): Promise<DesignVersionRecord[]>;
  /** Null when the release does not exist (under the caller's tenant). */
  baselineFacts(tenantId: string, releaseId: string): Promise<Omit<BaselineFacts, 'designs'> | null>;
  /** Inserts unless a baseline for (release, revision) exists; returns the stored one either way. */
  insertBaseline(tenantId: string, b: ReleaseBaselineRecord): Promise<{ record: ReleaseBaselineRecord; created: boolean }>;
  baselines(tenantId: string, releaseId: string): Promise<ReleaseBaselineRecord[]>;
}

// ------------------------------------------------------------------ in-memory (unit tests)
export class InMemoryVersionsRepo implements VersionsRepo {
  readonly candidates = new Map<string, DesignCandidate[]>();
  readonly facts = new Map<string, Omit<BaselineFacts, 'designs'>>();
  private readonly versions = new Map<string, DesignVersionRecord[]>();
  private readonly mapped = new Map<string, Set<string>>();
  private readonly stored = new Map<string, ReleaseBaselineRecord[]>();
  private list<T>(m: Map<string, T[]>, t: string): T[] { let l = m.get(t); if (!l) { l = []; m.set(t, l); } return l; }

  async unversionedDesigns(tenantId: string, limit: number) {
    const done = this.mapped.get(tenantId) ?? new Set();
    return this.list(this.candidates, tenantId).filter((c) => !done.has(c.evidenceId)).slice(0, limit);
  }
  async recordDesign(tenantId: string, input: RecordDesignInput, at: string): Promise<RecordDesignResult> {
    const all = this.list(this.versions, tenantId);
    const plan = planDesignVersion(all.filter((v) => v.designKey === input.designKey), input.contentHash);
    let record: DesignVersionRecord;
    if (plan.kind === 'existing') record = all.find((v) => v.designKey === input.designKey && v.version === plan.version)!;
    else {
      const c = input.candidate;
      record = { designKey: input.designKey, version: plan.version, schema: input.schema, projectId: c.projectId, workItemId: c.workItemId, taskId: c.taskId, evidenceId: c.evidenceId,
        contentHash: input.contentHash, truncated: input.truncated, supersedesVersion: plan.supersedesVersion, createdAt: at };
      all.push(record);
    }
    const m = this.mapped.get(tenantId) ?? new Set<string>(); m.add(input.candidate.evidenceId); this.mapped.set(tenantId, m);
    return { record, created: plan.kind === 'new' };
  }
  async designVersions(tenantId: string, f: { workItemIds?: string[]; designKey?: string }) {
    return this.list(this.versions, tenantId).filter((v) => (!f.workItemIds || f.workItemIds.includes(v.workItemId)) && (!f.designKey || v.designKey === f.designKey));
  }
  async baselineFacts(tenantId: string, releaseId: string) { return this.facts.get(`${tenantId}/${releaseId}`) ?? null; }
  async insertBaseline(tenantId: string, b: ReleaseBaselineRecord) {
    const l = this.list(this.stored, tenantId);
    const ex = l.find((x) => x.releaseId === b.releaseId && x.releaseRevision === b.releaseRevision);
    if (ex) return { record: ex, created: false };
    l.push(b);
    return { record: b, created: true };
  }
  async baselines(tenantId: string, releaseId: string) {
    return this.list(this.stored, tenantId).filter((b) => b.releaseId === releaseId).sort((a, b) => b.releaseRevision - a.releaseRevision);
  }
}

// ------------------------------------------------------------------ PostgreSQL
type Row = Record<string, unknown>;
const DESIGN_RE = '"output_schema"\\s*:\\s*"(design-note|ui-spec|data-model)@1"';

function rowToDesign(r: Row): DesignVersionRecord {
  const schema = String(r.schema_ref);
  if (!isDesignSchema(schema)) throw new Error(`unexpected design schema ${schema}`);
  return {
    designKey: String(r.design_key), version: Number(r.version), schema, projectId: r.project_id == null ? null : String(r.project_id), workItemId: String(r.work_item_id),
    taskId: String(r.task_id), evidenceId: String(r.evidence_id), contentHash: String(r.content_hash), truncated: r.content_truncated === true,
    supersedesVersion: r.supersedes_version == null ? null : Number(r.supersedes_version), createdAt: iso(r.created_at),
  };
}
function rowToBaseline(r: Row): ReleaseBaselineRecord {
  return {
    baselineId: String(r.baseline_id), releaseId: String(r.release_id), projectId: String(r.project_id), releaseVersion: String(r.release_version),
    releaseRevision: Number(r.release_revision), deploymentId: r.deployment_id == null ? null : String(r.deployment_id), snapshot: json(r.snapshot),
    snapshotHash: String(r.snapshot_hash), capturedBy: String(r.captured_by), capturedAt: iso(r.captured_at),
  };
}
const DESIGN_COLS = 'design_key, version, schema_ref, project_id, work_item_id, task_id, evidence_id, content_hash, content_truncated, supersedes_version, created_at';
const BASELINE_COLS = 'baseline_id, release_id, project_id, release_version, release_revision, deployment_id, snapshot, snapshot_hash, captured_by, captured_at';

export class PgVersionsRepo implements VersionsRepo {
  constructor(private readonly db: Db) {}

  unversionedDesigns(tenantId: string, limit: number): Promise<DesignCandidate[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT e.evidence_id, e.project_id, e.subject_id AS task_id, k.work_item_id, e.summary, e.created_at
         FROM evidence.evidence e JOIN work.tasks k ON k.task_id = e.subject_id
        WHERE e.subject_kind = 'task' AND e.method = 'harness_completion' AND e.summary ~ $1
          AND NOT EXISTS (SELECT 1 FROM evidence.design_version_evidence m WHERE m.evidence_id = e.evidence_id)
        ORDER BY e.created_at, e.evidence_id LIMIT $2`, [DESIGN_RE, limit])).rows
      .map((r) => ({ evidenceId: String(r.evidence_id), projectId: r.project_id == null ? null : String(r.project_id), taskId: String(r.task_id), workItemId: String(r.work_item_id), summary: String(r.summary ?? ''), createdAt: iso(r.created_at) })));
  }

  recordDesign(tenantId: string, input: RecordDesignInput, at: string): Promise<RecordDesignResult> {
    return this.db.withTenant(tenantId, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`design_version:${tenantId}:${input.designKey}`]);
      const existing = (await tx.query<Row>(`SELECT ${DESIGN_COLS} FROM evidence.design_versions WHERE design_key = $1`, [input.designKey])).rows.map(rowToDesign);
      const plan = planDesignVersion(existing, input.contentHash);
      let record: DesignVersionRecord;
      if (plan.kind === 'existing') record = existing.find((v) => v.version === plan.version)!;
      else {
        const c = input.candidate;
        record = rowToDesign((await tx.query<Row>(
          `INSERT INTO evidence.design_versions (tenant_id, design_key, version, schema_ref, project_id, work_item_id, task_id, evidence_id, content_hash, content_truncated, supersedes_version, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${DESIGN_COLS}`,
          [tenantId, input.designKey, plan.version, input.schema, c.projectId, c.workItemId, c.taskId, c.evidenceId, input.contentHash, input.truncated, plan.supersedesVersion, at])).rows[0]!);
      }
      await tx.query(`INSERT INTO evidence.design_version_evidence (tenant_id, evidence_id, design_key, version, recorded_at) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (tenant_id, evidence_id) DO NOTHING`, [tenantId, input.candidate.evidenceId, record.designKey, record.version, at]);
      return { record, created: plan.kind === 'new' };
    });
  }

  designVersions(tenantId: string, f: { workItemIds?: string[]; designKey?: string }): Promise<DesignVersionRecord[]> {
    const where = ['TRUE']; const params: unknown[] = [];
    if (f.workItemIds) { params.push(f.workItemIds); where.push(`work_item_id = ANY($${params.length}::text[])`); }
    if (f.designKey) { params.push(f.designKey); where.push(`design_key = $${params.length}`); }
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT ${DESIGN_COLS} FROM evidence.design_versions WHERE ${where.join(' AND ')} ORDER BY design_key, version`, params)).rows.map(rowToDesign));
  }

  baselineFacts(tenantId: string, releaseId: string): Promise<Omit<BaselineFacts, 'designs'> | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>('SELECT release_id, project_id, version, revision, status, max_tier, artifacts, released_at FROM deploy.releases WHERE release_id = $1', [releaseId])).rows[0];
      if (!r) return null;
      const items = (await tx.query<Row>('SELECT work_item_id, title, risk_tier FROM deploy.release_items WHERE release_id = $1 ORDER BY work_item_id', [releaseId])).rows
        .map((x) => ({ workItemId: String(x.work_item_id), title: String(x.title), riskTier: String(x.risk_tier) }));
      const ids = items.map((i) => i.workItemId);
      const specs = await this.specs(tx, ids);
      const architecture = (await tx.query<Row>(`SELECT d.document_id, d.title, v.version, v.content_hash, v.status FROM arch.documents d
          JOIN arch.document_versions v ON v.document_id = d.document_id AND v.version = d.current_version
         WHERE d.project_id = $1 AND d.status = 'active' AND d.current_version > 0 ORDER BY d.document_id`, [String(r.project_id)])).rows
        .map((x) => ({ documentId: String(x.document_id), title: String(x.title), version: Number(x.version), contentHash: String(x.content_hash), status: String(x.status) }));
      const artifacts = json<Array<{ name: string; digest: string }>>(r.artifacts ?? []).map((a) => ({ name: String(a.name), digest: String(a.digest) }));
      return {
        release: { releaseId: String(r.release_id), projectId: String(r.project_id), version: String(r.version), revision: Number(r.revision), status: String(r.status), maxTier: String(r.max_tier), artifacts, releasedAt: r.released_at ? iso(r.released_at) : null },
        items, specs, architecture,
      };
    });
  }

  private async specs(tx: SqlExecutor, ids: string[]): Promise<BaselineFacts['specs']> {
    if (!ids.length) return [];
    const platform = (await tx.query<Row>(`SELECT s.work_item_id, s.spec_id, v.version, v.status, v.content_hash FROM work.specs s JOIN work.spec_versions v ON v.spec_id = s.spec_id
      WHERE s.work_item_id = ANY($1::text[])`, [ids])).rows
      .map((x) => ({ workItemId: String(x.work_item_id), specId: String(x.spec_id), version: Number(x.version), status: String(x.status), contentHash: String(x.content_hash), source: 'platform_spec' as const }));
    const covered = new Set(platform.map((s) => s.workItemId));
    const rest = ids.filter((i) => !covered.has(i));
    if (!rest.length) return platform;
    // orchestrator-drafted specs exist only as projected requirements (0043): pin the latest version of each
    const rows = (await tx.query<Row>(`SELECT work_item_id, spec_id, spec_version, requirement_id, kind, text, acceptance_refs, status FROM work.spec_requirements
      WHERE work_item_id = ANY($1::text[]) ORDER BY work_item_id, spec_version DESC, requirement_id`, [rest])).rows;
    const projected: BaselineFacts['specs'] = [];
    for (const wi of rest) {
      const mine = rows.filter((x) => String(x.work_item_id) === wi);
      if (!mine.length) continue;
      const top = mine.filter((x) => Number(x.spec_version) === Number(mine[0]!.spec_version) && String(x.spec_id) === String(mine[0]!.spec_id));
      const statuses = new Set(top.map((x) => String(x.status)));
      projected.push({
        workItemId: wi, specId: String(top[0]!.spec_id), version: Number(top[0]!.spec_version),
        status: statuses.size === 1 ? [...statuses][0]! : statuses.has('approved') ? 'approved' : 'proposed', source: 'spec_requirements',
        contentHash: hashObject(top.map((x) => ({ id: String(x.requirement_id), kind: String(x.kind), text: String(x.text), acceptanceRefs: (x.acceptance_refs as string[] | null) ?? [] }))),
      });
    }
    return [...platform, ...projected];
  }

  insertBaseline(tenantId: string, b: ReleaseBaselineRecord): Promise<{ record: ReleaseBaselineRecord; created: boolean }> {
    return this.db.withTenant(tenantId, async (tx) => {
      const ins = await tx.query<Row>(`INSERT INTO deploy.release_baselines (baseline_id, tenant_id, release_id, project_id, release_version, release_revision, deployment_id, snapshot, snapshot_hash, captured_by, captured_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (tenant_id, release_id, release_revision) DO NOTHING RETURNING ${BASELINE_COLS}`,
        [b.baselineId, tenantId, b.releaseId, b.projectId, b.releaseVersion, b.releaseRevision, b.deploymentId, JSON.stringify(b.snapshot), b.snapshotHash, b.capturedBy, b.capturedAt]);
      if (ins.rows[0]) return { record: rowToBaseline(ins.rows[0]), created: true };
      const ex = (await tx.query<Row>(`SELECT ${BASELINE_COLS} FROM deploy.release_baselines WHERE release_id = $1 AND release_revision = $2`, [b.releaseId, b.releaseRevision])).rows[0]!;
      return { record: rowToBaseline(ex), created: false };
    });
  }

  baselines(tenantId: string, releaseId: string): Promise<ReleaseBaselineRecord[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT ${BASELINE_COLS} FROM deploy.release_baselines WHERE release_id = $1 ORDER BY release_revision DESC`, [releaseId])).rows.map(rowToBaseline));
  }
}
