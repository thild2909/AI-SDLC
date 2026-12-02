/**
 * Autonomous incident recovery (SDLC stage 8): a typed, policy-gated automatic rollback of the release that the incident
 * RCA (rca.ts) links to with high confidence, followed by recovery verification and escalation.
 *
 *   gates (pure, `evaluateRemediationGates`) — per-environment opt-in (default OFF), incident active, severity ≥ minimum,
 *     RCA names a suspected release that is STILL current on the environment, confidence ≥ minimum, executable rollback
 *     plan, no active freeze window, per-environment rate limit, one automatic attempt per incident;
 *   PDP — the action is evaluated by the policy engine (TOOL_CALL `deploy.auto_rollback`, see
 *     policy/platform-rules.ts AutoRemediationPolicy); anything but `allow` blocks the automatic path;
 *   act — MonitoringService.rollback → DeploymentService.requestRollback (same path as the human "Roll back" button;
 *     the release workflow's rollback then triggers the SE0 deployment triage of triage.ts as usual), an audit event
 *     (`incident.auto_remediation_requested`), an incident timeline entry and an Inbox notification;
 *   verify (`assessRecovery`) — the rollback succeeded AND the incident's metrics are back to normal (incident mitigated /
 *     resolved, or every sample of its signals since the rollback finished is non-anomalous) before `verify_by`;
 *     otherwise the attempt is escalated to humans (Inbox + `incident.auto_remediation_escalated`).
 * Candidates that qualify but are blocked (freeze, rate limit, PDP) are recorded once and escalated, never retried
 * automatically. Settings + attempts live in monitoring.remediation_settings / monitoring.remediations (migration 0058 §2).
 */
import { ulid } from 'ulid';
import { z } from 'zod';
import { PlatformError, toPlatformError } from '../common/errors.js';
import type { Principal, TxContext } from '../common/tx.js';
import { iso, json, systemClock, type Clock } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import { DeployStore } from '../deployments/store.js';
import { freezeStatus } from '../deployments/rules.js';
import type { Protection } from '../deployments/types.js';
import type { EventSink } from '../events/sink.js';
import { principalRef } from '../inbox/inbox.service.js';
import { AUTO_ROLLBACK_CAPABILITY } from '../policy/platform-rules.js';
import type { MonitoringStore } from './store.js';
import { monitoringId } from './store.js';
import { Severity, type IncidentRecord, type IncidentStatus } from './types.js';

// ------------------------------------------------------------------ settings
export { AUTO_ROLLBACK_CAPABILITY };
export const REMEDIATION_ACTOR = 'system:auto-remediation';
export const REMEDIATION_PRINCIPAL: Principal = { id: REMEDIATION_ACTOR, kind: 'service', roles: ['service'] };

export interface RemediationSettings {
  environmentId: string; projectId: string; enabled: boolean; minConfidence: number; minSeverity: Severity;
  maxPerWindow: number; windowMinutes: number; verifyMinutes: number; revision: number; updatedBy: string | null; updatedAt: string | null;
}
/** Defaults of an environment without a settings row: disabled. */
export const DEFAULT_REMEDIATION = { enabled: false, minConfidence: 0.8, minSeverity: 'sev2' as Severity, maxPerWindow: 1, windowMinutes: 60, verifyMinutes: 15 } as const;
export const defaultSettings = (environmentId: string, projectId: string): RemediationSettings => ({ environmentId, projectId, ...DEFAULT_REMEDIATION, revision: 0, updatedBy: null, updatedAt: null });

const Id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/, 'invalid id');
export const UpdateRemediationSettingsInput = z.object({
  environmentId: Id,
  enabled: z.boolean(),
  minConfidence: z.number().min(0.5).max(1).default(DEFAULT_REMEDIATION.minConfidence),
  minSeverity: Severity.default(DEFAULT_REMEDIATION.minSeverity),
  maxPerWindow: z.number().int().min(1).max(10).default(DEFAULT_REMEDIATION.maxPerWindow),
  windowMinutes: z.number().int().min(5).max(1440).default(DEFAULT_REMEDIATION.windowMinutes),
  verifyMinutes: z.number().int().min(1).max(240).default(DEFAULT_REMEDIATION.verifyMinutes),
  /** Current revision (0 when the environment has no settings row yet). */
  expectedRevision: z.number().int().min(0),
});
export type UpdateRemediationSettingsInput = z.infer<typeof UpdateRemediationSettingsInput>;
export const RemediationSettingsQuery = z.object({ projectId: Id.optional() });
export const ListRemediationsQuery = z.object({ projectId: Id.optional(), environmentId: Id.optional(), incidentId: Id.optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

// ------------------------------------------------------------------ attempts
export const RemediationStatus = z.enum(['requested', 'recovered', 'escalated', 'failed', 'blocked']);
export type RemediationStatus = z.infer<typeof RemediationStatus>;
export interface RemediationRecord {
  remediationId: string; tenantId: string; projectId: string; environmentId: string; incidentId: string; releaseId: string;
  deploymentId: string | null; workflowId: string | null; status: RemediationStatus; confidence: number; severity: Severity;
  gates: GateResult[]; policyDecisionId: string | null; policyVerdict: string | null; reason: string; inboxItemId: string | null;
  requestedAt: string; verifyBy: string | null; finishedAt: string | null; revision: number;
}

// ------------------------------------------------------------------ gates (pure)
export type GateId = 'opted_in' | 'environment_live' | 'incident_active' | 'severity' | 'rca_release' | 'release_current' | 'confidence' | 'rollback_plan' | 'freeze' | 'rate_limit';
export interface GateResult { gate: GateId; passed: boolean; detail: string }
/** `skip`: not a candidate (silently left to humans); `block`: a candidate the automatic path must not touch (recorded + escalated); `act`: roll back. */
export type GateOutcome = 'skip' | 'block' | 'act';

export interface GateEnv { environmentId: string; name: string; kind: string; currentReleaseId: string | null; currentDeploymentId: string | null; protection: Pick<Protection, 'freezeWindows'>; archived: boolean }
export interface GateFacts {
  incident: Pick<IncidentRecord, 'incidentId' | 'status' | 'severity' | 'rca'>;
  settings: RemediationSettings | null;
  env: GateEnv | null;
  /** The current deployment of the environment has an executable rollback plan. */
  hasRollbackPlan: boolean;
  /** Automatic rollbacks (any status but `blocked`) on this environment inside the settings window. */
  recentAttempts: number;
  now: Date;
}

const SEV_RANK: Record<Severity, number> = { sev1: 1, sev2: 2, sev3: 3, sev4: 4 };
/** `a` is at least as severe as `min` (sev1 is the most severe). */
export const atLeastSeverity = (a: Severity, min: Severity) => SEV_RANK[a] <= SEV_RANK[min];
const ACTIVE: ReadonlySet<IncidentStatus> = new Set(['open', 'acknowledged']);
/** Gates whose failure only means "not a candidate"; the others (freeze, rate limit) block a qualifying candidate. */
const BLOCKING: ReadonlySet<GateId> = new Set(['freeze', 'rate_limit']);

export function evaluateRemediationGates(f: GateFacts): { outcome: GateOutcome; gates: GateResult[]; reasons: string[] } {
  const s = f.settings; const i = f.incident; const rca = i.rca; const env = f.env;
  const gates: GateResult[] = [];
  const add = (gate: GateId, passed: boolean, detail: string) => gates.push({ gate, passed, detail });
  add('opted_in', !!s?.enabled, s?.enabled ? 'automatic rollback enabled for this environment' : 'automatic rollback is not enabled for this environment (default off)');
  add('environment_live', !!env && !env.archived, env ? (env.archived ? `${env.name} is archived` : `${env.name} (${env.kind})`) : 'incident has no environment');
  add('incident_active', ACTIVE.has(i.status), `incident is ${i.status}`);
  const minSev = s?.minSeverity ?? DEFAULT_REMEDIATION.minSeverity;
  add('severity', atLeastSeverity(i.severity, minSev), `${i.severity} (minimum ${minSev})`);
  add('rca_release', !!rca?.suspectedReleaseId, rca?.suspectedReleaseId ? `RCA suspects release ${rca.suspectedReleaseId}` : 'RCA names no suspected release');
  add('release_current', !!rca?.suspectedReleaseId && !!env && env.currentReleaseId === rca.suspectedReleaseId,
    env?.currentReleaseId ? `${env.currentReleaseId} is current on ${env.name}` : 'no current release on the environment');
  const minConf = s?.minConfidence ?? DEFAULT_REMEDIATION.minConfidence;
  add('confidence', !!rca && rca.confidence >= minConf, `${Math.round((rca?.confidence ?? 0) * 100)}% (minimum ${Math.round(minConf * 100)}%)`);
  add('rollback_plan', f.hasRollbackPlan, f.hasRollbackPlan ? 'current deployment has an executable rollback plan' : 'current deployment has no executable rollback plan');
  const fz = env ? freezeStatus(env.protection, f.now) : { frozen: false, reasons: [] as string[] };
  add('freeze', !fz.frozen, fz.frozen ? `freeze window active (${fz.reasons.join('; ') || 'no reason'})` : 'no active freeze window');
  const max = s?.maxPerWindow ?? DEFAULT_REMEDIATION.maxPerWindow; const win = s?.windowMinutes ?? DEFAULT_REMEDIATION.windowMinutes;
  add('rate_limit', f.recentAttempts < max, `${f.recentAttempts} automatic rollback(s) in the last ${win} min (limit ${max})`);
  const failed = gates.filter((g) => !g.passed);
  const outcome: GateOutcome = !failed.length ? 'act' : failed.every((g) => BLOCKING.has(g.gate)) ? 'block' : 'skip';
  return { outcome, gates, reasons: failed.map((g) => `${g.gate}: ${g.detail}`) };
}

// ------------------------------------------------------------------ recovery (pure)
export interface RecoveryFacts {
  incidentStatus: IncidentStatus;
  rollback: { status: 'running' | 'succeeded' | 'failed'; finishedAt: string | null; error: string | null } | null;
  /** Samples of the incident's signals (same environment + signal name) observed after the rollback was requested. */
  samples: Array<{ anomalous: boolean; observedAt: string }>;
  verifyBy: string; now: Date;
}
export type RecoveryVerdict = { state: 'recovered' | 'pending' | 'failed'; reason: string };

export function assessRecovery(f: RecoveryFacts): RecoveryVerdict {
  const overdue = f.now.getTime() >= new Date(f.verifyBy).getTime();
  if (f.rollback?.status === 'failed') return { state: 'failed', reason: `rollback failed${f.rollback.error ? `: ${f.rollback.error}` : ''}` };
  if (f.rollback?.status !== 'succeeded') return overdue ? { state: 'failed', reason: `rollback did not finish before ${f.verifyBy}` } : { state: 'pending', reason: 'rollback in progress' };
  if (f.incidentStatus === 'mitigated' || f.incidentStatus === 'resolved') return { state: 'recovered', reason: `incident ${f.incidentStatus} after the rollback` };
  const after = f.rollback.finishedAt;
  const post = after ? f.samples.filter((s) => s.observedAt >= after) : [];
  if (post.length && !post.some((s) => s.anomalous)) return { state: 'recovered', reason: `${post.length} sample(s) since the rollback are back to normal` };
  if (post.some((s) => s.anomalous) && overdue) return { state: 'failed', reason: `metrics still anomalous ${post.filter((s) => s.anomalous).length} time(s) after the rollback` };
  return overdue ? { state: 'failed', reason: `no evidence of recovery before ${f.verifyBy}` } : { state: 'pending', reason: post.length ? 'metrics still anomalous; waiting for the verification window' : 'waiting for post-rollback samples' };
}

// ------------------------------------------------------------------ PDP
export interface PdpRequest {
  phase: 'TOOL_CALL'; tenantId: string; projectId: string; principal: string; sessionId: string; autonomy: 'L3'; capability: string; action: string; resource: string;
  sideEffectClass: 'SE2'; args: Record<string, unknown>;
}
export type PolicyDecider = (req: PdpRequest) => Promise<{ verdict: string; decision: { decisionId: string; reason?: string } }>;

/**
 * The PDP request of one automatic rollback. A rollback restores the previously verified release (reversible ⇒ SE2);
 * the environment opt-in is the human grant of autonomy L3 for this one action. `attrs` carry the gate facts so the
 * AutoRemediationPolicy re-checks them (defence in depth) and the decision log records why it was allowed.
 */
export function autoRollbackRequest(tenantId: string, i: IncidentRecord, env: GateEnv, gates: GateResult[], settings: RemediationSettings): PdpRequest {
  return {
    phase: 'TOOL_CALL', tenantId, projectId: i.projectId, principal: REMEDIATION_ACTOR, sessionId: `auto-remediation:${i.incidentId}`, autonomy: 'L3',
    capability: AUTO_ROLLBACK_CAPABILITY, action: AUTO_ROLLBACK_CAPABILITY, resource: `release:${i.rca?.suspectedReleaseId ?? ''}@${env.environmentId}`, sideEffectClass: 'SE2',
    args: {
      attrs: {
        optedIn: settings.enabled, allGatesPassed: gates.every((g) => g.passed), failedGates: gates.filter((g) => !g.passed).map((g) => g.gate),
        incidentId: i.incidentId, severity: i.severity, confidence: i.rca?.confidence ?? 0, minConfidence: settings.minConfidence,
        environmentId: env.environmentId, environmentKind: env.kind, releaseId: i.rca?.suspectedReleaseId ?? null,
      },
    },
  };
}

// ------------------------------------------------------------------ persistence
export interface RemediationStore {
  getSettings(ctx: TxContext, environmentId: string): Promise<RemediationSettings | null>;
  listSettings(ctx: TxContext, q: { projectId?: string; enabledOnly?: boolean }): Promise<RemediationSettings[]>;
  /** Upsert with optimistic revision (0 = insert). False when the row changed concurrently. */
  putSettings(ctx: TxContext, s: RemediationSettings, expectedRevision: number): Promise<boolean>;
  /** Inserts the attempt; false when the incident already has one (UNIQUE tenant + incident). */
  insert(ctx: TxContext, r: RemediationRecord): Promise<boolean>;
  update(ctx: TxContext, r: RemediationRecord, expectedRevision: number): Promise<boolean>;
  byIncident(ctx: TxContext, incidentId: string): Promise<RemediationRecord | null>;
  list(ctx: TxContext, q: { projectId?: string; environmentId?: string; incidentId?: string; status?: RemediationStatus; limit: number }): Promise<RemediationRecord[]>;
  countSince(ctx: TxContext, environmentId: string, since: string): Promise<number>;
}

type Row = Record<string, unknown>;
const toSettings = (r: Row): RemediationSettings => ({
  environmentId: String(r.environment_id), projectId: String(r.project_id), enabled: r.enabled === true, minConfidence: Number(r.min_confidence), minSeverity: r.min_severity as Severity,
  maxPerWindow: Number(r.max_per_window), windowMinutes: Number(r.window_minutes), verifyMinutes: Number(r.verify_minutes), revision: Number(r.revision),
  updatedBy: r.updated_by ? String(r.updated_by) : null, updatedAt: r.updated_at ? iso(r.updated_at) : null,
});
const optS = (v: unknown) => (v === null || v === undefined ? null : String(v));
const toRecord = (r: Row): RemediationRecord => ({
  remediationId: String(r.remediation_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), environmentId: String(r.environment_id), incidentId: String(r.incident_id),
  releaseId: String(r.release_id), deploymentId: optS(r.deployment_id), workflowId: optS(r.workflow_id), status: r.status as RemediationStatus, confidence: Number(r.confidence),
  severity: r.severity as Severity, gates: json<GateResult[]>(r.gates) ?? [], policyDecisionId: optS(r.policy_decision_id), policyVerdict: optS(r.policy_verdict), reason: String(r.reason ?? ''),
  inboxItemId: optS(r.inbox_item_id), requestedAt: iso(r.requested_at), verifyBy: r.verify_by ? iso(r.verify_by) : null, finishedAt: r.finished_at ? iso(r.finished_at) : null, revision: Number(r.revision),
});

/** monitoring.remediation_settings / monitoring.remediations under RLS (the ctx transaction of MonitoringStore.runInTx). */
export class PgRemediationStore implements RemediationStore {
  private q(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new Error('PgRemediationStore requires a database transaction'); return ctx.tx; }
  async getSettings(ctx: TxContext, environmentId: string) {
    const r = await this.q(ctx).query<Row>('SELECT * FROM monitoring.remediation_settings WHERE environment_id = $1', [environmentId]);
    return r.rows[0] ? toSettings(r.rows[0]) : null;
  }
  async listSettings(ctx: TxContext, q: { projectId?: string; enabledOnly?: boolean }) {
    const r = await this.q(ctx).query<Row>(`SELECT * FROM monitoring.remediation_settings WHERE ($1::text IS NULL OR project_id = $1) AND (NOT $2 OR enabled) ORDER BY environment_id`, [q.projectId ?? null, !!q.enabledOnly]);
    return r.rows.map(toSettings);
  }
  async putSettings(ctx: TxContext, s: RemediationSettings, expected: number) {
    const v = [ctx.tenantId, s.environmentId, s.projectId, s.enabled, s.minConfidence, s.minSeverity, s.maxPerWindow, s.windowMinutes, s.verifyMinutes, s.updatedBy, s.updatedAt];
    if (expected === 0) {
      const r = await this.q(ctx).query(`INSERT INTO monitoring.remediation_settings (tenant_id, environment_id, project_id, enabled, min_confidence, min_severity, max_per_window, window_minutes, verify_minutes, updated_by, updated_at, revision)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1) ON CONFLICT (tenant_id, environment_id) DO NOTHING`, v);
      return r.rowCount === 1;
    }
    const r = await this.q(ctx).query(`UPDATE monitoring.remediation_settings SET project_id = $3, enabled = $4, min_confidence = $5, min_severity = $6, max_per_window = $7, window_minutes = $8,
        verify_minutes = $9, updated_by = $10, updated_at = $11, revision = revision + 1 WHERE tenant_id = $1 AND environment_id = $2 AND revision = $12`, [...v, expected]);
    return r.rowCount === 1;
  }
  async insert(ctx: TxContext, x: RemediationRecord) {
    const r = await this.q(ctx).query(`INSERT INTO monitoring.remediations (remediation_id, tenant_id, project_id, environment_id, incident_id, release_id, deployment_id, workflow_id, status, confidence,
        severity, gates, policy_decision_id, policy_verdict, reason, inbox_item_id, requested_at, verify_by, finished_at, revision)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,1) ON CONFLICT (tenant_id, incident_id) DO NOTHING`,
    [x.remediationId, ctx.tenantId, x.projectId, x.environmentId, x.incidentId, x.releaseId, x.deploymentId, x.workflowId, x.status, x.confidence, x.severity, JSON.stringify(x.gates),
      x.policyDecisionId, x.policyVerdict, x.reason, x.inboxItemId, x.requestedAt, x.verifyBy, x.finishedAt]);
    return r.rowCount === 1;
  }
  async update(ctx: TxContext, x: RemediationRecord, expected: number) {
    const r = await this.q(ctx).query(`UPDATE monitoring.remediations SET deployment_id = $2, workflow_id = $3, status = $4, policy_decision_id = $5, policy_verdict = $6, reason = $7,
        inbox_item_id = $8, verify_by = $9, finished_at = $10, revision = revision + 1 WHERE remediation_id = $1 AND revision = $11`,
    [x.remediationId, x.deploymentId, x.workflowId, x.status, x.policyDecisionId, x.policyVerdict, x.reason, x.inboxItemId, x.verifyBy, x.finishedAt, expected]);
    return r.rowCount === 1;
  }
  async byIncident(ctx: TxContext, incidentId: string) {
    const r = await this.q(ctx).query<Row>('SELECT * FROM monitoring.remediations WHERE incident_id = $1', [incidentId]);
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }
  async list(ctx: TxContext, q: { projectId?: string; environmentId?: string; incidentId?: string; status?: RemediationStatus; limit: number }) {
    const r = await this.q(ctx).query<Row>(`SELECT * FROM monitoring.remediations WHERE ($1::text IS NULL OR project_id = $1) AND ($2::text IS NULL OR environment_id = $2)
        AND ($3::text IS NULL OR incident_id = $3) AND ($4::text IS NULL OR status = $4) ORDER BY requested_at DESC, remediation_id DESC LIMIT $5`,
    [q.projectId ?? null, q.environmentId ?? null, q.incidentId ?? null, q.status ?? null, q.limit]);
    return r.rows.map(toRecord);
  }
  async countSince(ctx: TxContext, environmentId: string, since: string) {
    const r = await this.q(ctx).query<{ n: string }>(`SELECT count(*) AS n FROM monitoring.remediations WHERE environment_id = $1 AND status <> 'blocked' AND requested_at >= $2`, [environmentId, since]);
    return Number(r.rows[0]?.n ?? 0);
  }
}

/** Unit-test twin with the same semantics (per-tenant rows, unique incident, optimistic revisions). */
export class InMemoryRemediationStore implements RemediationStore {
  settings = new Map<string, RemediationSettings & { tenantId: string }>();
  records: RemediationRecord[] = [];
  async getSettings(ctx: TxContext, environmentId: string) { const s = this.settings.get(`${ctx.tenantId}|${environmentId}`); if (!s) return null; const { tenantId: _t, ...rest } = s; return structuredClone(rest); }
  async listSettings(ctx: TxContext, q: { projectId?: string; enabledOnly?: boolean }) {
    return [...this.settings.values()].filter((s) => s.tenantId === ctx.tenantId && (!q.projectId || s.projectId === q.projectId) && (!q.enabledOnly || s.enabled))
      .map(({ tenantId: _t, ...rest }) => structuredClone(rest)).sort((a, b) => a.environmentId.localeCompare(b.environmentId));
  }
  async putSettings(ctx: TxContext, s: RemediationSettings, expected: number) {
    const k = `${ctx.tenantId}|${s.environmentId}`; const cur = this.settings.get(k);
    if ((cur?.revision ?? 0) !== expected) return false;
    this.settings.set(k, { ...structuredClone(s), tenantId: ctx.tenantId, revision: expected + 1 }); return true;
  }
  async insert(ctx: TxContext, r: RemediationRecord) {
    if (this.records.some((x) => x.tenantId === ctx.tenantId && x.incidentId === r.incidentId)) return false;
    this.records.push(structuredClone({ ...r, tenantId: ctx.tenantId, revision: 1 })); return true;
  }
  async update(ctx: TxContext, r: RemediationRecord, expected: number) {
    const i = this.records.findIndex((x) => x.tenantId === ctx.tenantId && x.remediationId === r.remediationId && x.revision === expected);
    if (i < 0) return false;
    this.records[i] = structuredClone({ ...r, tenantId: ctx.tenantId, revision: expected + 1 }); return true;
  }
  async byIncident(ctx: TxContext, incidentId: string) { const r = this.records.find((x) => x.tenantId === ctx.tenantId && x.incidentId === incidentId); return r ? structuredClone(r) : null; }
  async list(ctx: TxContext, q: { projectId?: string; environmentId?: string; incidentId?: string; status?: RemediationStatus; limit: number }) {
    return this.records.filter((x) => x.tenantId === ctx.tenantId && (!q.projectId || x.projectId === q.projectId) && (!q.environmentId || x.environmentId === q.environmentId)
      && (!q.incidentId || x.incidentId === q.incidentId) && (!q.status || x.status === q.status))
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)).slice(0, q.limit).map((x) => structuredClone(x));
  }
  async countSince(ctx: TxContext, environmentId: string, since: string) {
    return this.records.filter((x) => x.tenantId === ctx.tenantId && x.environmentId === environmentId && x.status !== 'blocked' && x.requestedAt >= since).length;
  }
}

// ------------------------------------------------------------------ facts port
export interface RemediationFacts {
  environment(tenantId: string, id: string): Promise<(GateEnv & { projectId: string }) | null>;
  environments(tenantId: string, projectId?: string): Promise<Array<GateEnv & { projectId: string }>>;
  /** Executable rollback plan of the environment's current deployment. */
  hasRollbackPlan(tenantId: string, deploymentId: string): Promise<boolean>;
  /** The rollback record of a rolled-back deployment (null = not started yet). */
  rollbackOf(tenantId: string, deploymentId: string): Promise<{ status: 'running' | 'succeeded' | 'failed'; finishedAt: string | null; error: string | null } | null>;
  /** Cross-tenant discovery (owner role): tenants with an enabled environment or an attempt awaiting verification. */
  tenants(): Promise<string[]>;
}

export const REMEDIATION_TENANTS_SQL = `SELECT tenant_id FROM monitoring.remediation_settings WHERE enabled
  UNION SELECT tenant_id FROM monitoring.remediations WHERE status = 'requested'`;

export class PgRemediationFacts implements RemediationFacts {
  private readonly store = new DeployStore();
  constructor(private readonly db: Db) {}
  private env(e: Awaited<ReturnType<DeployStore['getEnv']>>) {
    return e ? { environmentId: e.environmentId, projectId: e.projectId, name: e.name, kind: e.kind, currentReleaseId: e.currentReleaseId, currentDeploymentId: e.currentDeploymentId, protection: e.protection, archived: !!e.archivedAt } : null;
  }
  environment(tenantId: string, id: string) { return this.db.withTenant(tenantId, async (tx) => this.env(await this.store.getEnv(tx, id))); }
  environments(tenantId: string, projectId?: string) {
    return this.db.withTenant(tenantId, async (tx) => (await this.store.listEnvs(tx, projectId ? { projectId } : {})).map((e) => this.env(e)!));
  }
  hasRollbackPlan(tenantId: string, deploymentId: string) {
    return this.db.withTenant(tenantId, async (tx) => { const d = await this.store.getDeployment(tx, deploymentId); return !!d?.rollbackPlan && d.rollbackPlan.strategy !== 'none'; });
  }
  rollbackOf(tenantId: string, deploymentId: string) {
    return this.db.withTenant(tenantId, async (tx) => { const r = await this.store.rollbackOfDeployment(tx, deploymentId); return r ? { status: r.status, finishedAt: r.finishedAt, error: r.error } : null; });
  }
  tenants() { return this.db.system(async (tx) => (await tx.query<{ tenant_id: string }>(REMEDIATION_TENANTS_SQL)).rows.map((r) => r.tenant_id)); }
}

// ------------------------------------------------------------------ service
export interface RemediationInbox {
  escalate(tenantId: string, input: { requestedBy: string; projectId?: string; title?: string; escalation: unknown }): Promise<{ itemId: string }>;
}
/** MonitoringService.rollback (incident timeline + DeploymentService.requestRollback). */
export type IncidentRollback = (tenantId: string, by: Principal, incidentId: string, reason: string) => Promise<{ workflowId: string; deploymentId: string; releaseId: string }>;

export interface AutoRemediationDeps {
  store: RemediationStore; incidents: MonitoringStore; facts: RemediationFacts; events: EventSink; inbox: RemediationInbox;
  pdp: PolicyDecider; rollback: IncidentRollback; clock?: Clock; consoleUrl?: string;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void; info?(msg: string, data?: Record<string, unknown>): void };
}

export interface SweepOutcome { incidentId: string; outcome: 'requested' | 'blocked' | 'failed' | 'recovered' | 'escalated' | 'pending'; reason: string }

export class AutoRemediationService {
  private readonly clock: Clock;
  constructor(private readonly d: AutoRemediationDeps) { this.clock = d.clock ?? systemClock; }
  private now() { return this.clock.now(); }
  private tx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>) { return this.d.incidents.runInTx(tenantId, fn); }
  private emit(ctx: TxContext, eventType: string, projectId: string, payload: Record<string, unknown>, idempotencyKey?: string) {
    return this.d.events.emit({ eventType, tenantId: ctx.tenantId, actor: REMEDIATION_ACTOR, projectId, payload, ...(idempotencyKey ? { idempotencyKey } : {}) }, ctx);
  }
  private note(ctx: TxContext, incidentId: string, summary: string, detail: Record<string, unknown>) {
    return this.d.incidents.appendEvent(ctx, { eventId: monitoringId('iev'), tenantId: ctx.tenantId, incidentId, at: this.now().toISOString(), kind: 'note', actor: REMEDIATION_ACTOR, summary: summary.slice(0, 2000), detail });
  }
  private link(incidentId: string) { return `${(this.d.consoleUrl ?? '').replace(/\/+$/, '')}/monitoring/${incidentId}`; }

  // ---------------------------------------------------------------- settings (console / API)
  /** Every live environment (of a project) with its settings — defaults (disabled) when none were saved. */
  async listSettings(tenantId: string, projectId?: string): Promise<Array<RemediationSettings & { environmentName: string; environmentKind: string }>> {
    const envs = (await this.d.facts.environments(tenantId, projectId)).filter((e) => !e.archived);
    const saved = new Map((await this.tx(tenantId, (ctx) => this.d.store.listSettings(ctx, projectId ? { projectId } : {}))).map((s) => [s.environmentId, s]));
    return envs.map((e) => ({ ...(saved.get(e.environmentId) ?? defaultSettings(e.environmentId, e.projectId)), environmentName: e.name, environmentKind: e.kind }));
  }

  async updateSettings(tenantId: string, by: Principal, input: UpdateRemediationSettingsInput): Promise<RemediationSettings> {
    const env = await this.d.facts.environment(tenantId, input.environmentId);
    if (!env || env.archived) throw new PlatformError('NOT_FOUND', `environment ${input.environmentId} not found`);
    const actor = principalRef(by);
    return this.tx(tenantId, async (ctx) => {
      const next: RemediationSettings = {
        environmentId: env.environmentId, projectId: env.projectId, enabled: input.enabled, minConfidence: Math.round(input.minConfidence * 100) / 100, minSeverity: input.minSeverity,
        maxPerWindow: input.maxPerWindow, windowMinutes: input.windowMinutes, verifyMinutes: input.verifyMinutes, revision: input.expectedRevision + 1, updatedBy: actor, updatedAt: this.now().toISOString(),
      };
      if (!(await this.d.store.putSettings(ctx, next, input.expectedRevision))) throw new PlatformError('BUSY', `auto-remediation settings of ${env.name} changed (expected revision ${input.expectedRevision})`, 'CONFLICT');
      await this.emit(ctx, 'monitoring.auto_remediation_settings_updated', env.projectId, {
        environmentId: env.environmentId, environmentName: env.name, enabled: next.enabled, minConfidence: next.minConfidence, minSeverity: next.minSeverity,
        maxPerWindow: next.maxPerWindow, windowMinutes: next.windowMinutes, verifyMinutes: next.verifyMinutes, revision: next.revision,
      });
      return next;
    });
  }

  list(tenantId: string, q: z.infer<typeof ListRemediationsQuery>) {
    return this.tx(tenantId, (ctx) => this.d.store.list(ctx, { ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.environmentId ? { environmentId: q.environmentId } : {}), ...(q.incidentId ? { incidentId: q.incidentId } : {}), limit: q.limit ?? 50 }));
  }

  // ---------------------------------------------------------------- sweep
  /** Loop entry (src/workers.ts AutoRemediationLoop): every tenant with an enabled environment or a pending verification. */
  async sweepAll(): Promise<{ tenants: number; failed: string[] }> {
    const tenants = await this.d.facts.tenants();
    const failed: string[] = [];
    for (const t of tenants) { try { await this.sweep(t); } catch (e) { failed.push(t); this.d.logger?.warn('auto-remediation sweep failed for tenant', { tenantId: t, error: toPlatformError(e).message }); } }
    return { tenants: tenants.length, failed };
  }

  /** One tenant: verify pending attempts first, then evaluate the active incidents of opted-in environments. */
  async sweep(tenantId: string): Promise<SweepOutcome[]> {
    const out: SweepOutcome[] = [];
    const pending = await this.tx(tenantId, (ctx) => this.d.store.list(ctx, { status: 'requested', limit: 200 }));
    for (const r of pending) out.push(await this.verify(tenantId, r));
    const enabled = await this.tx(tenantId, (ctx) => this.d.store.listSettings(ctx, { enabledOnly: true }));
    for (const s of enabled) {
      const incidents = await this.tx(tenantId, (ctx) => this.d.incidents.listIncidents(ctx, { environmentId: s.environmentId, active: true }));
      for (const i of incidents) {
        if (i.status !== 'open' && i.status !== 'acknowledged') continue;
        const r = await this.consider(tenantId, i.incidentId).catch((e: unknown) => ({ incidentId: i.incidentId, outcome: 'failed' as const, reason: toPlatformError(e).message }));
        if (r) out.push(r);
      }
    }
    return out;
  }

  /** Evaluates one incident and acts when every gate and the PDP allow. Null = not a candidate (or already handled). */
  async consider(tenantId: string, incidentId: string): Promise<SweepOutcome | null> {
    const pre = await this.tx(tenantId, async (ctx) => ({ i: await this.d.incidents.getIncident(ctx, incidentId), prior: await this.d.store.byIncident(ctx, incidentId) }));
    const i = pre.i;
    if (!i || pre.prior || !i.environmentId) return null;
    const env = await this.d.facts.environment(tenantId, i.environmentId);
    if (!env) return null;
    const now = this.now();
    const { settings, recent } = await this.tx(tenantId, async (ctx) => {
      const settings = await this.d.store.getSettings(ctx, env.environmentId);
      const since = new Date(now.getTime() - (settings?.windowMinutes ?? DEFAULT_REMEDIATION.windowMinutes) * 60_000).toISOString();
      return { settings, recent: await this.d.store.countSince(ctx, env.environmentId, since) };
    });
    if (!settings?.enabled) return null;
    const hasRollbackPlan = env.currentDeploymentId ? await this.d.facts.hasRollbackPlan(tenantId, env.currentDeploymentId) : false;
    const g = evaluateRemediationGates({ incident: i, settings, env, hasRollbackPlan, recentAttempts: recent, now });
    if (g.outcome === 'skip') return null;
    const base: RemediationRecord = {
      remediationId: `rem_${ulid().toLowerCase()}`, tenantId, projectId: i.projectId, environmentId: env.environmentId, incidentId, releaseId: i.rca!.suspectedReleaseId!,
      deploymentId: env.currentDeploymentId, workflowId: null, status: 'blocked', confidence: i.rca!.confidence, severity: i.severity, gates: g.gates,
      policyDecisionId: null, policyVerdict: null, reason: '', inboxItemId: null, requestedAt: now.toISOString(), verifyBy: null, finishedAt: null, revision: 1,
    };
    if (g.outcome === 'block') return this.block(tenantId, i, env, { ...base, reason: g.reasons.join('; ') });

    // PDP: anything but allow blocks the automatic path (never falls back to acting)
    let verdict: string; let decisionId: string | null = null; let pdpReason = '';
    try {
      const ev = await this.d.pdp(autoRollbackRequest(tenantId, i, env, g.gates, settings));
      verdict = ev.verdict; decisionId = ev.decision.decisionId; pdpReason = ev.decision.reason ?? '';
    } catch (e) { verdict = 'deny'; pdpReason = `policy evaluation failed: ${toPlatformError(e).message}`; }
    if (verdict !== 'allow') return this.block(tenantId, i, env, { ...base, policyDecisionId: decisionId, policyVerdict: verdict, reason: `policy ${verdict}${pdpReason ? `: ${pdpReason}` : ''}` });

    // claim first (UNIQUE per incident) so replicas / retries never roll back twice
    const verifyBy = new Date(now.getTime() + settings.verifyMinutes * 60_000).toISOString();
    const claim: RemediationRecord = { ...base, status: 'requested', policyDecisionId: decisionId, policyVerdict: verdict, verifyBy, reason: `RCA ${Math.round(base.confidence * 100)}% → release ${base.releaseId}` };
    if (!(await this.tx(tenantId, (ctx) => this.d.store.insert(ctx, claim)))) return null;
    const reason = `automatic rollback: incident ${i.incidentId} (${i.severity}) linked to release ${claim.releaseId} with ${Math.round(claim.confidence * 100)}% confidence`;
    try {
      const res = await this.d.rollback(tenantId, REMEDIATION_PRINCIPAL, incidentId, reason);
      const item = await this.d.inbox.escalate(tenantId, {
        requestedBy: REMEDIATION_ACTOR, projectId: i.projectId, title: `Automatic rollback on ${env.name}: ${i.title}`.slice(0, 300),
        escalation: {
          reason: `${reason}. Recovery is verified until ${verifyBy}; you will be asked to act if it does not recover.`, source: 'other', origin: 'platform',
          options: [{ id: 'acknowledge', label: 'Acknowledge' }, { id: 'investigate', label: 'Investigate manually' }], recommendedOptionId: 'acknowledge',
          diagnosis: { kind: 'auto_remediation', phase: 'requested', incidentId, environmentId: env.environmentId, releaseId: claim.releaseId, deploymentId: res.deploymentId, workflowId: res.workflowId,
            confidence: claim.confidence, severity: i.severity, gates: g.gates, policyDecisionId: decisionId, link: this.link(incidentId) },
        },
      }).catch((e: unknown) => { this.d.logger?.warn('auto-remediation inbox notification failed', { tenantId, incidentId, error: toPlatformError(e).message }); return null; });
      await this.tx(tenantId, async (ctx) => {
        const cur = (await this.d.store.byIncident(ctx, incidentId))!;
        await this.d.store.update(ctx, { ...cur, deploymentId: res.deploymentId, workflowId: res.workflowId, inboxItemId: item?.itemId ?? null }, cur.revision);
        await this.emit(ctx, 'incident.auto_remediation_requested', i.projectId, {
          remediationId: claim.remediationId, incidentId, environmentId: env.environmentId, releaseId: claim.releaseId, deploymentId: res.deploymentId, workflowId: res.workflowId,
          confidence: claim.confidence, severity: i.severity, gates: g.gates, policyDecisionId: decisionId, verifyBy, inboxItemId: item?.itemId ?? null,
        }, `incident.auto_remediation_requested:${claim.remediationId}`);
      });
      this.d.logger?.info?.('automatic rollback requested', { tenantId, incidentId, releaseId: claim.releaseId, workflowId: res.workflowId });
      return { incidentId, outcome: 'requested', reason };
    } catch (e) {
      const msg = toPlatformError(e).message;
      const item = await this.escalateHuman(tenantId, i, env.name, `automatic rollback of ${claim.releaseId} could not be requested: ${msg}`, 'request_failed').catch(() => null);
      await this.tx(tenantId, async (ctx) => {
        const cur = (await this.d.store.byIncident(ctx, incidentId))!;
        await this.d.store.update(ctx, { ...cur, status: 'failed', reason: msg.slice(0, 2000), inboxItemId: item?.itemId ?? null, finishedAt: this.now().toISOString() }, cur.revision);
        await this.note(ctx, incidentId, `automatic rollback failed to start: ${msg}`, { remediationId: claim.remediationId });
        await this.emit(ctx, 'incident.auto_remediation_failed', i.projectId, { remediationId: claim.remediationId, incidentId, releaseId: claim.releaseId, error: msg.slice(0, 2000), inboxItemId: item?.itemId ?? null });
      });
      return { incidentId, outcome: 'failed', reason: msg };
    }
  }

  private async block(tenantId: string, i: IncidentRecord, env: GateEnv, rec: RemediationRecord): Promise<SweepOutcome | null> {
    if (!(await this.tx(tenantId, (ctx) => this.d.store.insert(ctx, { ...rec, finishedAt: rec.requestedAt })))) return null;
    const item = await this.escalateHuman(tenantId, i, env.name, `automatic rollback of ${rec.releaseId} was blocked: ${rec.reason}`, 'blocked').catch(() => null);
    await this.tx(tenantId, async (ctx) => {
      const cur = (await this.d.store.byIncident(ctx, i.incidentId))!;
      if (item) await this.d.store.update(ctx, { ...cur, inboxItemId: item.itemId }, cur.revision);
      await this.note(ctx, i.incidentId, `automatic rollback blocked: ${rec.reason}`, { remediationId: rec.remediationId, gates: rec.gates, policyVerdict: rec.policyVerdict });
      await this.emit(ctx, 'incident.auto_remediation_blocked', i.projectId, {
        remediationId: rec.remediationId, incidentId: i.incidentId, environmentId: env.environmentId, releaseId: rec.releaseId, reason: rec.reason, gates: rec.gates,
        policyDecisionId: rec.policyDecisionId, policyVerdict: rec.policyVerdict, inboxItemId: item?.itemId ?? null,
      }, `incident.auto_remediation_blocked:${rec.remediationId}`);
    });
    return { incidentId: i.incidentId, outcome: 'blocked', reason: rec.reason };
  }

  private escalateHuman(tenantId: string, i: IncidentRecord, envName: string, reason: string, phase: 'blocked' | 'request_failed' | 'not_recovered') {
    return this.d.inbox.escalate(tenantId, {
      requestedBy: REMEDIATION_ACTOR, projectId: i.projectId, title: `Incident needs a human on ${envName}: ${i.title}`.slice(0, 300),
      escalation: {
        reason: reason.slice(0, 2000), source: phase === 'blocked' ? 'policy' : 'failure', origin: 'platform',
        options: [{ id: 'rollback', label: 'Roll back manually' }, { id: 'fix_forward', label: 'Fix forward with a new release' }, { id: 'investigate', label: 'Investigate manually' }],
        recommendedOptionId: 'investigate',
        diagnosis: { kind: 'auto_remediation', phase, incidentId: i.incidentId, environmentId: i.environmentId, severity: i.severity, rca: i.rca ? { suspectedReleaseId: i.rca.suspectedReleaseId, confidence: i.rca.confidence, suspectedCause: i.rca.suspectedCause } : null, link: this.link(i.incidentId) },
      },
    });
  }

  /** Verifies one requested attempt: recovered → closed; failed / overdue → escalated to humans. */
  async verify(tenantId: string, r: RemediationRecord): Promise<SweepOutcome> {
    const i = await this.tx(tenantId, (ctx) => this.d.incidents.getIncident(ctx, r.incidentId));
    if (!i) return { incidentId: r.incidentId, outcome: 'pending', reason: 'incident not found' };
    const rollback = r.deploymentId ? await this.d.facts.rollbackOf(tenantId, r.deploymentId) : null;
    const signalNames = new Set((await this.tx(tenantId, (ctx) => this.d.incidents.listSignals(ctx, { incidentId: r.incidentId, limit: 50 }))).map((s) => s.name));
    const samples: Array<{ anomalous: boolean; observedAt: string }> = [];
    for (const name of signalNames) {
      const xs = await this.tx(tenantId, (ctx) => this.d.incidents.listSignals(ctx, { environmentId: r.environmentId, name, limit: 50 }));
      for (const s of xs) if (s.observedAt >= r.requestedAt) samples.push({ anomalous: s.anomalous, observedAt: s.observedAt });
    }
    const v = assessRecovery({ incidentStatus: i.status, rollback, samples, verifyBy: r.verifyBy ?? r.requestedAt, now: this.now() });
    if (v.state === 'pending') return { incidentId: r.incidentId, outcome: 'pending', reason: v.reason };
    const at = this.now().toISOString();
    if (v.state === 'recovered') {
      await this.tx(tenantId, async (ctx) => {
        const cur = await this.d.store.byIncident(ctx, r.incidentId);
        if (!cur || cur.status !== 'requested' || !(await this.d.store.update(ctx, { ...cur, status: 'recovered', reason: v.reason, finishedAt: at }, cur.revision))) return;
        await this.note(ctx, r.incidentId, `automatic rollback verified: ${v.reason}`, { remediationId: r.remediationId });
        await this.emit(ctx, 'incident.auto_remediation_recovered', r.projectId, { remediationId: r.remediationId, incidentId: r.incidentId, releaseId: r.releaseId, reason: v.reason }, `incident.auto_remediation_recovered:${r.remediationId}`);
      });
      return { incidentId: r.incidentId, outcome: 'recovered', reason: v.reason };
    }
    const env = await this.d.facts.environment(tenantId, r.environmentId);
    const item = await this.escalateHuman(tenantId, i, env?.name ?? r.environmentId, `automatic rollback of ${r.releaseId} did not recover the incident: ${v.reason}`, 'not_recovered').catch((e: unknown) => {
      this.d.logger?.warn('auto-remediation escalation failed', { tenantId, incidentId: r.incidentId, error: toPlatformError(e).message }); return null;
    });
    await this.tx(tenantId, async (ctx) => {
      const cur = await this.d.store.byIncident(ctx, r.incidentId);
      if (!cur || cur.status !== 'requested' || !(await this.d.store.update(ctx, { ...cur, status: 'escalated', reason: v.reason, finishedAt: at, inboxItemId: item?.itemId ?? cur.inboxItemId }, cur.revision))) return;
      await this.note(ctx, r.incidentId, `automatic rollback did not recover the incident (${v.reason}); escalated to humans`, { remediationId: r.remediationId, inboxItemId: item?.itemId ?? null });
      await this.emit(ctx, 'incident.auto_remediation_escalated', r.projectId, { remediationId: r.remediationId, incidentId: r.incidentId, releaseId: r.releaseId, reason: v.reason, inboxItemId: item?.itemId ?? null },
        `incident.auto_remediation_escalated:${r.remediationId}`);
    });
    return { incidentId: r.incidentId, outcome: 'escalated', reason: v.reason };
  }
}
