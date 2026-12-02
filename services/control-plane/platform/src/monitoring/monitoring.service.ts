/**
 * MonitoringService — SDLC stage 8 (monitoring & maintenance of the deployed customer application) + feedback loop:
 *   ingest (Alertmanager / Sentry / generic JSON / health poller) → detect (rules.ts) → dedupe into incidents by
 *   fingerprint → propose an RCA (rca.ts, deterministic correlation with deployments / releases / work items / change
 *   sets) → file a bug work item into the backlog through LifecycleService.intake (sev1–sev2 automatically, others on
 *   demand; idempotent per incident) → suggest (never perform automatically) a rollback of the suspected release.
 *   After the deterministic RCA the Monitoring Agent (AI service AnalyzeIncident, role `monitoring`) adds ranked
 *   root-cause hypotheses (`aiRca`) — best effort, bounded by a deadline, stored next to the deterministic RCA, a
 *   proposal only (it never changes the rollback suggestion and never acts).
 * Every incident change is recorded on the incident timeline and emitted as a domain event in the same transaction.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { PlatformError, toPlatformError } from '../common/errors.js';
import type { Principal, TxContext } from '../common/tx.js';
import { newId, paginate, systemClock, type Clock } from '../common/util.js';
import type { IncidentAnalysisInput, IntelligenceAi } from '../clients/intelligence.client.js';
import type { EventSink } from '../events/sink.js';
import { principalRef } from '../inbox/inbox.service.js';
import type { IntakeInput } from '../lifecycle/lifecycle.service.js';
import type { DeployFacts, EnvFacts } from './facts.js';
import { parseAlertmanager, parseGeneric, parseSentry, type IngestDefaults } from './ingest.js';
import { bugDescription, proposeRca, rollbackSuggested } from './rca.js';
import {
  DEFAULT_THRESHOLDS, autoFilesBug, canTransitionIncident, classify, evaluate, fingerprint, healthFromWindow, incidentTitle, isMoreSevere, probeWindow, type DetectionThresholds,
} from './rules.js';
import { monitoringId, type MonitoringStore } from './store.js';
import type {
  AiRca, IncidentEventKind, IncidentRecord, IncidentStatus, IngestTokenRecord, ListIncidentsQuery, ListSignalsQuery, NormalizedSignal, SignalRecord, SignalSource,
} from './types.js';

/** Files the incident's bug work item (LifecycleService.intake in production): the work item enters the normal lifecycle. */
export type BugFiler = (tenantId: string, by: Principal, input: IntakeInput & { workItemId: string }) => Promise<{ workItemId: string }>;
/** Manual rollback entry point of the deployments module (DeploymentService.requestRollback). */
export type RollbackRequester = (tenantId: string, by: Principal, input: { id: string; environmentId?: string; reason: string }) => Promise<{ workflowId: string; deploymentId: string }>;

export interface MonitoringDeps {
  store: MonitoringStore; facts: DeployFacts; events: EventSink; fileBug: BugFiler; rollback: RollbackRequester;
  workItemExists?: (tenantId: string, workItemId: string) => Promise<boolean>;
  clock?: Clock; fetch?: typeof fetch; thresholds?: Partial<DetectionThresholds>;
  /** RCA correlation window before the first signal. */
  rcaWindowHours?: number;
  /** Health probe: per-request timeout and the number of recent probes the error rate / p95 are computed over. */
  probeTimeoutMs?: number; probeWindow?: number;
  /** Console base path used in bug descriptions (e.g. https://console.example.com). */
  consoleUrl?: string;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
  /** Monitoring Agent (AI service AnalyzeIncident); absent ⇒ deterministic RCA only. */
  ai?: IntelligenceAi;
  /** Upper bound on one AI analysis (on top of the client deadline). */
  aiTimeoutMs?: number;
}

/** When `analyze` runs the AI analysis: wait for it (manual re-analysis), in the background (webhook path) or not at all. */
export type AiMode = 'await' | 'background' | 'skip';

export interface IngestScope { tenantId: string; projectId: string | null; environmentId: string | null; actor: string }
export type IngestAction = 'opened' | 'updated' | 'mitigated' | 'recorded';
export interface IngestResult { signalId: string; incidentId: string | null; action: IngestAction; anomalous: boolean; severity: string; reasons: string[] }

export const MONITORING_ACTOR = 'system:monitoring';
const SYSTEM: Principal = { id: MONITORING_ACTOR, kind: 'service', roles: ['service'] };
const PROBE_SIGNAL = 'health.probe';
const MIN_PROBES = 3;
const TOKEN_KIND = 'msnmon';

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** Ingest token: `msnmon.<b64url tenant>.<token id>.<secret>` (the secret is stored as SHA-256 only). */
export function parseIngestToken(token: string): { tenantId: string; tokenId: string; secret: string } | null {
  const parts = token.trim().split('.');
  if (parts.length !== 4 || parts[0] !== TOKEN_KIND) return null;
  const [, t, tokenId, secret] = parts as [string, string, string, string];
  if (!/^mit_[0-9a-z]{26}$/.test(tokenId) || !/^[A-Za-z0-9_-]{40,64}$/.test(secret)) return null;
  const tenantId = Buffer.from(t, 'base64url').toString('utf8');
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(tenantId) ? { tenantId, tokenId, secret } : null;
}

export class MonitoringService {
  private readonly clock: Clock;
  private readonly t: DetectionThresholds;
  private readonly pending = new Set<Promise<unknown>>();
  constructor(private readonly d: MonitoringDeps) {
    this.clock = d.clock ?? systemClock;
    this.t = { ...DEFAULT_THRESHOLDS, ...(d.thresholds ?? {}) };
  }
  private now() { return this.clock.now().toISOString(); }
  private tx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>) { return this.d.store.runInTx(tenantId, fn); }
  private emit(ctx: TxContext, eventType: string, actor: string, i: IncidentRecord, payload: Record<string, unknown> = {}, idempotencyKey?: string) {
    return this.d.events.emit({
      eventType, tenantId: ctx.tenantId, actor, projectId: i.projectId,
      payload: { incidentId: i.incidentId, status: i.status, severity: i.severity, classification: i.classification, environmentId: i.environmentId, title: i.title, ...payload },
      ...(idempotencyKey ? { idempotencyKey } : {}),
    }, ctx);
  }
  private event(ctx: TxContext, i: IncidentRecord, kind: IncidentEventKind, actor: string, summary: string, detail: Record<string, unknown> = {}) {
    return this.d.store.appendEvent(ctx, { eventId: monitoringId('iev'), tenantId: ctx.tenantId, incidentId: i.incidentId, at: this.now(), kind, actor, summary, detail });
  }

  // ================================================================== ingest
  /** Parses a webhook payload and records every signal it contains. */
  async ingest(scope: IngestScope, source: Exclude<SignalSource, 'health_probe'>, body: unknown, opts: { resource?: string | null; defaults?: { project?: string; environment?: string; release?: string } } = {}): Promise<{ accepted: number; results: IngestResult[] }> {
    const d: IngestDefaults = { project: scope.projectId ?? opts.defaults?.project ?? null, environment: opts.defaults?.environment ?? scope.environmentId, release: opts.defaults?.release ?? null, now: this.now() };
    const signals = source === 'alertmanager' ? parseAlertmanager(body, d) : source === 'sentry' ? parseSentry(body, d, opts.resource ?? null) : parseGeneric(body, d);
    const results: IngestResult[] = [];
    for (const s of signals) results.push(await this.recordSignal(scope, s));
    return { accepted: results.length, results };
  }

  private async bind(scope: IngestScope, s: NormalizedSignal): Promise<{ projectId: string; env: EnvFacts | null; releaseId: string | null; deploymentId: string | null }> {
    const tenantId = scope.tenantId;
    // a project-scoped ingest token pins the project (and optionally the environment): payload labels cannot escape it
    let projectId = scope.projectId ?? s.projectRef;
    let env: EnvFacts | null = null;
    const envRef = scope.environmentId ?? s.environmentRef;
    if (envRef) {
      const byId = await this.d.facts.environment(tenantId, envRef);
      if (byId && (!projectId || byId.projectId === projectId)) env = byId;
      else if (projectId) env = (await this.d.facts.environments(tenantId, projectId)).find((e) => e.name === envRef || e.environmentId === envRef) ?? null;
      if (!env && scope.environmentId) throw new PlatformError('BAD_INPUT', `environment ${scope.environmentId} of the ingest token no longer exists`, 'UNKNOWN_ENVIRONMENT');
    }
    if (env) projectId = env.projectId;
    if (!projectId) throw new PlatformError('BAD_INPUT', 'signal has no project: use a project ingest token or send `project` (and an environment id)', 'UNKNOWN_PROJECT');
    if (!env && !(await this.d.facts.projectExists(tenantId, projectId))) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
    let releaseId: string | null = null; let deploymentId: string | null = null;
    if (s.releaseRef) releaseId = (await this.d.facts.releaseByRef(tenantId, projectId, s.releaseRef))?.releaseId ?? null;
    if (!releaseId && env?.currentReleaseId) { releaseId = env.currentReleaseId; deploymentId = env.currentDeploymentId; }
    else if (releaseId && env?.currentReleaseId === releaseId) deploymentId = env.currentDeploymentId;
    return { projectId, env, releaseId, deploymentId };
  }

  /** Records one signal: binds it, evaluates the detection rules, dedupes into an incident, then RCA + bug for new / escalated incidents. */
  async recordSignal(scope: IngestScope, s: NormalizedSignal): Promise<IngestResult> {
    const tenantId = scope.tenantId;
    const b = await this.bind(scope, s);
    const classification = classify(s);
    const fp = fingerprint(b.projectId, b.env?.environmentId ?? null, s.name);
    const now = this.now();
    const out = await this.tx(tenantId, async (ctx) => {
      const history = s.kind === 'metric' && s.value !== null && s.name !== PROBE_SIGNAL
        ? await this.d.store.metricHistory(ctx, { projectId: b.projectId, environmentId: b.env?.environmentId ?? null, name: s.name, before: s.observedAt, limit: 50 }) : [];
      const ev = s.name === PROBE_SIGNAL ? { anomalous: false, recovered: false, severity: 'sev4' as const, reasons: ['raw health probe sample'], z: null }
        : evaluate(s, classification, { history, environmentKind: b.env?.kind ?? null, thresholds: this.t });
      const existing = await this.d.store.openIncidentByFingerprint(ctx, fp);
      let incident: IncidentRecord | null = null; let action: IngestAction = 'recorded'; let escalated = false;
      if ((s.resolved || ev.recovered) && existing && (existing.status === 'open' || existing.status === 'acknowledged')) {
        incident = { ...existing, status: 'mitigated', mitigatedAt: now, lastSeenAt: maxIso(existing.lastSeenAt, s.observedAt), updatedAt: now };
        await this.save(ctx, incident, existing.revision);
        await this.event(ctx, incident, 'status_changed', scope.actor, `${existing.status} → mitigated: ${s.resolved ? 'signal resolved at the source' : ev.reasons.join('; ')}`, { from: existing.status, to: 'mitigated', signal: s.name });
        await this.emit(ctx, 'incident.updated', scope.actor, incident, { change: 'mitigated' });
        action = 'mitigated';
      } else if (ev.anomalous && existing) {
        const severity = isMoreSevere(ev.severity, existing.severity) ? ev.severity : existing.severity;
        escalated = severity !== existing.severity;
        const reopened = existing.status === 'mitigated';
        incident = {
          ...existing, severity, signalCount: existing.signalCount + 1, lastSeenAt: maxIso(existing.lastSeenAt, s.observedAt), updatedAt: now,
          classification: classification === 'availability' ? 'availability' : existing.classification, status: reopened ? 'open' : existing.status, mitigatedAt: reopened ? null : existing.mitigatedAt,
          releaseId: existing.releaseId ?? b.releaseId, deploymentId: existing.deploymentId ?? b.deploymentId,
        };
        await this.save(ctx, incident, existing.revision);
        if (escalated) await this.event(ctx, incident, 'severity_changed', scope.actor, `${existing.severity} → ${severity}: ${ev.reasons.join('; ')}`, { from: existing.severity, to: severity });
        if (reopened) await this.event(ctx, incident, 'status_changed', scope.actor, `mitigated → open: ${s.name} fired again`, { from: 'mitigated', to: 'open' });
        if (escalated || reopened) await this.emit(ctx, 'incident.updated', scope.actor, incident, { change: escalated ? 'severity' : 'reopened' });
        action = 'updated';
      } else if (ev.anomalous) {
        incident = {
          incidentId: monitoringId('inc'), tenantId, projectId: b.projectId, environmentId: b.env?.environmentId ?? null, releaseId: b.releaseId, deploymentId: b.deploymentId,
          fingerprint: fp, title: incidentTitle(s, classification, b.env?.name ?? null), status: 'open', severity: ev.severity, classification, source: s.source,
          signalCount: 1, firstSeenAt: s.observedAt, lastSeenAt: s.observedAt, acknowledgedAt: null, acknowledgedBy: null, mitigatedAt: null, resolvedAt: null, resolvedBy: null, resolution: null,
          rca: null, rollbackSuggested: false, bugWorkItemId: null, revision: 1, createdAt: now, updatedAt: now,
        };
        await this.d.store.insertIncident(ctx, incident);
        await this.event(ctx, incident, 'opened', scope.actor, `opened (${ev.severity}, ${classification}) from ${s.source}: ${ev.reasons.join('; ')}`, { signal: s.name, source: s.source, reasons: ev.reasons });
        await this.emit(ctx, 'incident.opened', scope.actor, incident, { source: s.source, signal: s.name, reasons: ev.reasons }, `incident.opened:${incident.incidentId}`);
        action = 'opened';
      }
      const sig: SignalRecord = {
        signalId: monitoringId('sig'), tenantId, projectId: b.projectId, environmentId: b.env?.environmentId ?? null, releaseId: b.releaseId, deploymentId: b.deploymentId,
        source: s.source, kind: s.kind, name: s.name, value: s.value, threshold: s.threshold, severity: s.severity, message: s.message, labels: s.labels, classification, fingerprint: fp,
        resolved: s.resolved, anomalous: ev.anomalous, incidentId: incident?.incidentId ?? null, observedAt: s.observedAt, createdAt: now,
      };
      await this.d.store.insertSignal(ctx, sig);
      return { sig, incident, action, escalated, ev };
    });
    if (out.incident && (out.action === 'opened' || (out.action === 'updated' && out.escalated))) await this.afterDetection(tenantId, out.incident.incidentId);
    return { signalId: out.sig.signalId, incidentId: out.incident?.incidentId ?? null, action: out.action, anomalous: out.ev.anomalous, severity: out.ev.severity, reasons: out.ev.reasons };
  }

  private async save(ctx: TxContext, i: IncidentRecord, expectedRevision: number) {
    if (!(await this.d.store.updateIncident(ctx, i, expectedRevision))) throw new PlatformError('BUSY', `incident ${i.incidentId} changed concurrently; retry`, 'CONCURRENT_MODIFICATION');
    i.revision = expectedRevision + 1;
  }

  /** New or escalated incident: (re)compute the RCA, then file the bug for sev1–sev2. Failures are recorded, never thrown to the webhook caller. */
  private async afterDetection(tenantId: string, incidentId: string) {
    try { await this.analyze(tenantId, incidentId, MONITORING_ACTOR, { ai: 'background' }); } catch (e) { this.d.logger?.warn('incident RCA failed', { tenantId, incidentId, error: toPlatformError(e).message }); }
    const i = await this.tx(tenantId, (ctx) => this.d.store.getIncident(ctx, incidentId));
    if (i && autoFilesBug(i.severity) && !i.bugWorkItemId) {
      try { await this.createBug(tenantId, SYSTEM, incidentId); } catch (e) { this.d.logger?.warn('automatic bug filing failed', { tenantId, incidentId, error: toPlatformError(e).message }); }
    }
  }

  // ================================================================== RCA
  /** Computes (or recomputes) the deterministic RCA proposal and the rollback suggestion, then the AI hypotheses. */
  async analyze(tenantId: string, incidentId: string, actor: string, opts: { ai?: AiMode } = {}): Promise<IncidentRecord> {
    const i = await this.requireIncident(tenantId, incidentId);
    const windowHours = this.d.rcaWindowHours ?? 24;
    const env = i.environmentId ? await this.d.facts.environment(tenantId, i.environmentId) : null;
    const since = new Date(new Date(i.firstSeenAt).getTime() - windowHours * 3_600_000).toISOString();
    const deployments = env ? await this.d.facts.deploymentsTo(tenantId, env.environmentId, since) : [];
    const releases: Record<string, NonNullable<Awaited<ReturnType<DeployFacts['release']>>>> = {};
    for (const id of new Set(deployments.slice(0, 5).map((x) => x.releaseId))) { const r = await this.d.facts.release(tenantId, id); if (r) releases[id] = r; }
    const signals = await this.tx(tenantId, (ctx) => this.d.store.listSignals(ctx, { incidentId, limit: 50 }));
    const itemIds = [...new Set(Object.values(releases).flatMap((r) => r.items.map((x) => x.workItemId)))];
    const changes = itemIds.length ? await this.d.facts.changes(tenantId, itemIds).catch(() => []) : [];
    const rca = proposeRca({
      incident: i, environment: env, deployments, releases, changes, windowHours, now: this.now(),
      signals: signals.map((s) => ({ name: s.name, message: s.message, labels: s.labels, observedAt: s.observedAt, releaseId: s.labels.release || s.labels.msn_release || s.labels.version ? s.releaseId : null })),
    });
    const suggested = rollbackSuggested(i.severity, rca, env);
    const saved = await this.tx(tenantId, async (ctx) => {
      const cur = await this.d.store.getIncident(ctx, incidentId);
      if (!cur) throw new PlatformError('NOT_FOUND', `incident ${incidentId} not found`);
      const next: IncidentRecord = { ...cur, rca, rollbackSuggested: cur.status !== 'resolved' && suggested, updatedAt: this.now() };
      await this.save(ctx, next, cur.revision);
      await this.event(ctx, next, 'rca_proposed', actor, `RCA: ${rca.recommendedAction} (${Math.round(rca.confidence * 100)}%): ${rca.suspectedCause}`,
        { suspectedReleaseId: rca.suspectedReleaseId, confidence: rca.confidence, recommendedAction: rca.recommendedAction, rollbackSuggested: next.rollbackSuggested });
      await this.emit(ctx, 'incident.updated', actor, next, { change: 'rca', recommendedAction: rca.recommendedAction, suspectedReleaseId: rca.suspectedReleaseId, rollbackSuggested: next.rollbackSuggested });
      return next;
    });
    const mode = opts.ai ?? 'await';
    if (!this.d.ai || mode === 'skip') return saved;
    const risk = new Map(Object.values(releases).flatMap((r) => r.items.map((x) => [x.workItemId, x.riskTier] as const)));
    const input: IncidentAnalysisInput = {
      scope: { tenantId, projectId: i.projectId, principal: actor }, incidentId, title: i.title, severity: i.severity, classification: i.classification,
      environment: env?.name ?? '', suspectedRelease: rca.suspectedReleaseId ? (releases[rca.suspectedReleaseId]?.version ?? rca.suspectedReleaseId) : '', firstSeenAt: i.firstSeenAt,
      signals: signals.map((s) => ({ name: s.name, kind: s.kind, source: s.source, message: s.message, observedAt: s.observedAt, value: s.value, severity: s.severity, labels: s.labels })),
      changes: changes.map((c) => ({ ref: c.changeSetId, workItemId: c.workItemId, title: c.title, riskTier: risk.get(c.workItemId) ?? '', headCommit: c.headCommit, files: c.files })),
      deterministic: { suspectedCause: rca.suspectedCause, confidence: rca.confidence, recommendedAction: rca.recommendedAction, suspectedReleaseId: rca.suspectedReleaseId,
        suspectedDeploymentId: rca.suspectedDeploymentId, suspectedWorkItemIds: rca.suspectedWorkItemIds, evidence: rca.evidence },
    };
    const run = this.aiAnalyze(tenantId, incidentId, input, actor, rca.computedAt);
    if (mode === 'background') { this.track(run); return saved; }
    const ai = await run;
    return ai ? { ...saved, aiRca: ai } : saved;
  }

  /** Settles the background AI analyses (tests, shutdown). */
  async idle(): Promise<void> { while (this.pending.size) await Promise.allSettled([...this.pending]); }
  private track(p: Promise<unknown>) { this.pending.add(p); void p.finally(() => this.pending.delete(p)); }

  /**
   * Monitoring Agent analysis: AnalyzeIncident on the AI service (deadline-bounded), stored as `aiRca` next to the
   * deterministic RCA + a timeline entry. Best effort: any failure is logged and leaves the previous proposal in place.
   */
  private async aiAnalyze(tenantId: string, incidentId: string, input: IncidentAnalysisInput, actor: string, basedOn: string): Promise<AiRca | null> {
    const ai = this.d.ai;
    if (!ai) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('AI analysis timed out')), this.d.aiTimeoutMs ?? 65_000); timer.unref?.(); });
      const r = await Promise.race([ai.analyzeIncident(input), timeout]);
      const out: AiRca = { hypotheses: r.hypotheses, recommendedAction: r.recommendedAction, decidedBy: r.decidedBy, agentRunId: r.agentRunId, summary: r.summary, notes: r.notes, basedOn, computedAt: this.now() };
      await this.tx(tenantId, async (ctx) => {
        const cur = await this.d.store.getIncident(ctx, incidentId);
        if (!cur) return;
        await this.d.store.setAiRca(ctx, incidentId, out);
        const top = out.hypotheses[0];
        await this.event(ctx, cur, 'rca_proposed', actor, `AI RCA (${out.decidedBy}): ${out.recommendedAction}${top ? ` — ${top.statement.slice(0, 200)} (${Math.round(top.confidence * 100)}%)` : ''}`,
          { ai: true, decidedBy: out.decidedBy, agentRunId: out.agentRunId, hypotheses: out.hypotheses.length, recommendedAction: out.recommendedAction });
        await this.emit(ctx, 'incident.updated', actor, cur, { change: 'ai_rca', decidedBy: out.decidedBy, agentRunId: out.agentRunId, recommendedAction: out.recommendedAction });
      });
      return out;
    } catch (e) {
      this.d.logger?.warn('AI incident analysis unavailable (deterministic RCA only)', { tenantId, incidentId, error: e instanceof Error ? e.message : String(e) });
      return null;
    } finally { if (timer) clearTimeout(timer); }
  }

  // ================================================================== bug work item (backlog feedback loop)
  /** Files the incident's bug work item through the lifecycle intake. Idempotent per incident (claimed id, released if intake failed). */
  async createBug(tenantId: string, by: Principal, incidentId: string): Promise<{ workItemId: string; created: boolean; incident: IncidentRecord }> {
    const actor = principalRef(by);
    const workItemId = newId('wi');
    const claim = await this.tx(tenantId, async (ctx) => {
      const i = await this.d.store.getIncident(ctx, incidentId);
      if (!i) throw new PlatformError('NOT_FOUND', `incident ${incidentId} not found`);
      if (i.bugWorkItemId) return { i, claimed: false };
      if (!(await this.d.store.claimBug(ctx, incidentId, workItemId, this.now()))) return { i: (await this.d.store.getIncident(ctx, incidentId))!, claimed: false };
      return { i, claimed: true };
    });
    if (!claim.claimed) return { workItemId: claim.i.bugWorkItemId!, created: false, incident: claim.i };
    const i = claim.i;
    const env = i.environmentId ? await this.d.facts.environment(tenantId, i.environmentId) : null;
    const rel = i.releaseId ? await this.d.facts.release(tenantId, i.releaseId) : null;
    const consolePath = `${(this.d.consoleUrl ?? '').replace(/\/$/, '')}/monitoring/${encodeURIComponent(i.incidentId)}`;
    try {
      await this.d.fileBug(tenantId, by, {
        workItemId, projectId: i.projectId, kind: 'incident', title: `[${i.severity}] ${i.title}`.slice(0, 500),
        description: bugDescription(i, { environmentName: env?.name ?? null, releaseVersion: rel?.version ?? null, consolePath }),
      });
    } catch (e) {
      const exists = this.d.workItemExists ? await this.d.workItemExists(tenantId, workItemId).catch(() => false) : false;
      if (!exists) {
        await this.tx(tenantId, async (ctx) => {
          await this.d.store.releaseBug(ctx, incidentId, workItemId, this.now());
          await this.event(ctx, i, 'bug_failed', actor, `bug work item could not be filed: ${toPlatformError(e).message}`.slice(0, 2000));
        });
        throw e;
      }
    }
    const incident = await this.tx(tenantId, async (ctx) => {
      const cur = (await this.d.store.getIncident(ctx, incidentId))!;
      await this.event(ctx, cur, 'bug_created', actor, `bug work item ${workItemId} filed in the backlog`, { workItemId });
      await this.emit(ctx, 'incident.bug_created', actor, cur, { workItemId }, `incident.bug_created:${incidentId}`);
      return cur;
    });
    return { workItemId, created: true, incident };
  }

  // ================================================================== human actions
  async transition(tenantId: string, by: Principal, incidentId: string, to: Exclude<IncidentStatus, 'open'>, note?: string): Promise<IncidentRecord> {
    const actor = principalRef(by);
    return this.tx(tenantId, async (ctx) => {
      const cur = await this.d.store.getIncident(ctx, incidentId);
      if (!cur) throw new PlatformError('NOT_FOUND', `incident ${incidentId} not found`);
      if (cur.status === to) return cur;
      if (!canTransitionIncident(cur.status, to)) throw new PlatformError('BAD_INPUT', `incident is ${cur.status}: cannot move to ${to}`, 'INVALID_STATE');
      const at = this.now();
      const next: IncidentRecord = {
        ...cur, status: to, updatedAt: at,
        ...(to === 'acknowledged' ? { acknowledgedAt: at, acknowledgedBy: actor } : {}),
        ...(to === 'mitigated' ? { mitigatedAt: at } : {}),
        ...(to === 'resolved' ? { resolvedAt: at, resolvedBy: actor, resolution: note ?? null, rollbackSuggested: false, acknowledgedAt: cur.acknowledgedAt ?? at, acknowledgedBy: cur.acknowledgedBy ?? actor } : {}),
      };
      await this.save(ctx, next, cur.revision);
      await this.event(ctx, next, 'status_changed', actor, `${cur.status} → ${to}${note ? `: ${note}` : ''}`, { from: cur.status, to, ...(note ? { note } : {}) });
      await this.emit(ctx, to === 'resolved' ? 'incident.resolved' : 'incident.updated', actor, next, { change: to, from: cur.status, ...(note ? { note } : {}) }, to === 'resolved' ? `incident.resolved:${incidentId}` : undefined);
      return next;
    });
  }

  /** Requests the existing manual rollback (DeploymentService.requestRollback) of the RCA's suspected release. Never automatic. */
  async rollback(tenantId: string, by: Principal, incidentId: string, reason: string) {
    const i = await this.requireIncident(tenantId, incidentId);
    if (i.status === 'resolved') throw new PlatformError('BAD_INPUT', 'incident is resolved', 'INVALID_STATE');
    const releaseId = i.rca?.suspectedReleaseId;
    if (!releaseId || !i.environmentId) throw new PlatformError('BAD_INPUT', 'the RCA names no suspected release on this environment: nothing to roll back', 'NO_SUSPECTED_RELEASE');
    const res = await this.d.rollback(tenantId, by, { id: releaseId, environmentId: i.environmentId, reason: `incident ${i.incidentId}: ${reason}`.slice(0, 2000) });
    const actor = principalRef(by);
    await this.tx(tenantId, async (ctx) => {
      const cur = (await this.d.store.getIncident(ctx, incidentId))!;
      await this.event(ctx, cur, 'rollback_requested', actor, `rollback of ${releaseId} requested: ${reason}`, { releaseId, deploymentId: res.deploymentId, workflowId: res.workflowId });
      await this.emit(ctx, 'incident.updated', actor, cur, { change: 'rollback_requested', releaseId, workflowId: res.workflowId });
    });
    return { ...res, releaseId };
  }

  // ================================================================== reads
  private async requireIncident(tenantId: string, id: string) {
    const i = await this.tx(tenantId, (ctx) => this.d.store.getIncident(ctx, id));
    if (!i) throw new PlatformError('NOT_FOUND', `incident ${id} not found`);
    return i;
  }

  async listIncidents(tenantId: string, q: ListIncidentsQuery) {
    const all = await this.tx(tenantId, (ctx) => this.d.store.listIncidents(ctx, {
      ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.environmentId ? { environmentId: q.environmentId } : {}), ...(q.status ? { status: q.status } : {}), ...(q.severity ? { severity: q.severity } : {}), ...(q.active ? { active: true } : {}),
    }));
    const page = paginate(all, q.cursor, q.limit ?? 50);
    const envs = new Map((await this.d.facts.environments(tenantId, q.projectId)).map((e) => [e.environmentId, e]));
    return { items: page.items.map((i) => ({ ...i, environmentName: i.environmentId ? envs.get(i.environmentId)?.name ?? i.environmentId : null })), nextCursor: page.nextCursor };
  }

  async getIncident(tenantId: string, id: string) {
    const { i, events, signals } = await this.tx(tenantId, async (ctx) => {
      const i = await this.d.store.getIncident(ctx, id);
      if (!i) throw new PlatformError('NOT_FOUND', `incident ${id} not found`);
      return { i, events: await this.d.store.events(ctx, id), signals: await this.d.store.listSignals(ctx, { incidentId: id, limit: 100 }) };
    });
    const env = i.environmentId ? await this.d.facts.environment(tenantId, i.environmentId) : null;
    const relId = i.rca?.suspectedReleaseId ?? i.releaseId;
    const release = relId ? await this.d.facts.release(tenantId, relId) : null;
    const runningRelease = i.releaseId && i.releaseId !== relId ? await this.d.facts.release(tenantId, i.releaseId) : null;
    return {
      ...i, events, signals,
      environment: env ? { environmentId: env.environmentId, name: env.name, kind: env.kind, currentReleaseId: env.currentReleaseId, healthStatus: env.healthStatus, healthCheckedAt: env.healthCheckedAt } : null,
      suspectedRelease: i.rca?.suspectedReleaseId && release ? release : null,
      release: !i.rca?.suspectedReleaseId && release ? release : runningRelease,
      suspectedReleaseIsCurrent: !!env && !!i.rca?.suspectedReleaseId && env.currentReleaseId === i.rca.suspectedReleaseId,
    };
  }

  async listSignals(tenantId: string, q: ListSignalsQuery) {
    return { items: await this.tx(tenantId, (ctx) => this.d.store.listSignals(ctx, { ...q, limit: q.limit ?? 100 })), nextCursor: null as string | null };
  }

  /** Monitoring dashboard: active incidents by severity / status, MTTR over the last 30 days, per-environment health. */
  async summary(tenantId: string, projectId?: string) {
    const all = await this.tx(tenantId, (ctx) => this.d.store.listIncidents(ctx, projectId ? { projectId } : {}));
    const envs = (await this.d.facts.environments(tenantId, projectId)).filter((e) => !e.archived);
    const active = all.filter((i) => i.status !== 'resolved');
    const since = this.clock.now().getTime() - 30 * 86_400_000;
    const resolved = all.filter((i) => i.resolvedAt && new Date(i.resolvedAt).getTime() >= since);
    const mttr = resolved.length ? resolved.reduce((a, i) => a + (new Date(i.resolvedAt!).getTime() - new Date(i.firstSeenAt).getTime()), 0) / resolved.length / 60_000 : null;
    const count = <K extends string>(xs: IncidentRecord[], key: (i: IncidentRecord) => K) => xs.reduce<Record<string, number>>((a, i) => { a[key(i)] = (a[key(i)] ?? 0) + 1; return a; }, {});
    return {
      active: active.length, bySeverity: count(active, (i) => i.severity), byStatus: count(all, (i) => i.status), resolvedLast30d: resolved.length,
      mttrMinutes: mttr === null ? null : Math.round(mttr), bugsFiled: all.filter((i) => i.bugWorkItemId).length, rollbackSuggested: active.filter((i) => i.rollbackSuggested).length,
      environments: envs.map((e) => ({
        environmentId: e.environmentId, projectId: e.projectId, name: e.name, kind: e.kind, healthStatus: e.healthStatus, healthCheckedAt: e.healthCheckedAt, monitored: !!e.healthUrl,
        currentReleaseId: e.currentReleaseId, activeIncidents: active.filter((i) => i.environmentId === e.environmentId).length,
      })),
    };
  }

  // ================================================================== health polling
  /** Probes every live environment of the tenant that declares a `healthUrl`. One failing environment never stops the others. */
  async pollHealth(tenantId: string, environmentId?: string): Promise<Array<{ environmentId: string; status: string; error?: string }>> {
    const envs = environmentId ? [await this.d.facts.environment(tenantId, environmentId)].filter((e): e is EnvFacts => !!e) : await this.d.facts.environments(tenantId);
    const out: Array<{ environmentId: string; status: string; error?: string }> = [];
    for (const e of envs) {
      if (e.archived || !e.healthUrl) { if (environmentId) out.push({ environmentId: e.environmentId, status: 'unmonitored' }); continue; }
      try { out.push({ environmentId: e.environmentId, status: await this.probe(tenantId, e) }); } catch (err) {
        out.push({ environmentId: e.environmentId, status: 'error', error: toPlatformError(err).message });
        this.d.logger?.warn('health probe failed', { tenantId, environmentId: e.environmentId, error: toPlatformError(err).message });
      }
    }
    return out;
  }

  private async probe(tenantId: string, e: EnvFacts): Promise<string> {
    const f = this.d.fetch ?? fetch;
    const started = this.clock.now().getTime();
    const t0 = performance.now();
    let ok = false; let status = 0; let error: string | null = null;
    try {
      const res = await f(e.healthUrl!, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(this.d.probeTimeoutMs ?? 5000), headers: { 'user-agent': 'msn-monitoring/1' } });
      status = res.status; ok = res.status >= 200 && res.status < 400;
      await res.body?.cancel().catch(() => undefined);
    } catch (err) { error = err instanceof Error ? err.message : String(err); }
    const latencyMs = Math.round(performance.now() - t0);
    const at = new Date(started).toISOString();
    const scope: IngestScope = { tenantId, projectId: e.projectId, environmentId: e.environmentId, actor: MONITORING_ACTOR };
    const base = { source: 'health_probe' as const, comparison: 'gt' as const, severity: null, projectRef: e.projectId, environmentRef: e.environmentId, releaseRef: null, resolved: false, observedAt: at };
    await this.recordSignal(scope, { ...base, kind: 'metric', name: PROBE_SIGNAL, value: latencyMs, threshold: null, classification: 'availability', message: ok ? `HTTP ${status}` : `probe failed: ${error ?? `HTTP ${status}`}`,
      labels: { ok: String(ok), status: String(status), url: e.healthUrl! } });
    const samples = await this.tx(tenantId, (ctx) => this.d.store.listSignals(ctx, { environmentId: e.environmentId, name: PROBE_SIGNAL, limit: this.d.probeWindow ?? 10 }));
    const w = probeWindow(samples.map((s) => ({ ok: s.labels.ok === 'true', latencyMs: s.value ?? 0 })));
    const down = !ok && w.errorRate >= 0.999;
    // one failed probe is not an incident: derived metrics start once the window holds MIN_PROBES samples
    if (w.n >= Math.min(MIN_PROBES, this.d.probeWindow ?? 10)) await this.recordSignal(scope, { ...base, kind: 'metric', name: 'http.error_rate', value: Math.round(w.errorRate * 1000) / 1000, threshold: this.t.healthErrorRate, classification: down ? 'availability' : 'error_rate',
      message: down ? `${e.name} is down: ${error ?? `HTTP ${status}`}` : `error rate ${Math.round(w.errorRate * 100)}% over the last ${w.n} probes`, labels: { window: String(w.n), url: e.healthUrl! } });
    if (w.p95LatencyMs !== null && w.n >= Math.min(MIN_PROBES, this.d.probeWindow ?? 10)) {
      await this.recordSignal(scope, { ...base, kind: 'metric', name: 'http.latency_p95', value: w.p95LatencyMs, threshold: this.t.healthLatencyP95Ms, classification: 'latency',
        message: `p95 latency ${w.p95LatencyMs} ms over the last ${w.n} probes`, labels: { window: String(w.n), url: e.healthUrl! } });
    }
    const health = healthFromWindow(w, ok, this.t);
    await this.d.facts.setHealth(tenantId, e.environmentId, health, { source: 'monitoring_probe', httpStatus: status, latencyMs, errorRate: w.errorRate, p95LatencyMs: w.p95LatencyMs, window: w.n, ...(error ? { error: error.slice(0, 300) } : {}) }, at);
    return health;
  }

  // ================================================================== ingest tokens
  async createIngestToken(tenantId: string, by: Principal, input: { projectId: string; environmentId?: string | undefined; name: string }) {
    if (input.environmentId) {
      const env = await this.d.facts.environment(tenantId, input.environmentId);
      if (!env || env.projectId !== input.projectId) throw new PlatformError('BAD_INPUT', `environment ${input.environmentId} is not an environment of project ${input.projectId}`, 'UNKNOWN_ENVIRONMENT');
    } else if (!(await this.d.facts.projectExists(tenantId, input.projectId))) throw new PlatformError('NOT_FOUND', `project ${input.projectId} not found`);
    const tokenId = monitoringId('mit');
    const secret = randomBytes(32).toString('base64url');
    const token = `${TOKEN_KIND}.${b64u(tenantId)}.${tokenId}.${secret}`;
    const rec: IngestTokenRecord = {
      tokenId, tenantId, projectId: input.projectId, environmentId: input.environmentId ?? null, name: input.name, tokenHash: sha256hex(secret), tokenPrefix: `${TOKEN_KIND}…${tokenId.slice(-6)}`,
      createdBy: principalRef(by), createdAt: this.now(), lastUsedAt: null, revokedAt: null,
    };
    await this.tx(tenantId, (ctx) => this.d.store.insertToken(ctx, rec));
    return { token, ...publicToken(rec) };
  }
  async listIngestTokens(tenantId: string, projectId?: string) {
    return { items: (await this.tx(tenantId, (ctx) => this.d.store.listTokens(ctx, projectId))).map(publicToken), nextCursor: null as string | null };
  }
  async revokeIngestToken(tenantId: string, id: string) {
    return this.tx(tenantId, async (ctx) => {
      const t = await this.d.store.getToken(ctx, id);
      if (!t) throw new PlatformError('NOT_FOUND', `ingest token ${id} not found`);
      await this.d.store.revokeToken(ctx, id, this.now());
      return publicToken((await this.d.store.getToken(ctx, id))!);
    });
  }
  /** Verifies an ingest token (null when the string is not an ingest token at all; NEED_LOGIN when it is invalid / revoked). */
  async authenticateIngest(raw: string): Promise<{ tenantId: string; projectId: string; environmentId: string | null; tokenId: string } | null> {
    const p = parseIngestToken(raw);
    if (!p) return null;
    return this.tx(p.tenantId, async (ctx) => {
      const t = await this.d.store.getToken(ctx, p.tokenId);
      const a = Buffer.from(sha256hex(p.secret), 'hex'); const b = Buffer.from(t?.tokenHash ?? '', 'hex');
      if (!t || a.length !== b.length || !timingSafeEqual(a, b)) throw new PlatformError('NEED_LOGIN', 'invalid ingest token');
      if (t.revokedAt) throw new PlatformError('NEED_LOGIN', 'ingest token revoked');
      await this.d.store.touchToken(ctx, t.tokenId, this.now());
      return { tenantId: t.tenantId, projectId: t.projectId, environmentId: t.environmentId, tokenId: t.tokenId };
    });
  }

  /** Health poller entry (src/workers.ts HealthPollLoop): every tenant with monitored environments. */
  async pollAllTenants(): Promise<{ tenants: number; failed: string[] }> {
    const tenants = await this.d.facts.healthTenants();
    const failed: string[] = [];
    for (const t of tenants) { try { await this.pollHealth(t); } catch (e) { failed.push(t); this.d.logger?.warn('health poll failed for tenant', { tenantId: t, error: toPlatformError(e).message }); } }
    return { tenants: tenants.length, failed };
  }
}

const publicToken = (t: IngestTokenRecord) => ({
  tokenId: t.tokenId, projectId: t.projectId, environmentId: t.environmentId, name: t.name, tokenPrefix: t.tokenPrefix, createdBy: t.createdBy, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt, revokedAt: t.revokedAt,
});
const maxIso = (a: string, b: string) => (a >= b ? a : b);
