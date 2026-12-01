/** PostgreSQL evidence repository (schema `evidence`, 0004). Evidence / artifact links / ledger are append-only. */
import type { Db, SqlExecutor } from '../db/db.js';
import type { Approval, GateResult, Unknown } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { hashObject, iso, json, optIso, optStr } from '../common/util.js';
import type { ArtifactRecord, BindingRecord, CoverageEntry, StoredEvidence } from './core.js';

type Row = Record<string, unknown>;
const pgCode = (e: unknown) => (e as { code?: string } | null)?.code;
const EVIDENCE_COLS = `e.evidence_id, e.tenant_id, e.project_id, e.subject_kind, e.subject_id, e.operation, e.method, e.params, e.result, e.confidence, e.authority,
  e.environment, e.coverage, e.limitations, e.links, e.carries_untrusted_content, e.summary, e.lineage_key, e.evidence_version, e.producer, e.created_at,
  COALESCE((SELECT json_agg(json_build_object('role', a.role, 'sha256', a.sha256, 'contentType', a.content_type) ORDER BY a.position)
            FROM evidence.evidence_artifacts a WHERE a.evidence_id = e.evidence_id), '[]'::json) AS artifacts`;

export function toEvidence(r: Row): StoredEvidence {
  const artifacts = json<{ role: string; sha256: string; contentType: string | null }[]>(r.artifacts).map((a) => ({ role: a.role as StoredEvidence['artifacts'][number]['role'], sha256: a.sha256, ...(a.contentType ? { contentType: a.contentType } : {}) }));
  const ev: StoredEvidence = {
    evidenceId: String(r.evidence_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), subject: { kind: String(r.subject_kind), id: String(r.subject_id) },
    operation: String(r.operation), method: String(r.method), params: json(r.params ?? {}), result: r.result as StoredEvidence['result'], confidence: r.confidence as StoredEvidence['confidence'],
    authority: r.authority as StoredEvidence['authority'], environment: json(r.environment), limitations: json(r.limitations ?? []), artifacts, links: (r.links as string[]) ?? [],
    carriesUntrustedContent: Boolean(r.carries_untrusted_content), producer: json(r.producer), summary: String(r.summary ?? ''), lineageKey: String(r.lineage_key),
    evidenceVersion: Number(r.evidence_version), createdAt: iso(r.created_at),
  };
  if (r.coverage) ev.coverage = json(r.coverage);
  return ev;
}
const toBinding = (r: Row): BindingRecord => {
  const b: BindingRecord = { tenantId: String(r.tenant_id), evidenceId: String(r.evidence_id), targetKind: String(r.target_kind), targetId: String(r.target_id), role: r.role as BindingRecord['role'], boundAt: iso(r.bound_at) };
  const w = optIso(r.withdrawn_at); if (w) b.withdrawnAt = w;
  const wr = optStr(r.withdrawn_reason); if (wr) b.withdrawnReason = wr;
  return b;
};
export const toUnknown = (r: Row): Unknown => ({
  unknownId: String(r.unknown_id), tenantId: String(r.tenant_id), ...(r.task_id ? { taskId: String(r.task_id) } : {}), ...(r.work_item_id ? { workItemId: String(r.work_item_id) } : {}),
  question: String(r.question), severity: r.severity as Unknown['severity'], status: r.status as Unknown['status'], probes: json(r.probes ?? []),
  evidenceFor: (r.evidence_for as string[]) ?? [], evidenceAgainst: (r.evidence_against as string[]) ?? [],
  ...(r.resolution !== null && r.resolution !== undefined ? { resolution: { text: String(r.resolution), evidenceIds: (r.resolution_evidence as string[]) ?? [] } } : {}), revision: Number(r.revision),
});
export const toGate = (r: Row): GateResult => ({
  gateResultId: String(r.gate_result_id), tenantId: String(r.tenant_id), ...(r.task_id ? { taskId: String(r.task_id) } : {}), ...(r.work_item_id ? { workItemId: String(r.work_item_id) } : {}),
  gate: r.gate as GateResult['gate'], status: r.status as GateResult['status'], ...(r.proof_level ? { proofLevel: r.proof_level as GateResult['proofLevel'] } : {}),
  evidenceIds: (r.evidence_ids as string[]) ?? [], evidenceVersions: json(r.evidence_versions), reasons: json(r.reasons ?? []),
  ...(r.waiver_approval_id ? { waiverApprovalId: String(r.waiver_approval_id) } : {}), evaluatedAt: iso(r.evaluated_at),
});
export const toApproval = (r: Row): Approval => ({
  approvalId: String(r.approval_id), tenantId: String(r.tenant_id), ...(r.task_id ? { taskId: String(r.task_id) } : {}), ...(r.work_item_id ? { workItemId: String(r.work_item_id) } : {}),
  action: String(r.action), sideEffectClass: r.side_effect_class as Approval['sideEffectClass'], packageHash: String(r.package_hash), requestedBy: String(r.requested_by),
  ...(r.approver ? { approver: String(r.approver) } : {}), ...(r.second_approver ? { secondApprover: String(r.second_approver) } : {}),
  ...(r.decision ? { decision: r.decision as Approval['decision'] } : {}), ...(r.rationale ? { rationale: String(r.rationale) } : {}),
  requestedAt: iso(r.requested_at), ...(r.decided_at ? { decidedAt: iso(r.decided_at) } : {}), expiresAt: iso(r.expires_at),
});

export class PgEvidenceRepository {
  constructor(private readonly db: Db) {}
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) return fn(outer);
    return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx }));
  }
  private x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'evidence repository requires a transaction'); return ctx.tx; }

  /** Append; version = latest(lineage)+1 assigned under a lineage advisory lock. Idempotent on evidence id. */
  async appendEvidence(ctx: TxContext, ev: Omit<StoredEvidence, 'evidenceVersion'>): Promise<{ evidence: StoredEvidence; inserted: boolean }> {
    const tx = this.x(ctx);
    const existing = await tx.query<Row>(`SELECT ${EVIDENCE_COLS} FROM evidence.evidence e WHERE e.evidence_id = $1`, [ev.evidenceId]);
    if (existing.rows[0]) return { evidence: toEvidence(existing.rows[0]), inserted: false };
    for (const a of ev.artifacts) {
      if (!(await tx.query('SELECT 1 FROM evidence.artifacts WHERE sha256 = $1', [a.sha256])).rows.length) throw new PlatformError('BAD_INPUT', `artifact ${a.sha256} not registered (upload it first)`, 'ARTIFACT_MISSING');
    }
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${ev.tenantId}|${ev.lineageKey}`]);
    const v = await tx.query<{ v: number | null }>('SELECT max(evidence_version) AS v FROM evidence.evidence WHERE lineage_key = $1', [ev.lineageKey]);
    const version = Number(v.rows[0]?.v ?? 0) + 1;
    try {
      await tx.query(
        `INSERT INTO evidence.evidence (evidence_id, tenant_id, project_id, subject_kind, subject_id, operation, method, params, params_hash, result, confidence, authority, environment,
           coverage, limitations, links, carries_untrusted_content, summary, lineage_key, evidence_version, producer, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17,$18,$19,$20,$21::jsonb,$22)`,
        [ev.evidenceId, ev.tenantId, ev.projectId, ev.subject.kind, ev.subject.id, ev.operation, ev.method, JSON.stringify(ev.params), hashObject(ev.params), ev.result, ev.confidence,
          ev.authority, JSON.stringify(ev.environment), ev.coverage ? JSON.stringify(ev.coverage) : null, JSON.stringify(ev.limitations), ev.links, ev.carriesUntrustedContent, ev.summary,
          ev.lineageKey, version, JSON.stringify(ev.producer), ev.createdAt]);
    } catch (e) {
      if (pgCode(e) === '42501') throw new PlatformError('PERMISSION_DENIED', 'evidence tenant does not match the caller tenant', 'TENANT_MISMATCH');
      throw e;
    }
    let pos = 0;
    for (const a of ev.artifacts) await tx.query('INSERT INTO evidence.evidence_artifacts (evidence_id, tenant_id, sha256, role, content_type, position) VALUES ($1,$2,$3,$4,$5,$6)', [ev.evidenceId, ev.tenantId, a.sha256, a.role, a.contentType ?? null, pos++]);
    return { evidence: { ...ev, evidenceVersion: version } as StoredEvidence, inserted: true };
  }
  async getEvidence(ctx: TxContext, id: string) { const r = await this.x(ctx).query<Row>(`SELECT ${EVIDENCE_COLS} FROM evidence.evidence e WHERE e.evidence_id = $1`, [id]); return r.rows[0] ? toEvidence(r.rows[0]) : undefined; }
  async getEvidenceMany(ctx: TxContext, ids: string[]) {
    if (!ids.length) return [];
    return (await this.x(ctx).query<Row>(`SELECT ${EVIDENCE_COLS} FROM evidence.evidence e WHERE e.evidence_id = ANY($1::text[])`, [[...new Set(ids)]])).rows.map(toEvidence);
  }
  async latestVersions(ctx: TxContext, keys: string[]) {
    if (!keys.length) return {};
    const r = await this.x(ctx).query<{ lineage_key: string; v: number }>('SELECT lineage_key, max(evidence_version) AS v FROM evidence.evidence WHERE lineage_key = ANY($1::text[]) GROUP BY lineage_key', [[...new Set(keys)]]);
    return Object.fromEntries(r.rows.map((y) => [y.lineage_key, Number(y.v)])) as Record<string, number>;
  }

  async putArtifact(ctx: TxContext, a: ArtifactRecord) {
    await this.x(ctx).query(`INSERT INTO evidence.artifacts (sha256, tenant_id, s3_key, size_bytes, content_type, object_lock, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant_id, sha256) DO UPDATE SET object_lock = evidence.artifacts.object_lock OR EXCLUDED.object_lock`, [a.sha256, a.tenantId, a.s3Key, a.sizeBytes, a.contentType ?? null, a.objectLock, a.createdAt]);
  }
  async getArtifact(ctx: TxContext, sha: string): Promise<ArtifactRecord | undefined> {
    const y = (await this.x(ctx).query<Row>('SELECT * FROM evidence.artifacts WHERE sha256 = $1', [sha])).rows[0];
    return y ? { tenantId: String(y.tenant_id), sha256: String(y.sha256), s3Key: String(y.s3_key), sizeBytes: Number(y.size_bytes), objectLock: Boolean(y.object_lock), createdAt: iso(y.created_at), ...(y.content_type ? { contentType: String(y.content_type) } : {}) } : undefined;
  }

  async insertBinding(ctx: TxContext, b: BindingRecord): Promise<{ binding: BindingRecord; inserted: boolean }> {
    const tx = this.x(ctx);
    const prev = (await tx.query<Row>('SELECT * FROM evidence.bindings WHERE evidence_id = $1 AND target_kind = $2 AND target_id = $3', [b.evidenceId, b.targetKind, b.targetId])).rows[0];
    if (prev) {
      const pb = toBinding(prev);
      if (pb.withdrawnAt) throw new PlatformError('BAD_INPUT', 'binding was withdrawn and cannot be re-bound (append-only)', 'APPEND_ONLY');
      if (pb.role !== b.role) throw new PlatformError('BUSY', `binding already exists with role ${pb.role}`, 'CONFLICT');
      return { binding: pb, inserted: false };
    }
    if (!(await tx.query('SELECT 1 FROM evidence.evidence WHERE evidence_id = $1', [b.evidenceId])).rows.length) throw new PlatformError('NOT_FOUND', `evidence ${b.evidenceId} not found`, 'NOT_FOUND');
    const r = await tx.query<Row>('INSERT INTO evidence.bindings (tenant_id, evidence_id, target_kind, target_id, role, bound_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [b.tenantId, b.evidenceId, b.targetKind, b.targetId, b.role, b.boundAt]);
    return { binding: toBinding(r.rows[0]!), inserted: true };
  }
  async withdrawBinding(ctx: TxContext, evidenceId: string, kind: string, id: string, at: string, reason: string) {
    const tx = this.x(ctx);
    await tx.query('UPDATE evidence.bindings SET withdrawn_at = $4, withdrawn_reason = $5 WHERE evidence_id = $1 AND target_kind = $2 AND target_id = $3 AND withdrawn_at IS NULL', [evidenceId, kind, id, at, reason]);
    const r = await tx.query<Row>('SELECT * FROM evidence.bindings WHERE evidence_id = $1 AND target_kind = $2 AND target_id = $3', [evidenceId, kind, id]);
    if (!r.rows[0]) throw new PlatformError('NOT_FOUND', 'binding not found', 'NOT_FOUND');
    return toBinding(r.rows[0]);
  }
  async listBindings(ctx: TxContext, q: { targetKind?: string; targetId?: string; targetIds?: string[]; evidenceId?: string; evidenceIds?: string[]; includeWithdrawn?: boolean }) {
    return (await this.x(ctx).query<Row>(
      `SELECT * FROM evidence.bindings WHERE ($1::text IS NULL OR target_kind = $1) AND ($2::text IS NULL OR target_id = $2) AND ($3::text[] IS NULL OR target_id = ANY($3::text[]))
         AND ($4::text IS NULL OR evidence_id = $4) AND ($5::text[] IS NULL OR evidence_id = ANY($5::text[])) AND ($6::boolean OR withdrawn_at IS NULL) ORDER BY bound_at, evidence_id`,
      [q.targetKind ?? null, q.targetId ?? null, q.targetIds ?? null, q.evidenceId ?? null, q.evidenceIds ?? null, !!q.includeWithdrawn])).rows.map(toBinding);
  }

  async insertUnknown(ctx: TxContext, u: Unknown) {
    await this.x(ctx).query(`INSERT INTO evidence.unknowns (unknown_id, tenant_id, task_id, work_item_id, question, severity, status, probes, evidence_for, evidence_against, resolution, resolution_evidence, revision)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)`,
      [u.unknownId, u.tenantId, u.taskId ?? null, u.workItemId ?? null, u.question, u.severity, u.status, JSON.stringify(u.probes), u.evidenceFor, u.evidenceAgainst, u.resolution?.text ?? null, u.resolution?.evidenceIds ?? null, u.revision]);
    return u;
  }
  async getUnknown(ctx: TxContext, id: string) { const r = await this.x(ctx).query<Row>('SELECT * FROM evidence.unknowns WHERE unknown_id = $1', [id]); return r.rows[0] ? toUnknown(r.rows[0]) : undefined; }
  async updateUnknown(ctx: TxContext, u: Unknown, expectedRevision: number) {
    try {
      const r = await this.x(ctx).query<Row>(`UPDATE evidence.unknowns SET status = $2, probes = $3::jsonb, evidence_for = $4, evidence_against = $5, resolution = $6, resolution_evidence = $7, revision = revision + 1, updated_at = now()
         WHERE unknown_id = $1 AND revision = $8 RETURNING *`,
        [u.unknownId, u.status, JSON.stringify(u.probes), u.evidenceFor, u.evidenceAgainst, u.resolution?.text ?? null, u.resolution?.evidenceIds ?? null, expectedRevision]);
      if (!r.rows[0]) throw new PlatformError('BUSY', `unknown ${u.unknownId} revision ≠ expected ${expectedRevision}`, 'CONFLICT');
      return toUnknown(r.rows[0]);
    } catch (e) {
      if (pgCode(e) === '23514') throw new PlatformError('BAD_INPUT', `unknown check violated: ${(e as Error).message}`, 'INVALID');
      throw e;
    }
  }
  async listUnknowns(ctx: TxContext, q: { taskId?: string; workItemId?: string }) {
    return (await this.x(ctx).query<Row>('SELECT * FROM evidence.unknowns WHERE ($1::text IS NULL OR task_id = $1) AND ($2::text IS NULL OR work_item_id = $2) ORDER BY unknown_id', [q.taskId ?? null, q.workItemId ?? null])).rows.map(toUnknown);
  }

  async insertGateResult(ctx: TxContext, g: GateResult) {
    await this.x(ctx).query(`INSERT INTO evidence.gate_results (gate_result_id, tenant_id, task_id, work_item_id, gate, status, proof_level, evidence_ids, evidence_versions, reasons, waiver_approval_id, evaluated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12)`,
      [g.gateResultId, g.tenantId, g.taskId ?? null, g.workItemId ?? null, g.gate, g.status, g.proofLevel ?? null, g.evidenceIds, JSON.stringify(g.evidenceVersions), JSON.stringify(g.reasons), g.waiverApprovalId ?? null, g.evaluatedAt]);
  }
  async listGateResults(ctx: TxContext, q: { taskId?: string; workItemId?: string; taskless?: boolean }) {
    return (await this.x(ctx).query<Row>(`SELECT * FROM evidence.gate_results WHERE ($1::text IS NULL OR task_id = $1) AND ($2::text IS NULL OR work_item_id = $2) AND (NOT $3::boolean OR task_id IS NULL) ORDER BY evaluated_at, gate_result_id`,
      [q.taskId ?? null, q.workItemId ?? null, !!q.taskless])).rows.map(toGate);
  }
  async markGateStale(ctx: TxContext, id: string, reasons: string[]) {
    const r = await this.x(ctx).query<Row>(`UPDATE evidence.gate_results SET status = 'stale', reasons = reasons || $2::jsonb WHERE gate_result_id = $1 RETURNING *`, [id, JSON.stringify(reasons.map((y) => `STALE ${y}`))]);
    if (!r.rows[0]) throw new PlatformError('NOT_FOUND', `gate result ${id} not found`);
    return toGate(r.rows[0]);
  }
  async upsertCoverage(ctx: TxContext, e: CoverageEntry) {
    await this.x(ctx).query(`INSERT INTO evidence.coverage_ledger (tenant_id, ac_id, spec_id, spec_version, method, outcome, evidence_id, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, spec_id, spec_version, ac_id, method) DO UPDATE SET outcome = EXCLUDED.outcome, evidence_id = EXCLUDED.evidence_id, updated_at = EXCLUDED.updated_at`,
      [e.tenantId, e.acId, e.specId, e.specVersion, e.method, e.outcome, e.evidenceId ?? null, e.updatedAt]);
  }
  async listCoverage(ctx: TxContext, specId: string, specVersion: number): Promise<CoverageEntry[]> {
    return (await this.x(ctx).query<Row>('SELECT * FROM evidence.coverage_ledger WHERE spec_id = $1 AND spec_version = $2 ORDER BY ac_id, method', [specId, specVersion])).rows.map((r) => ({
      tenantId: String(r.tenant_id), specId: String(r.spec_id), specVersion: Number(r.spec_version), acId: String(r.ac_id), method: String(r.method), outcome: r.outcome as CoverageEntry['outcome'],
      ...(r.evidence_id ? { evidenceId: String(r.evidence_id) } : {}), updatedAt: iso(r.updated_at),
    }));
  }
  async listApprovals(ctx: TxContext, q: { taskId?: string; workItemId?: string }): Promise<Approval[]> {
    return (await this.x(ctx).query<Row>('SELECT * FROM evidence.approvals WHERE ($1::text IS NOT NULL AND task_id = $1) OR ($2::text IS NOT NULL AND work_item_id = $2) ORDER BY requested_at', [q.taskId ?? null, q.workItemId ?? null])).rows.map(toApproval);
  }
}
