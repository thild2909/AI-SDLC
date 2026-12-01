/**
 * Findings lifecycle (ARTEX pattern, docs/architecture/01 §8 AX2/AX3, 11 §10 "trạng thái trực giao"). Migration 0027.
 * A finding carries ORTHOGONAL statuses instead of one status:
 *   disposition         — what a human/agent decided: open | accepted_risk | false_positive | wont_fix | fixed
 *   verificationStatus  — what re-runs proved:        unverified | reproduced | fix_verified | regressed
 *   proofLevel          — P0..P4, computed by code from the evidence (the proof ladder in core.ts); never caller-set
 *   publication         — internal | reported
 * Rules (enforced here, tested in test/findings.test.ts):
 *   - dedupe by fingerprint per work item: re-reporting merges evidence, never duplicates;
 *   - every retest carries ≥1 evidence id (still_present → evidence for, not_reproduced → counterevidence);
 *   - `fixed` only with a not_reproduced retest (≥1 evidence) AFTER the latest still_present retest ⇒ fix_verified;
 *     a later still_present retest ⇒ verificationStatus=regressed and disposition back to open;
 *   - accepted_risk / false_positive / wont_fix need a human actor and a reason;
 *   - gate G4 blocks on persisted critical/high findings that are open or regressed (`isBlockingFinding`).
 */
import { ulid } from 'ulid';
import type { ProofLevel } from '../common/contracts.js';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { InMemoryTx, actorRef, type Actor, type TxContext } from '../common/tx.js';
import { hashObject, iso, optIso, optStr, systemClock, type Clock } from '../common/util.js';
import { evidenceProofLevel, isObservation, maxProof, type StoredEvidence } from './core.js';
import type { SecurityFinding } from './gates.js';

export const FINDING_SOURCES = ['security_scan', 'review', 'verifier', 'test', 'human'] as const;
export const FINDING_SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;
export const FINDING_DISPOSITIONS = ['open', 'accepted_risk', 'false_positive', 'wont_fix', 'fixed'] as const;
export const FINDING_VERIFICATION = ['unverified', 'reproduced', 'fix_verified', 'regressed'] as const;
export const RETEST_RESULTS = ['still_present', 'not_reproduced', 'inconclusive'] as const;
export type FindingSource = (typeof FINDING_SOURCES)[number];
export type FindingSeverityLevel = (typeof FINDING_SEVERITIES)[number];
export type FindingDispositionState = (typeof FINDING_DISPOSITIONS)[number];
export type FindingVerificationStatus = (typeof FINDING_VERIFICATION)[number];
export type RetestResult = (typeof RETEST_RESULTS)[number];
export type FindingPublication = 'internal' | 'reported';
/** Dispositions that close a finding by judgement (not by proof): human + reason required. */
export const HUMAN_DISPOSITIONS: ReadonlySet<FindingDispositionState> = new Set(['accepted_risk', 'false_positive', 'wont_fix']);

export interface FindingRecord {
  findingId: string; tenantId: string; workItemId: string; taskId?: string;
  source: FindingSource; category: string; severity: FindingSeverityLevel; title: string; fingerprint: string;
  disposition: FindingDispositionState; dispositionReason?: string; dispositionBy?: string; dispositionAt?: string;
  verificationStatus: FindingVerificationStatus; proofLevel: ProofLevel; publication: FindingPublication;
  acceptanceRefs: string[]; evidenceIds: string[]; counterevidenceIds: string[];
  reportedBy: string; createdAt: string; updatedAt: string;
}
export interface RetestRecord {
  retestId: string; tenantId: string; findingId: string; result: RetestResult; evidenceIds: string[];
  commitSha?: string; runAt: string; actor: string; seq: number;
}

export interface FindingsStore {
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T>;
  get(ctx: TxContext, findingId: string, forUpdate?: boolean): Promise<FindingRecord | null>;
  getByFingerprint(ctx: TxContext, workItemId: string, fingerprint: string): Promise<FindingRecord | null>;
  insert(ctx: TxContext, f: FindingRecord): Promise<void>;
  update(ctx: TxContext, f: FindingRecord): Promise<void>;
  list(ctx: TxContext, q: { workItemId: string; taskId?: string }): Promise<FindingRecord[]>;
  insertRetest(ctx: TxContext, r: Omit<RetestRecord, 'seq'>): Promise<RetestRecord>;
  /** Ordered oldest → newest (runAt, then insertion order). */
  listRetests(ctx: TxContext, findingId: string): Promise<RetestRecord[]>;
}

/** Resolves evidence ids to stored evidence (same transaction). Absent ⇒ ids cannot be checked and proof stays P0. */
export type EvidenceLookup = (ctx: TxContext, ids: string[]) => Promise<Pick<StoredEvidence, 'evidenceId' | 'method' | 'result' | 'confidence' | 'authority' | 'coverage'>[]>;

// ------------------------------------------------------------------ pure rules
const uniq = (xs: Iterable<string>) => [...new Set(xs)];
const SEV_ORDER: Record<FindingSeverityLevel, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
export const maxSeverity = (a: FindingSeverityLevel, b: FindingSeverityLevel) => (SEV_ORDER[a] >= SEV_ORDER[b] ? a : b);

/**
 * Proof level of a finding = the strongest observation among its evidence, on the SAME ladder as AC proof
 * (core.evidenceProofLevel). An observed failure proves a finding as strongly as a pass of that method would prove an AC,
 * so observations are ranked as passes; model reasoning / inferred confidence / empty coverage stay P0.
 */
export function findingProofLevel(evidence: Pick<StoredEvidence, 'method' | 'result' | 'confidence' | 'authority' | 'coverage'>[]): ProofLevel {
  let level: ProofLevel = 'P0';
  for (const e of evidence) if (isObservation(e)) level = maxProof(level, evidenceProofLevel({ ...e, result: 'passed' }));
  return level;
}

/** Is there a qualifying `not_reproduced` retest (≥1 evidence id) after the latest `still_present` retest? */
export function hasVerifiedFix(retests: Pick<RetestRecord, 'result' | 'evidenceIds'>[]): boolean {
  let ok = false;
  for (const r of retests) {
    if (r.result === 'still_present') ok = false;
    else if (r.result === 'not_reproduced' && r.evidenceIds.length >= 1) ok = true;
  }
  return ok;
}

/** G4 blocks on critical/high findings that are open, or whose fix regressed. */
export const isBlockingFinding = (f: Pick<FindingRecord, 'severity' | 'disposition' | 'verificationStatus'>) =>
  (f.severity === 'critical' || f.severity === 'high') && (f.disposition === 'open' || f.verificationStatus === 'regressed');

/** Persisted finding → the gate evaluator's SecurityFinding (only blocking findings are passed to G4). */
export const toGateFinding = (f: FindingRecord): SecurityFinding => ({
  findingId: f.findingId, severity: f.severity, disposition: 'open', title: f.verificationStatus === 'regressed' ? `${f.title} (regressed)` : f.title,
  ...(f.evidenceIds[0] ? { evidenceId: f.evidenceIds[0] } : {}),
});

export const defaultFingerprint = (p: { source: FindingSource; category: string; title: string }) => `fp_${hashObject({ source: p.source, category: p.category, title: p.title.trim().toLowerCase() })}`;

// ------------------------------------------------------------------ service
export interface ReportFindingInput {
  workItemId: string; taskId?: string; source: FindingSource; category: string; severity: FindingSeverityLevel; title: string;
  fingerprint?: string; evidenceIds: string[]; acceptanceRefs?: string[]; publication?: FindingPublication;
}
export interface RecordRetestInput { result: RetestResult; evidenceIds: string[]; commitSha?: string; runAt?: string }
export interface SetDispositionInput { disposition: FindingDispositionState; reason?: string }

export class FindingsService {
  constructor(private readonly store: FindingsStore, private readonly evidence?: EvidenceLookup, private readonly clock: Clock = systemClock) {}
  private now() { return this.clock.now().toISOString(); }

  private async checkEvidence(ctx: TxContext, ids: string[]) {
    if (!this.evidence || !ids.length) return;
    const found = new Set((await this.evidence(ctx, ids)).map((e) => e.evidenceId));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length) throw new PlatformError('BAD_INPUT', `unknown evidence id(s): ${missing.join(', ')}`, 'FINDING_EVIDENCE_UNKNOWN');
  }
  /** Proof is recomputed from ALL supporting evidence (evidence for + retest evidence); callers cannot set it. */
  private async proof(ctx: TxContext, f: FindingRecord): Promise<ProofLevel> {
    if (!this.evidence) return 'P0';
    const ids = uniq([...f.evidenceIds, ...f.counterevidenceIds]);
    return ids.length ? findingProofLevel(await this.evidence(ctx, ids)) : 'P0';
  }

  /** Report (or re-report) a finding. Same fingerprint on the same work item ⇒ merged into the existing one. */
  report(tenantId: string, input: ReportFindingInput, actor: Actor, outer?: TxContext): Promise<{ finding: FindingRecord; merged: boolean }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      if (!input.evidenceIds.length) throw new PlatformError('BAD_INPUT', 'a finding needs at least one evidence id', 'FINDING_NO_EVIDENCE');
      if (!input.title.trim()) throw new PlatformError('BAD_INPUT', 'finding title required');
      await this.checkEvidence(ctx, input.evidenceIds);
      const fingerprint = input.fingerprint?.trim() || defaultFingerprint(input);
      const now = this.now();
      const existing = await this.store.getByFingerprint(ctx, input.workItemId, fingerprint);
      if (existing) {
        const f: FindingRecord = {
          ...existing, severity: maxSeverity(existing.severity, input.severity),
          evidenceIds: uniq([...existing.evidenceIds, ...input.evidenceIds]), acceptanceRefs: uniq([...existing.acceptanceRefs, ...(input.acceptanceRefs ?? [])]),
          publication: existing.publication === 'reported' || input.publication === 'reported' ? 'reported' : 'internal', updatedAt: now,
        };
        f.proofLevel = await this.proof(ctx, f);
        await this.store.update(ctx, f);
        return { finding: f, merged: true };
      }
      const f: FindingRecord = {
        findingId: `fnd_${ulid().toLowerCase()}`, tenantId, workItemId: input.workItemId, ...(input.taskId ? { taskId: input.taskId } : {}),
        source: input.source, category: input.category, severity: input.severity, title: input.title.trim(), fingerprint,
        disposition: 'open', verificationStatus: 'unverified', proofLevel: 'P0', publication: input.publication ?? 'internal',
        acceptanceRefs: uniq(input.acceptanceRefs ?? []), evidenceIds: uniq(input.evidenceIds), counterevidenceIds: [],
        reportedBy: actorRef(actor), createdAt: now, updatedAt: now,
      };
      f.proofLevel = await this.proof(ctx, f);
      await this.store.insert(ctx, f);
      return { finding: f, merged: false };
    }, outer);
  }

  /** Record a retest (append-only). still_present after a fix ⇒ regressed + disposition open. */
  recordRetest(tenantId: string, findingId: string, input: RecordRetestInput, actor: Actor, outer?: TxContext): Promise<{ finding: FindingRecord; retest: RetestRecord }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const ids = uniq(input.evidenceIds);
      if (!ids.length) throw new PlatformError('BAD_INPUT', 'a retest needs at least one evidence id', 'RETEST_NO_EVIDENCE');
      const cur = await this.store.get(ctx, findingId, true);
      if (!cur) throw new PlatformError('NOT_FOUND', `finding ${findingId} not found`);
      await this.checkEvidence(ctx, ids);
      const now = this.now();
      const retest = await this.store.insertRetest(ctx, {
        retestId: `frt_${ulid().toLowerCase()}`, tenantId, findingId, result: input.result, evidenceIds: ids,
        ...(input.commitSha ? { commitSha: input.commitSha } : {}), runAt: input.runAt ? iso(input.runAt) : now, actor: actorRef(actor),
      });
      const f: FindingRecord = { ...cur, updatedAt: now };
      if (input.result === 'still_present') {
        f.evidenceIds = uniq([...f.evidenceIds, ...ids]);
        // the latest still_present retest governs; a retest dated before an existing fix verification does not undo it
        const verifiedFix = hasVerifiedFix(await this.store.listRetests(ctx, findingId));
        if ((cur.disposition === 'fixed' || cur.verificationStatus === 'fix_verified') && !verifiedFix) {
          f.verificationStatus = 'regressed'; f.disposition = 'open';
          delete f.dispositionReason; f.dispositionBy = retest.actor; f.dispositionAt = now;
        } else if (cur.verificationStatus === 'unverified') f.verificationStatus = 'reproduced';
      } else if (input.result === 'not_reproduced') {
        f.counterevidenceIds = uniq([...f.counterevidenceIds, ...ids]);
      }
      f.proofLevel = await this.proof(ctx, f);
      await this.store.update(ctx, f);
      return { finding: f, retest };
    }, outer);
  }

  /** Change the disposition. `fixed` needs a verified retest; judgement dispositions need a human + reason. */
  setDisposition(tenantId: string, findingId: string, input: SetDispositionInput, actor: Actor, outer?: TxContext): Promise<FindingRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const cur = await this.store.get(ctx, findingId, true);
      if (!cur) throw new PlatformError('NOT_FOUND', `finding ${findingId} not found`);
      const reason = input.reason?.trim();
      const now = this.now();
      const f: FindingRecord = { ...cur, disposition: input.disposition, dispositionBy: actorRef(actor), dispositionAt: now, updatedAt: now };
      if (reason) f.dispositionReason = reason; else delete f.dispositionReason;
      if (HUMAN_DISPOSITIONS.has(input.disposition)) {
        if (actor.kind !== 'human') throw new PlatformError('PERMISSION_DENIED', `disposition ${input.disposition} requires a human actor`, 'FINDING_HUMAN_REQUIRED');
        if (!reason) throw new PlatformError('BAD_INPUT', `disposition ${input.disposition} requires a reason`, 'FINDING_REASON_REQUIRED');
      } else if (input.disposition === 'fixed') {
        if (!hasVerifiedFix(await this.store.listRetests(ctx, findingId))) {
          throw new PlatformError('CONFLICT', 'fixed requires a not_reproduced retest with evidence after the latest still_present retest', 'FINDING_FIX_UNVERIFIED');
        }
        f.verificationStatus = 'fix_verified';
      } else if (cur.verificationStatus === 'fix_verified') {
        // reopening a verified fix: the fix proof no longer stands for this disposition
        f.verificationStatus = 'reproduced';
      }
      await this.store.update(ctx, f);
      return f;
    }, outer);
  }

  get(tenantId: string, findingId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.get(ctx, findingId)); }
  list(tenantId: string, workItemId: string, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.store.list(ctx, { workItemId }), outer); }
  retests(tenantId: string, findingId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.listRetests(ctx, findingId)); }

  /** Persisted findings that block G4 for a scope (task scope: work-item-wide findings + the task's own). */
  async blocking(tenantId: string, scope: { workItemId: string; taskId?: string }, outer?: TxContext): Promise<FindingRecord[]> {
    return this.store.runInTx(tenantId, async (ctx) => (await this.store.list(ctx, scope)).filter(isBlockingFinding), outer);
  }
}

// ------------------------------------------------------------------ stores
export class InMemoryFindingsStore implements FindingsStore {
  private readonly tx = new InMemoryTx({ findings: new Map<string, Map<string, FindingRecord>>(), retests: new Map<string, RetestRecord[]>(), seq: 0 });
  private t(ctx: TxContext) { let m = this.tx.data.findings.get(ctx.tenantId); if (!m) { m = new Map(); this.tx.data.findings.set(ctx.tenantId, m); } return m; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext) { return this.tx.run(tenantId, fn, outer); }
  async get(ctx: TxContext, id: string) { const f = this.t(ctx).get(id); return f ? structuredClone(f) : null; }
  async getByFingerprint(ctx: TxContext, workItemId: string, fp: string) {
    for (const f of this.t(ctx).values()) if (f.workItemId === workItemId && f.fingerprint === fp) return structuredClone(f);
    return null;
  }
  async insert(ctx: TxContext, f: FindingRecord) {
    if (await this.getByFingerprint(ctx, f.workItemId, f.fingerprint)) throw new PlatformError('BUSY', 'conflict: duplicate key', 'DUPLICATE');
    this.t(ctx).set(f.findingId, structuredClone(f));
  }
  async update(ctx: TxContext, f: FindingRecord) { if (!this.t(ctx).has(f.findingId)) throw new PlatformError('NOT_FOUND', `finding ${f.findingId} not found`); this.t(ctx).set(f.findingId, structuredClone(f)); }
  async list(ctx: TxContext, q: { workItemId: string; taskId?: string }) {
    return [...this.t(ctx).values()].filter((f) => f.workItemId === q.workItemId && (q.taskId === undefined || f.taskId === undefined || f.taskId === q.taskId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.findingId.localeCompare(b.findingId)).map((f) => structuredClone(f));
  }
  async insertRetest(ctx: TxContext, r: Omit<RetestRecord, 'seq'>) {
    if (r.tenantId !== ctx.tenantId || !this.t(ctx).has(r.findingId)) throw new PlatformError('NOT_FOUND', `finding ${r.findingId} not found`);
    if (!r.evidenceIds.length) throw new PlatformError('BAD_INPUT', 'constraint violated: retest evidence_ids', 'CONSTRAINT');
    const rec: RetestRecord = { ...structuredClone(r), seq: ++this.tx.data.seq };
    const k = `${ctx.tenantId}|${r.findingId}`;
    this.tx.data.retests.set(k, [...(this.tx.data.retests.get(k) ?? []), rec]);
    return structuredClone(rec);
  }
  async listRetests(ctx: TxContext, findingId: string) {
    return (this.tx.data.retests.get(`${ctx.tenantId}|${findingId}`) ?? []).slice().sort((a, b) => a.runAt.localeCompare(b.runAt) || a.seq - b.seq).map((r) => structuredClone(r));
  }
}

type Row = Record<string, unknown>;
const toFinding = (r: Row): FindingRecord => {
  const f: FindingRecord = {
    findingId: String(r.finding_id), tenantId: String(r.tenant_id), workItemId: String(r.work_item_id),
    source: r.source as FindingSource, category: String(r.category), severity: r.severity as FindingSeverityLevel, title: String(r.title), fingerprint: String(r.fingerprint),
    disposition: r.disposition as FindingDispositionState, verificationStatus: r.verification_status as FindingVerificationStatus,
    proofLevel: r.proof_level as ProofLevel, publication: r.publication as FindingPublication,
    acceptanceRefs: (r.acceptance_refs as string[]) ?? [], evidenceIds: (r.evidence_ids as string[]) ?? [], counterevidenceIds: (r.counterevidence_ids as string[]) ?? [],
    reportedBy: String(r.reported_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
  const task = optStr(r.task_id); if (task) f.taskId = task;
  const reason = optStr(r.disposition_reason); if (reason) f.dispositionReason = reason;
  const by = optStr(r.disposition_by); if (by) f.dispositionBy = by;
  const at = optIso(r.disposition_at); if (at) f.dispositionAt = at;
  return f;
};
const toRetest = (r: Row): RetestRecord => ({
  retestId: String(r.retest_id), tenantId: String(r.tenant_id), findingId: String(r.finding_id), result: r.result as RetestResult,
  evidenceIds: (r.evidence_ids as string[]) ?? [], ...(r.commit_sha ? { commitSha: String(r.commit_sha) } : {}), runAt: iso(r.run_at), actor: String(r.actor), seq: Number(r.seq),
});

/** PostgreSQL store (evidence.findings / evidence.finding_retests, 0027); RLS via Db.withTenant. */
export class PgFindingsStore implements FindingsStore {
  constructor(private readonly db: Db) {}
  private x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgFindingsStore requires a transaction context'); return ctx.tx; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) return fn(outer);
    return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx }));
  }
  async get(ctx: TxContext, id: string, forUpdate = false) {
    const r = await this.x(ctx).query<Row>(`SELECT * FROM evidence.findings WHERE finding_id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [id]);
    return r.rows[0] ? toFinding(r.rows[0]) : null;
  }
  async getByFingerprint(ctx: TxContext, workItemId: string, fp: string) {
    const r = await this.x(ctx).query<Row>('SELECT * FROM evidence.findings WHERE work_item_id = $1 AND fingerprint = $2 FOR UPDATE', [workItemId, fp]);
    return r.rows[0] ? toFinding(r.rows[0]) : null;
  }
  async insert(ctx: TxContext, f: FindingRecord) {
    await this.x(ctx).query(
      `INSERT INTO evidence.findings (finding_id, tenant_id, work_item_id, task_id, source, category, severity, title, fingerprint, disposition, disposition_reason,
         disposition_by, disposition_at, verification_status, proof_level, publication, acceptance_refs, evidence_ids, counterevidence_ids, reported_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [f.findingId, f.tenantId, f.workItemId, f.taskId ?? null, f.source, f.category, f.severity, f.title, f.fingerprint, f.disposition, f.dispositionReason ?? null,
        f.dispositionBy ?? null, f.dispositionAt ?? null, f.verificationStatus, f.proofLevel, f.publication, f.acceptanceRefs, f.evidenceIds, f.counterevidenceIds, f.reportedBy, f.createdAt, f.updatedAt]);
  }
  async update(ctx: TxContext, f: FindingRecord) {
    await this.x(ctx).query(
      `UPDATE evidence.findings SET severity = $2, disposition = $3, disposition_reason = $4, disposition_by = $5, disposition_at = $6, verification_status = $7,
         proof_level = $8, publication = $9, acceptance_refs = $10, evidence_ids = $11, counterevidence_ids = $12, updated_at = $13 WHERE finding_id = $1`,
      [f.findingId, f.severity, f.disposition, f.dispositionReason ?? null, f.dispositionBy ?? null, f.dispositionAt ?? null, f.verificationStatus,
        f.proofLevel, f.publication, f.acceptanceRefs, f.evidenceIds, f.counterevidenceIds, f.updatedAt]);
  }
  async list(ctx: TxContext, q: { workItemId: string; taskId?: string }) {
    const r = q.taskId === undefined
      ? await this.x(ctx).query<Row>('SELECT * FROM evidence.findings WHERE work_item_id = $1 ORDER BY created_at, finding_id', [q.workItemId])
      : await this.x(ctx).query<Row>('SELECT * FROM evidence.findings WHERE work_item_id = $1 AND (task_id IS NULL OR task_id = $2) ORDER BY created_at, finding_id', [q.workItemId, q.taskId]);
    return r.rows.map(toFinding);
  }
  async insertRetest(ctx: TxContext, r: Omit<RetestRecord, 'seq'>) {
    const res = await this.x(ctx).query<Row>(
      `INSERT INTO evidence.finding_retests (retest_id, tenant_id, finding_id, result, evidence_ids, commit_sha, run_at, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [r.retestId, r.tenantId, r.findingId, r.result, r.evidenceIds, r.commitSha ?? null, r.runAt, r.actor]);
    return toRetest(res.rows[0]!);
  }
  async listRetests(ctx: TxContext, findingId: string) {
    return (await this.x(ctx).query<Row>('SELECT * FROM evidence.finding_retests WHERE finding_id = $1 ORDER BY run_at, seq', [findingId])).rows.map(toRetest);
  }
}
