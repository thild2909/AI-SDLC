/**
 * EvidenceService (S13): record (content-addressed, append-only), CAS artifacts + presigned upload, bindings,
 * unknowns, gates (incl. waivers only through approvals), staleness, coverage ledger, traceability, bundle.
 */
import { TIER_PROFILES, Unknown, type AcceptanceCriterion, type Approval, type Gate, type GateResult, type RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import { tracer, withSpan } from '../common/telemetry.js';
import { evaluateGateSummary, gateSummaryHash, type GateSummary } from '../work/gate-summary.js';
import { objectLockRequired, type BlobStore } from './blob.js';
import {
  BINDING_ROLES, TargetKind, canTransitionUnknown, computeEvidenceId, computeLineageKey, coverageMatrix, deriveCoverage, normalizeEvidenceInput, qualifyAc,
  traceabilityMatrix, verifyEvidence, type BindingRecord, type BindingRole, type CoverageMatrix, type StoredEvidence, type TraceabilityRow,
} from './core.js';
import { buildEvidenceBundle, evaluateGate, approvalValid, stalenessReasons, taskGates, waiverAction, workItemGates, type EvidenceBundle, type GateRequirements, type SecurityFinding } from './gates.js';
import type { PgEvidenceRepository } from './pg-repo.js';
import { toGateFinding, type FindingsService } from './findings.js';
import { buildQaReport, type QaReport, type QaTask } from './qa-report.js';
import { RESULT_PR_METHODS, resultPrEvidence, type ResultPrEvidence } from './pr-evidence.js';
import type { EvidenceInputLike } from '../common/contracts.js';

/** What the evidence module needs to know about a task / work item (provided by the work module). */
export interface EvidenceSubjectContext {
  taskId?: string; workItemId: string; projectId: string; tier: RiskTier;
  /** Agent role of the task (read-only roles skip G2/G3/G4/GD, gates.ts READ_ONLY_ROLES). */
  role?: string;
  /** Plan node id of the task (`T-threat` ⇒ design-stage threat model, gates.ts isThreatModelTask). */
  nodeId?: string;
  specId?: string; specVersion?: number; acceptanceCriteria: AcceptanceCriterion[];
  ambiguityScore?: number; blockingOpenQuestions: number;
  /** Spec held by the AI service (Go orchestrator flow); ACs come from the task's acceptance refs. */
  externalSpec?: boolean;
}
export interface EvidenceContextResolver {
  forTask(tenantId: string, taskId: string, ctx?: TxContext): Promise<EvidenceSubjectContext>;
  forWorkItem(tenantId: string, workItemId: string, ctx?: TxContext): Promise<EvidenceSubjectContext>;
  /** Optional: tasks of the work item's plan (pre-production G6 for tiers that do not require production proof). */
  tasksOfWorkItem?(tenantId: string, workItemId: string, ctx?: TxContext): Promise<{ taskId: string; nodeId?: string; status: string; role?: string; title?: string; acceptanceRefs?: string[] }[]>;
}

/** Check ids used by the harness (`lint`, `unit`, `unit:AC-1`, `unit_tests`, …) → evidence method (proof level table). */
export function checkMethod(checkId: string): string {
  const prefix = checkId.includes(':') ? checkId.slice(0, checkId.indexOf(':')) : checkId;
  const m: Record<string, string> = {
    lint: 'lint', typecheck: 'typecheck', static: 'static_analysis', static_analysis: 'static_analysis',
    unit: 'unit_test', unit_test: 'unit_test', unit_tests: 'unit_test', integration: 'integration_test', integration_test: 'integration_test',
    integration_tests: 'integration_test', api: 'api_test', api_test: 'api_test', e2e: 'e2e', visual: 'visual', a11y: 'a11y',
    security: 'security_scan', security_scan: 'security_scan', secret_scan: 'secret_scan', secrets_scan: 'secret_scan', sast: 'sast', sca: 'sca',
    evidence_review: 'review', docs: 'docs_check', docs_check: 'docs_check',
  };
  return m[prefix] ?? prefix;
}

export interface GatesEvaluation { gates: GateResult[]; summary: GateSummary; allPassed: boolean; summaryHash: string }

/** Requester-mode hook of GQ (project-runs): autonomy mode of a work item + decision log of PR policy approvals. */
export interface EvidenceAutonomyHook {
  modeOf(tenantId: string, workItemId: string): Promise<'supervised' | 'requester'>;
  prPolicyApproved?(tenantId: string, workItemId: string, pr: QaReport['pullRequest']): Promise<void>;
}

export class EvidenceService {
  /** Set by the project-runs module (requester mode); absent ⇒ GQ always requires human PR approvals. */
  autonomy?: EvidenceAutonomyHook;
  constructor(
    private readonly repo: PgEvidenceRepository, private readonly contexts: EvidenceContextResolver,
    private readonly blobs?: BlobStore, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock, private readonly presignTtlSec = 900,
    /** Persisted findings (0027): G4 also blocks on critical/high findings that are open or regressed. */
    private readonly findings?: Pick<FindingsService, 'blocking'> & Partial<Pick<FindingsService, 'list'>>,
  ) {}
  private now() { return this.clock.now().toISOString(); }

  // ------------------------------------------------------------ evidence
  /** Idempotent: identical content ⇒ same id ⇒ the existing record. Tenant comes from the caller, never from the payload. */
  record(tenantId: string, input: EvidenceInputLike, outer?: TxContext): Promise<StoredEvidence> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const n = normalizeEvidenceInput({ ...input, tenantId });
      const seen = new Set<string>();
      for (const a of n.artifacts) { const k = `${a.sha256}|${a.role}`; if (seen.has(k)) throw new PlatformError('BAD_INPUT', `duplicate artifact reference ${k}`); seen.add(k); }
      const evidenceId = computeEvidenceId(n);
      const { evidence, inserted } = await this.repo.appendEvidence(ctx, { ...n, evidenceId, lineageKey: computeLineageKey(n), createdAt: this.now() });
      if (inserted) {
        await this.events.emit({
          eventType: evidence.evidenceVersion > 1 ? 'evidence.version_bumped' : 'evidence.created', tenantId, projectId: evidence.projectId,
          ...(evidence.subject.kind === 'task' ? { taskId: evidence.subject.id } : {}), actor: evidence.producer.principal,
          payload: { evidenceId, evidenceVersion: evidence.evidenceVersion, method: evidence.method, result: evidence.result, subject: evidence.subject, lineageKey: evidence.lineageKey },
          idempotencyKey: `evidence.recorded:${evidenceId}`,
        }, ctx);
      }
      return evidence;
    }, outer);
  }

  get(tenantId: string, evidenceId: string) { return this.repo.runInTx(tenantId, (ctx) => this.repo.getEvidence(ctx, evidenceId)); }

  /** Tamper check: content hash + every artifact's bytes (when a blob store is configured). */
  async verify(tenantId: string, evidenceId: string): Promise<{ ok: boolean; reasons: string[] }> {
    const ev = await this.get(tenantId, evidenceId);
    if (!ev) return { ok: false, reasons: [`evidence ${evidenceId} not found`] };
    const reasons = [...verifyEvidence(ev).reasons];
    if (this.blobs) for (const a of ev.artifacts) { try { await this.blobs.get(tenantId, a.sha256); } catch (e) { reasons.push(`artifact ${a.sha256}: ${(e as Error).message}`); } }
    return { ok: reasons.length === 0, reasons };
  }

  async storeArtifact(tenantId: string, bytes: Uint8Array, opts: { contentType?: string; tier?: RiskTier; objectLock?: boolean } = {}) {
    if (!this.blobs) throw new PlatformError('INTERNAL', 'no blob store configured');
    const lock = !!opts.objectLock || (opts.tier ? objectLockRequired(opts.tier) : false);
    const ref = await this.blobs.put(tenantId, bytes, { ...(opts.contentType ? { contentType: opts.contentType } : {}), objectLock: lock });
    await this.repo.runInTx(tenantId, (ctx) => this.repo.putArtifact(ctx, { tenantId, sha256: ref.sha256, s3Key: ref.key, sizeBytes: ref.sizeBytes, objectLock: ref.objectLock, createdAt: this.now(), ...(opts.contentType ? { contentType: opts.contentType } : {}) }));
    return ref;
  }

  /** Presigned PUT bound to the sha256; the artifact row is registered now (CAS address), the bytes are verified on read. */
  async presignUpload(tenantId: string, sha256: string, contentType: string, size: number) {
    if (!this.blobs?.presignPut) throw new PlatformError('INTERNAL', 'blob driver does not support presigned uploads (use MSN_BLOB_DRIVER=s3)');
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new PlatformError('BAD_INPUT', 'sha256 must be 64 lower-case hex chars');
    if (!(size >= 0)) throw new PlatformError('BAD_INPUT', 'size must be ≥ 0');
    const p = await this.blobs.presignPut(tenantId, sha256, contentType, this.presignTtlSec);
    await this.repo.runInTx(tenantId, (ctx) => this.repo.putArtifact(ctx, { tenantId, sha256, s3Key: p.key, sizeBytes: size, objectLock: false, createdAt: this.now(), ...(contentType ? { contentType } : {}) }));
    return { uploadUrl: p.uploadUrl, headers: p.headers, artifactRef: `cas://${p.key}` };
  }

  // ------------------------------------------------------------ bindings
  bind(tenantId: string, evidenceId: string, target: { kind: string; id: string }, role: BindingRole, outer?: TxContext): Promise<BindingRecord> {
    if (!BINDING_ROLES.includes(role)) throw new PlatformError('BAD_INPUT', `invalid binding role ${role}`);
    if (!target.kind || !target.id) throw new PlatformError('BAD_INPUT', 'binding target kind and id are required');
    return this.repo.runInTx(tenantId, async (ctx) => {
      const { binding, inserted } = await this.repo.insertBinding(ctx, { tenantId, evidenceId, targetKind: target.kind, targetId: target.id, role, boundAt: this.now() });
      if (inserted) await this.events.emit({ eventType: 'evidence.bound', tenantId, ...(target.kind === TargetKind.TASK ? { taskId: target.id } : {}), actor: 'system:evidence', payload: { evidenceId, targetKind: target.kind, targetId: target.id, role } }, ctx);
      return binding;
    }, outer);
  }
  withdraw(tenantId: string, evidenceId: string, target: { kind: string; id: string }, reason: string) {
    if (!reason.trim()) throw new PlatformError('BAD_INPUT', 'withdrawal requires a reason');
    return this.repo.runInTx(tenantId, async (ctx) => {
      const b = await this.repo.withdrawBinding(ctx, evidenceId, target.kind, target.id, this.now(), reason);
      await this.events.emit({ eventType: 'evidence.withdrawn', tenantId, actor: 'system:evidence', payload: { evidenceId, targetKind: target.kind, targetId: target.id, reason } }, ctx);
      return b;
    });
  }
  bindings(tenantId: string, q: Parameters<PgEvidenceRepository['listBindings']>[1]) { return this.repo.runInTx(tenantId, (ctx) => this.repo.listBindings(ctx, q)); }

  // ------------------------------------------------------------ unknowns
  openUnknown(tenantId: string, p: { question: string; severity: Unknown['severity']; taskId?: string; workItemId?: string; probes?: string[] }) {
    if (!p.question.trim()) throw new PlatformError('BAD_INPUT', 'unknown question must not be empty');
    return this.repo.runInTx(tenantId, async (ctx) => {
      const u = Unknown.parse({ unknownId: newId('unk'), tenantId, taskId: p.taskId, workItemId: p.workItemId, question: p.question, severity: p.severity, status: 'open', probes: p.probes ?? [], revision: 1 });
      await this.repo.insertUnknown(ctx, u);
      await this.events.emit({ eventType: 'unknown.opened', tenantId, ...(u.taskId ? { taskId: u.taskId } : {}), ...(u.workItemId ? { workItemId: u.workItemId } : {}), actor: 'system:evidence', payload: { unknownId: u.unknownId, severity: u.severity } }, ctx);
      return u;
    });
  }
  /** Resolution requires ≥1 existing evidence id; contradiction requires counter-evidence (optimistic revision). */
  changeUnknown(tenantId: string, unknownId: string, change: { to: Unknown['status']; expectedRevision: number; resolution?: { text: string; evidenceIds: string[] }; counterEvidenceIds?: string[] }) {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const u = await this.repo.getUnknown(ctx, unknownId);
      if (!u) throw new PlatformError('NOT_FOUND', `unknown ${unknownId} not found`);
      if (u.revision !== change.expectedRevision) throw new PlatformError('BUSY', `unknown ${unknownId} revision ${u.revision} ≠ expected ${change.expectedRevision}`, 'CONFLICT');
      if (!canTransitionUnknown(u.status, change.to)) throw new PlatformError('BAD_INPUT', `unknown ${unknownId}: ${u.status} → ${change.to} not allowed`, 'INVALID_TRANSITION');
      const assertEvidence = async (ids: string[]) => {
        const found = new Set((await this.repo.getEvidenceMany(ctx, ids)).map((e) => e.evidenceId));
        const missing = ids.filter((i) => !found.has(i));
        if (missing.length) throw new PlatformError('BAD_INPUT', `evidence not found: ${missing.join(', ')}`);
      };
      let next: Unknown;
      if (change.to === 'resolved') {
        const r = change.resolution;
        if (!r?.text.trim() || !r.evidenceIds.length) throw new PlatformError('BAD_INPUT', 'resolution requires text and at least one evidence id', 'RESOLUTION_REQUIRES_EVIDENCE');
        await assertEvidence(r.evidenceIds);
        next = { ...u, status: 'resolved', resolution: { text: r.text, evidenceIds: [...new Set(r.evidenceIds)] }, evidenceFor: [...new Set([...u.evidenceFor, ...r.evidenceIds])] };
      } else if (change.to === 'contradicted') {
        const ids = change.counterEvidenceIds ?? [];
        if (!ids.length) throw new PlatformError('BAD_INPUT', 'contradiction requires counter-evidence');
        await assertEvidence(ids);
        const { resolution: _r, ...rest } = u;
        next = { ...rest, status: 'contradicted', evidenceAgainst: [...new Set([...u.evidenceAgainst, ...ids])] };
      } else {
        const { resolution: _r, ...rest } = u;
        next = { ...rest, status: change.to };
      }
      const saved = await this.repo.updateUnknown(ctx, next, change.expectedRevision);
      if (saved.status === 'resolved') await this.events.emit({ eventType: 'unknown.resolved', tenantId, ...(u.taskId ? { taskId: u.taskId } : {}), actor: 'system:evidence', payload: { unknownId, severity: u.severity } }, ctx);
      return saved;
    });
  }
  unknowns(tenantId: string, q: { taskId?: string; workItemId?: string }) { return this.repo.runInTx(tenantId, (ctx) => this.repo.listUnknowns(ctx, q)); }

  // ------------------------------------------------------------ gates
  /**
   * Spec held by the AI service and a task planned without `acceptance_refs`: the harness contract then covers ALL
   * acceptance criteria of the spec (and runs `unit:<AC>` for each), so the task's G3 must as well — otherwise it had
   * zero ACs ("no acceptance criteria", blocked forever) and no per-AC check could be bound. The ACs come from the work
   * item's latest `spec_replay` evidence (params.acceptance: AC ids or {ac_id|acId|id} objects).
   */
  private async withExternalAcFallback(ctx: TxContext, s: EvidenceSubjectContext): Promise<EvidenceSubjectContext> {
    if (!s.taskId || !s.externalSpec || s.acceptanceCriteria.length) return s;
    const b = await this.repo.listBindings(ctx, { targetKind: TargetKind.WORK_ITEM, targetId: s.workItemId });
    const ev = (await this.repo.getEvidenceMany(ctx, [...new Set(b.map((x) => x.evidenceId))])).filter((e) => e.method === 'spec_replay');
    if (!ev.length) return s;
    const latest = await this.repo.latestVersions(ctx, ev.map((e) => e.lineageKey));
    const replay = ev.filter((e) => e.evidenceVersion >= (latest[e.lineageKey] ?? 0)).sort((a, z) => a.createdAt.localeCompare(z.createdAt)).pop();
    const raw = Array.isArray(replay?.params.acceptance) ? (replay!.params.acceptance as unknown[]) : [];
    const ids = [...new Set(raw.map((a) => (typeof a === 'string' ? a : a && typeof a === 'object' ? String((a as Record<string, unknown>).ac_id ?? (a as Record<string, unknown>).acId ?? (a as Record<string, unknown>).id ?? '') : '')).filter(Boolean))];
    if (!ids.length) return s;
    s.acceptanceCriteria = ids.map((acId) => ({ acId, statement: acId, verificationMethods: ['unit_test'], minProofLevel: 'P0' }) as AcceptanceCriterion);
    return s;
  }

  private async loadSubject(ctx: TxContext, s: EvidenceSubjectContext) {
    await this.withExternalAcFallback(ctx, s);
    const acTargets = s.specId ? s.acceptanceCriteria.map((a) => qualifyAc(s.specId!, a.acId)) : [];
    const subjectB = s.taskId
      ? await this.repo.listBindings(ctx, { targetKind: TargetKind.TASK, targetId: s.taskId, includeWithdrawn: true })
      : await this.repo.listBindings(ctx, { targetKind: TargetKind.WORK_ITEM, targetId: s.workItemId, includeWithdrawn: true });
    const acB = acTargets.length ? await this.repo.listBindings(ctx, { targetKind: TargetKind.AC, targetIds: acTargets, includeWithdrawn: true }) : [];
    // spec facts held outside the platform: the work item's spec_replay evidence also feeds a task's G1
    const wiB = s.taskId && s.externalSpec ? await this.repo.listBindings(ctx, { targetKind: TargetKind.WORK_ITEM, targetId: s.workItemId, includeWithdrawn: true }) : [];
    const evIds = [...new Set([...subjectB, ...acB, ...wiB].map((b) => b.evidenceId))];
    const evidence = await this.repo.getEvidenceMany(ctx, evIds);
    const all = evIds.length ? await this.repo.listBindings(ctx, { evidenceIds: evIds, includeWithdrawn: true }) : [];
    const latestVersions = await this.repo.latestVersions(ctx, evidence.map((e) => e.lineageKey));
    const specMethod = new Set(evidence.filter((e) => e.method.startsWith('spec_') || e.method === 'ambiguity_check').map((e) => e.evidenceId));
    const scoped = all.filter((b) => (s.taskId ? b.targetKind === TargetKind.TASK && b.targetId === s.taskId : b.targetKind === TargetKind.WORK_ITEM && b.targetId === s.workItemId)
      || (b.targetKind === TargetKind.AC && acTargets.includes(b.targetId))
      || (!!s.taskId && !!s.externalSpec && b.targetKind === TargetKind.WORK_ITEM && b.targetId === s.workItemId && specMethod.has(b.evidenceId)));
    return { evidence, bindings: all, scoped, latestVersions, acTargets };
  }

  /**
   * Evaluates gates (default: all gates required by the tier) for a task — or for a work item when taskId is omitted —
   * stores the results, emits `verification.gate_evaluated` and returns the gate summary + its hash (the completion token).
   * Waivers apply only with an approved, unexpired approval whose action is `waive:<gate>`.
   */
  evaluateGates(tenantId: string, scope: { taskId?: string; workItemId?: string }, opts: { gates?: Gate[]; tier?: RiskTier; securityFindings?: SecurityFinding[]; requirements?: Partial<Record<Gate, Partial<GateRequirements>>>; waivers?: Partial<Record<Gate, string>> } = {}): Promise<GatesEvaluation> {
    // span `platform.gates.evaluate` (+ one child `platform.gate.evaluate` per gate: gate, status, passed)
    return withSpan('platform.gates.evaluate', { 'msn.tenant_id': tenantId, 'msn.task_id': scope.taskId, 'msn.work_item_id': scope.workItemId, 'msn.gates.requested': opts.gates, 'msn.risk_tier': opts.tier }, async (span) => {
      const r = await this.evaluateGatesUntraced(tenantId, scope, opts);
      span.setAttributes({ 'msn.gates': r.gates.map((g) => g.gate), 'msn.gates.all_passed': r.allPassed, 'msn.gates.unsatisfied': r.gates.filter((g) => g.status !== 'passed' && g.status !== 'waived').map((g) => g.gate) });
      return r;
    });
  }

  private evaluateGatesUntraced(tenantId: string, scope: { taskId?: string; workItemId?: string }, opts: { gates?: Gate[]; tier?: RiskTier; securityFindings?: SecurityFinding[]; requirements?: Partial<Record<Gate, Partial<GateRequirements>>>; waivers?: Partial<Record<Gate, string>> }): Promise<GatesEvaluation> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const subject = scope.taskId ? await this.contexts.forTask(tenantId, scope.taskId, ctx) : scope.workItemId ? await this.contexts.forWorkItem(tenantId, scope.workItemId, ctx) : undefined;
      if (!subject) throw new PlatformError('BAD_INPUT', 'task_id or work_item_id required');
      const tier = opts.tier ?? subject.tier;
      const gates = opts.gates?.length ? [...new Set(opts.gates)] : subject.taskId ? taskGates(tier, subject.role, subject.nodeId) : workItemGates(tier);
      const loaded = await this.loadSubject(ctx, subject);
      const unknowns = await this.repo.listUnknowns(ctx, subject.taskId ? { taskId: subject.taskId } : { workItemId: subject.workItemId });
      const approvals = await this.repo.listApprovals(ctx, { ...(subject.taskId ? { taskId: subject.taskId } : {}), workItemId: subject.workItemId });
      // G4 reads PERSISTED findings (evidence.findings) in addition to the ones the caller passes in
      const persistedFindings = this.findings && gates.includes('G4') ? (await this.findings.blocking(tenantId, { workItemId: subject.workItemId, ...(subject.taskId ? { taskId: subject.taskId } : {}) }, ctx)).map(toGateFinding) : [];
      const securityFindings = [...(opts.securityFindings ?? []), ...persistedFindings];
      const now = this.clock.now();
      // ambiguity measured by the AI service arrives as `ambiguity_check` evidence (params.score) when not set at intake
      const measured = loaded.evidence.filter((e) => e.method === 'ambiguity_check' && e.result === 'passed' && typeof e.params.score === 'number' && e.evidenceVersion >= (loaded.latestVersions[e.lineageKey] ?? 0)).pop();
      // spec kept by the AI service (Go orchestrator flow): `spec_replay` evidence bound to the work item carries the spec facts
      const replay = !subject.specId || subject.externalSpec ? loaded.evidence.filter((e) => e.method === 'spec_replay' && e.evidenceVersion >= (loaded.latestVersions[e.lineageKey] ?? 0)).pop() : undefined;
      const external = !subject.specId || !!subject.externalSpec;
      if (replay && !subject.taskId) {
        const accs = Array.isArray(replay.params.acceptance) ? replay.params.acceptance.map(String) : [];
        subject.acceptanceCriteria = accs.map((acId) => ({ acId, statement: acId, verificationMethods: ['manual_review'], minProofLevel: 'P0' }));
        subject.blockingOpenQuestions = Number(replay.params.blocking_open_questions ?? 0);
      }
      const ambiguityScore = subject.ambiguityScore ?? (measured ? Number(measured.params.score) : replay && typeof replay.params.ambiguity_score === 'number' ? replay.params.ambiguity_score : undefined);
      // Each spec draft records its own spec_replay evidence (params include the spec version, so every draft is its own
      // lineage and never goes stale): only the LATEST replay speaks for the spec — earlier failed drafts are superseded.
      // Counting all of them made G1 unpassable after the first failed replay.
      const replays = loaded.evidence.filter((e) => e.method === 'spec_replay').sort((x, z) => x.createdAt.localeCompare(z.createdAt));
      const latestReplay = replays[replays.length - 1];
      const gateEvidence = latestReplay ? loaded.evidence.filter((e) => e.method !== 'spec_replay' || e.evidenceId === latestReplay.evidenceId) : loaded.evidence;
      const results: GateResult[] = [];
      for (const gate of gates) {
        const gateStart = Date.now();
        const explicit = opts.waivers?.[gate];
        const auto = approvals.filter((a) => a.action === waiverAction(gate) && approvalValid(a, now)).pop()?.approvalId;
        const waiverId = explicit ?? auto;
        const ev = evaluateGate({
          gateResultId: newId('gr'), tenantId, ...(subject.taskId ? { taskId: subject.taskId } : {}), workItemId: subject.workItemId, gate, tier,
          acceptanceCriteria: subject.acceptanceCriteria, ...(subject.specId ? { acTarget: (a: string) => qualifyAc(subject.specId!, a) } : {}),
          evidence: gateEvidence, bindings: loaded.scoped, latestVersions: loaded.latestVersions, unknowns, approvals, now,
          ...(securityFindings.length ? { securityFindings } : {}), ...(waiverId ? { waiver: { approvalId: waiverId } } : {}),
          spec: { ...(ambiguityScore !== undefined ? { ambiguityScore } : {}), blockingOpenQuestions: subject.blockingOpenQuestions },
          ...(opts.requirements?.[gate] ? { requirements: opts.requirements[gate] } : external && gate === 'G1' ? { requirements: { requiredMethods: ['spec_replay'] } } : {}),
          ...(external && !subject.taskId ? { skipAcProof: true } : {}),
        });
        if (gate === 'G6' && !subject.taskId && external && !TIER_PROFILES[tier].requiredGates.includes('G6') && ev.result.status !== 'passed' && ev.result.status !== 'waived') {
          // Pre-production "Verified Done" (tiers whose profile does not require G6): no production telemetry exists for
          // T0–T2, so G6 holds when EVERY task of the plan is completed and its latest task gates all passed (ACs were
          // proven per task by G3). Production evidence, when bound, is still honoured above; T3+ always needs it.
          const pre = await this.preProductionG6(ctx, tenantId, subject.workItemId, tier);
          ev.result = { ...ev.result, status: pre.status, evidenceIds: pre.evidenceIds, evidenceVersions: {}, reasons: pre.reasons, ...(pre.status === 'passed' ? { proofLevel: TIER_PROFILES[tier].minProofLevel } : {}) };
        }
        if (gate === 'GQ' && !subject.taskId) {
          // QA sign-off of the integrated result: computed over the whole plan (qa-report.ts), not from bound evidence
          const report = await this.qaReportIn(ctx, tenantId, subject.workItemId, tier, approvals, now);
          const status: GateResult['status'] = report.verdict === 'passed' ? 'passed' : report.verdict === 'failed' ? 'failed' : 'blocked';
          ev.result = { ...ev.result, status: ev.result.status === 'waived' ? 'waived' : status, evidenceIds: report.evidenceIds, evidenceVersions: {},
            reasons: [...report.failures.map((r) => `FAIL ${r}`), ...report.blockers.map((r) => `BLOCK ${r}`),
              `qa report: ${report.totals.completed}/${report.totals.tasks} task(s) completed, ${report.totals.proven}/${report.totals.acceptance} AC(s) proven, verifier ${report.verifier.status}, ${report.totals.openBugs} open bug(s)`] };
        }
        await this.repo.insertGateResult(ctx, ev.result);
        await this.events.emit({ eventType: 'verification.gate_evaluated', tenantId, ...(subject.taskId ? { taskId: subject.taskId } : {}), workItemId: subject.workItemId, actor: 'system:gates', payload: { gate, status: ev.result.status, proofLevel: ev.result.proofLevel ?? null, gateResultId: ev.result.gateResultId, waiverApprovalId: ev.result.waiverApprovalId ?? null } }, ctx);
        results.push(ev.result);
        tracer().startSpan('platform.gate.evaluate', { startTime: gateStart, attributes: {
          'msn.gate': gate, 'msn.risk_tier': tier, 'msn.gate.status': ev.result.status, 'msn.gate.passed': ev.result.status === 'passed',
          'msn.gate.waived': ev.result.status === 'waived', 'msn.gate.evidence_count': ev.result.evidenceIds.length, ...(ev.result.proofLevel ? { 'msn.gate.proof_level': ev.result.proofLevel } : {}),
        } }).end();
      }
      const full = await this.summaryFrom(ctx, subject, tier);
      return { gates: results, summary: full, allPassed: evaluateGateSummary(full).passed, summaryHash: gateSummaryHash(full) };
    });
  }

  /** QA report of the work item's integrated result (stage 6): tasks, AC coverage, verifier, bugs, sign-off. */
  qaReport(tenantId: string, workItemId: string): Promise<QaReport> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const subject = await this.contexts.forWorkItem(tenantId, workItemId, ctx);
      const approvals = await this.repo.listApprovals(ctx, { workItemId });
      return this.qaReportIn(ctx, tenantId, workItemId, subject.tier, approvals, this.clock.now());
    });
  }

  private async qaReportIn(ctx: TxContext, tenantId: string, workItemId: string, tier: RiskTier, approvals: Approval[], now: Date): Promise<QaReport> {
    const planned = this.contexts.tasksOfWorkItem ? await this.contexts.tasksOfWorkItem(tenantId, workItemId, ctx) : [];
    const tasks: QaTask[] = [];
    for (const t of planned) {
      const latestGates: QaTask['latestGates'] = {};
      for (const g of await this.repo.listGateResults(ctx, { taskId: t.taskId })) latestGates[g.gate] = g;
      tasks.push({ ...t, latestGates });
    }
    const findings = this.findings?.list ? await this.findings.list(tenantId, workItemId, ctx) : this.findings ? await this.findings.blocking(tenantId, { workItemId }, ctx) : [];
    const pullRequest = await this.resultPrEvidenceIn(ctx, workItemId);
    const autonomyMode = pullRequest && this.autonomy ? await this.autonomy.modeOf(tenantId, workItemId).catch(() => 'supervised' as const) : undefined;
    const report = buildQaReport({ workItemId, tier, tasks, findings, approvals, now, ...(pullRequest ? { pullRequest } : {}), ...(autonomyMode ? { autonomyMode } : {}) });
    if (report.pullRequest.approvals.policy) await this.autonomy?.prPolicyApproved?.(tenantId, workItemId, report.pullRequest).catch(() => undefined);
    return report;
  }

  /** Result PR reviews / CI / merge evidence bound to the work item (pr-evidence.ts); undefined ⇒ no result PR. */
  private async resultPrEvidenceIn(ctx: TxContext, workItemId: string): Promise<ResultPrEvidence | undefined> {
    const b = (await this.repo.listBindings(ctx, { targetKind: TargetKind.WORK_ITEM, targetId: workItemId })).filter((x) => x.withdrawnAt === undefined);
    if (!b.length) return undefined;
    const ev = (await this.repo.getEvidenceMany(ctx, [...new Set(b.map((x) => x.evidenceId))])).filter((e) => RESULT_PR_METHODS.includes(e.method));
    return ev.length ? resultPrEvidence(ev) : undefined;
  }

  /** Latest result PR facts of a work item (console Result section; GQ reads the same through the QA report). */
  resultPullRequestStatus(tenantId: string, workItemId: string): Promise<ResultPrEvidence | null> {
    return this.repo.runInTx(tenantId, async (ctx) => (await this.resultPrEvidenceIn(ctx, workItemId)) ?? null);
  }

  private async preProductionG6(ctx: TxContext, tenantId: string, workItemId: string, tier: RiskTier): Promise<{ status: GateResult['status']; evidenceIds: string[]; reasons: string[] }> {
    const tasks = this.contexts.tasksOfWorkItem ? await this.contexts.tasksOfWorkItem(tenantId, workItemId, ctx) : [];
    if (!tasks.length) return { status: 'blocked', evidenceIds: [], reasons: ['BLOCK no passing production telemetry/canary/smoke evidence and no planned tasks to verify'] };
    const reasons: string[] = []; const evidenceIds = new Set<string>(); let failed = false; let blocked = false;
    for (const t of tasks) {
      if (t.status === 'cancelled') continue;
      if (t.status !== 'completed') { blocked = true; reasons.push(`BLOCK task ${t.taskId} is ${t.status}`); continue; }
      const latest = new Map<Gate, GateResult>();
      for (const g of await this.repo.listGateResults(ctx, { taskId: t.taskId })) latest.set(g.gate, g);
      for (const g of taskGates(tier, t.role, t.nodeId)) {
        const r = latest.get(g);
        if (!r) { blocked = true; reasons.push(`BLOCK task ${t.taskId} gate ${g} not evaluated`); continue; }
        if (r.status === 'failed') { failed = true; reasons.push(`FAIL task ${t.taskId} gate ${g} failed`); }
        else if (r.status !== 'passed' && !(r.status === 'waived' && r.waiverApprovalId)) { blocked = true; reasons.push(`BLOCK task ${t.taskId} gate ${g} is ${r.status}`); }
        for (const id of r.evidenceIds) evidenceIds.add(id);
      }
    }
    const status = failed ? 'failed' : blocked ? 'blocked' : 'passed';
    if (status === 'passed') reasons.push(`pre-production done: ${tasks.length} task(s) completed with passing ${taskGates(tier).join('/')} (read-only roles: G1 only; reviewer/security/verifier: without G4/GD) (tier ${tier} does not require production proof)`);
    return { status, evidenceIds: [...evidenceIds].sort(), reasons };
  }

  /**
   * Status of harness check ids (`lint`, `unit:AC-1`, …) for a task, from `check_result` evidence bound to it
   * (params.check_id). Used by EvaluateGates when the harness asks for required checks not run in-session.
   * Only a trustworthy current pass is `passed`; nothing recorded ⇒ `not_run` (never passed).
   */
  checkStatuses(tenantId: string, taskId: string, checkIds: string[]): Promise<{ gate: string; status: string; evidenceIds: string[]; reasons: string[] }[]> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const bindings = (await this.repo.listBindings(ctx, { targetKind: TargetKind.TASK, targetId: taskId, includeWithdrawn: true })).filter((b) => b.withdrawnAt === undefined);
      const evidence = await this.repo.getEvidenceMany(ctx, [...new Set(bindings.map((b) => b.evidenceId))]);
      const latest = await this.repo.latestVersions(ctx, evidence.map((e) => e.lineageKey));
      return checkIds.map((id) => {
        const cands = evidence.filter((e) => String(e.params.check_id ?? '') === id && e.evidenceVersion >= (latest[e.lineageKey] ?? e.evidenceVersion))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const e = cands.pop();
        if (!e) return { gate: id, status: 'not_run', evidenceIds: [], reasons: [`no check_result evidence for ${id}`] };
        const passed = e.result === 'passed' && e.confidence !== 'inferred' && e.authority !== 'model_reasoning';
        return { gate: id, status: passed ? 'passed' : e.result === 'passed' ? 'not_run' : e.result, evidenceIds: [e.evidenceId], reasons: [`${e.method} ${e.result} (${e.evidenceId})`] };
      });
    });
  }

  /** Task subject (tier, spec id, ACs) — used to bind harness evidence to spec-qualified ACs. */
  /** Task subject incl. the external-spec AC fallback (withExternalAcFallback): the same ACs G3 evaluates. */
  subjectForTask(tenantId: string, taskId: string) {
    return this.repo.runInTx(tenantId, async (ctx) => this.withExternalAcFallback(ctx, await this.contexts.forTask(tenantId, taskId, ctx)));
  }

  /** Latest stored result per tier-required gate (what the orchestrator's completion request must match). */
  private async summaryFrom(ctx: TxContext, subject: EvidenceSubjectContext, tier: RiskTier): Promise<GateSummary> {
    const stored = subject.taskId ? await this.repo.listGateResults(ctx, { taskId: subject.taskId }) : await this.repo.listGateResults(ctx, { workItemId: subject.workItemId, taskless: true });
    const latest = new Map<Gate, GateResult>();
    for (const g of stored) latest.set(g.gate, g);
    return { requiredGates: subject.taskId ? taskGates(tier, subject.role, subject.nodeId) : workItemGates(tier), results: [...latest.values()].map((r) => ({ gate: r.gate, status: r.status, gateResultId: r.gateResultId, ...(r.waiverApprovalId ? { waiverApprovalId: r.waiverApprovalId } : {}) })) };
  }

  /** Current gate summary for a task (after staleness refresh) — used to justify `completed`. */
  async taskGateSummary(tenantId: string, taskId: string, outer?: TxContext): Promise<{ summary: GateSummary; hash: string }> {
    await this.refreshStaleness(tenantId, { taskId }, outer);
    return this.repo.runInTx(tenantId, async (ctx) => {
      const subject = await this.contexts.forTask(tenantId, taskId, ctx);
      const summary = await this.summaryFrom(ctx, subject, subject.tier);
      return { summary, hash: gateSummaryHash(summary) };
    }, outer);
  }
  /** Work-item scoped gates (G1 before `specified`, G6 before `done`). */
  workItemGateSummary(tenantId: string, workItemId: string, outer?: TxContext): Promise<{ summary: GateSummary; evidenceIds: string[] }> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const subject = await this.contexts.forWorkItem(tenantId, workItemId, ctx);
      const stored = await this.repo.listGateResults(ctx, { workItemId, taskless: true });
      const latest = new Map<Gate, GateResult>();
      for (const g of stored) latest.set(g.gate, g);
      return { summary: { requiredGates: workItemGates(subject.tier), results: [...latest.values()].map((r) => ({ gate: r.gate, status: r.status, gateResultId: r.gateResultId, ...(r.waiverApprovalId ? { waiverApprovalId: r.waiverApprovalId } : {}) })) }, evidenceIds: latest.get('G6')?.evidenceIds ?? [] };
    }, outer);
  }

  /** Stale propagation: evidence version moved, binding withdrawn, or new evidence bound after evaluation. */
  refreshStaleness(tenantId: string, scope: { taskId?: string; workItemId?: string }, outer?: TxContext): Promise<GateResult[]> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const gates = (await this.repo.listGateResults(ctx, scope.taskId ? { taskId: scope.taskId } : { workItemId: scope.workItemId!, taskless: true })).filter((g) => g.status !== 'stale');
      if (!gates.length) return [];
      const subject = scope.taskId ? await this.contexts.forTask(tenantId, scope.taskId, ctx) : await this.contexts.forWorkItem(tenantId, scope.workItemId!, ctx);
      const loaded = await this.loadSubject(ctx, subject);
      const usedIds = [...new Set(gates.flatMap((g) => Object.keys(g.evidenceVersions)))];
      const extra = await this.repo.getEvidenceMany(ctx, usedIds.filter((id) => !loaded.evidence.some((e) => e.evidenceId === id)));
      const evidence = [...loaded.evidence, ...extra];
      const latestVersions = await this.repo.latestVersions(ctx, evidence.map((e) => e.lineageKey));
      const usedBindings = usedIds.length ? await this.repo.listBindings(ctx, { evidenceIds: usedIds, includeWithdrawn: true }) : [];
      const m = new Map<string, BindingRecord>();
      for (const b of [...loaded.bindings, ...usedBindings]) m.set(`${b.evidenceId}|${b.targetKind}|${b.targetId}`, b);
      const targetKeys = new Set([subject.taskId ? `${TargetKind.TASK}:${subject.taskId}` : `${TargetKind.WORK_ITEM}:${subject.workItemId}`, ...loaded.acTargets.map((a) => `${TargetKind.AC}:${a}`)]);
      const staled: GateResult[] = [];
      for (const g of gates) {
        const reasons = stalenessReasons(g, { evidence, latestVersions, bindings: [...m.values()], targetKeys });
        if (reasons.length) staled.push(await this.repo.markGateStale(ctx, g.gateResultId, reasons));
      }
      return staled;
    }, outer);
  }

  gateResults(tenantId: string, q: { taskId?: string; workItemId?: string }) { return this.repo.runInTx(tenantId, (ctx) => this.repo.listGateResults(ctx, q)); }

  // ------------------------------------------------------------ coverage, traceability, bundle
  async updateCoverage(tenantId: string, taskId: string): Promise<CoverageMatrix | null> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const s = await this.contexts.forTask(tenantId, taskId, ctx);
      if (!s.specId || s.specVersion === undefined) return null;
      const loaded = await this.loadSubject(ctx, s);
      for (const r of deriveCoverage({ tenantId, specId: s.specId, specVersion: s.specVersion, acIds: loaded.acTargets, evidence: loaded.evidence, bindings: loaded.bindings, latestVersions: loaded.latestVersions, now: this.clock.now() })) await this.repo.upsertCoverage(ctx, r);
      return coverageMatrix(s.specId, s.specVersion, s.acceptanceCriteria, await this.repo.listCoverage(ctx, s.specId, s.specVersion));
    });
  }

  async traceability(tenantId: string, workItemId: string): Promise<{ workItemId: string; specId: string | null; specVersion: number | null; rows: TraceabilityRow[] }> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const s = await this.contexts.forWorkItem(tenantId, workItemId, ctx);
      if (!s.specId) return { workItemId, specId: null, specVersion: null, rows: [] };
      const targets = s.acceptanceCriteria.map((a) => qualifyAc(s.specId!, a.acId));
      const acB = targets.length ? await this.repo.listBindings(ctx, { targetKind: TargetKind.AC, targetIds: targets }) : [];
      const evIds = [...new Set(acB.map((b) => b.evidenceId))];
      const evidence = await this.repo.getEvidenceMany(ctx, evIds);
      const bindings = evIds.length ? await this.repo.listBindings(ctx, { evidenceIds: evIds }) : [];
      const approvals = await this.repo.listApprovals(ctx, { workItemId });
      return { workItemId, specId: s.specId, specVersion: s.specVersion ?? null, rows: traceabilityMatrix({ acTargets: targets, evidence, bindings, approvals }) };
    });
  }

  /** Latest published result of a work item: the work-item `workspace_diff` evidence the harness records on publish. */
  async workItemResult(tenantId: string, workItemId: string): Promise<{ headCommit: string; branch: string; files: number; diffSha256: string; evidenceId: string } | null> {
    return this.repo.runInTx(tenantId, async (ctx) => {
      const b = await this.repo.listBindings(ctx, { targetKind: TargetKind.WORK_ITEM, targetId: workItemId });
      const ev = (await this.repo.getEvidenceMany(ctx, [...new Set(b.map((x) => x.evidenceId))]))
        .filter((e) => e.method === 'workspace_diff' && e.params?.scope === 'work_item')
        .sort((a, c) => (a.createdAt < c.createdAt ? 1 : a.createdAt > c.createdAt ? -1 : 0))[0];
      if (!ev) return null;
      const p = ev.params as Record<string, unknown>;
      return { headCommit: String(p.head_commit ?? ''), branch: String(p.branch ?? ''), files: Number(p.files ?? 0), diffSha256: String(p.diff_sha256 ?? ''), evidenceId: ev.evidenceId };
    });
  }

  async bundle(tenantId: string, taskId: string, opts: { commitSha?: string; residualRisks?: string[] } = {}): Promise<EvidenceBundle & { unknowns: Unknown[]; gateResults: GateResult[] }> {
    await this.refreshStaleness(tenantId, { taskId });
    return this.repo.runInTx(tenantId, async (ctx) => {
      const s = await this.contexts.forTask(tenantId, taskId, ctx);
      const loaded = await this.loadSubject(ctx, s);
      const [unknowns, gateResults, approvals] = await Promise.all([this.repo.listUnknowns(ctx, { taskId }), this.repo.listGateResults(ctx, { taskId }), this.repo.listApprovals(ctx, { taskId, workItemId: s.workItemId })]);
      const coverageLedger = s.specId && s.specVersion !== undefined ? coverageMatrix(s.specId, s.specVersion, s.acceptanceCriteria, await this.repo.listCoverage(ctx, s.specId, s.specVersion)) : undefined;
      const commit = opts.commitSha ?? loaded.evidence.map((e) => e.environment.commit).filter((c): c is string => !!c).pop() ?? 'unknown';
      const b = buildEvidenceBundle({
        taskId, ...(s.specId ? { specId: s.specId, acTarget: (a: string) => qualifyAc(s.specId!, a) } : {}), specVersion: s.specVersion ?? 0, commitSha: commit, tier: s.tier,
        acceptanceCriteria: s.acceptanceCriteria, evidence: loaded.evidence, bindings: loaded.bindings, latestVersions: loaded.latestVersions, unknowns, gateResults, approvals,
        ...(coverageLedger ? { coverageLedger } : {}), residualRisks: opts.residualRisks ?? [], now: this.clock.now(),
      });
      return { ...b, unknowns, gateResults };
    });
  }
}
