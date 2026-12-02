/**
 * Deployment triage hook (docs/architecture/11 §14.6): when a release run fails (verification / deploy) or a rollback
 * finishes, the platform asks the AI service's SE0 triage agent (`POST /v1/ops/triage`, msn_ai.ops) for ranked,
 * evidence-grounded root-cause hypotheses + a recommended action (rollback | hold | fix_forward | escalate) and stores
 * the report as an Inbox escalation (diagnosis = the report) for the release's approvers.
 *
 * Proposal only: nothing here rolls back, pauses or changes a release. The escalation carries no work item / task, so
 * resolving it never signals a workflow; humans act through the deployment UI. Best effort: any failure (AI service
 * down, timeout, bad answer) is logged and swallowed — a failed triage never changes the deployment outcome.
 *
 * Config (module-local, zod):
 *   MSN_OPS_TRIAGE_URL         AI service HTTP base URL (default http://localhost:8090 in local/dev; empty = off)
 *   MSN_OPS_TRIAGE_TOKEN       bearer (default MSN_SERVICE_TOKEN; sent with x-msn-tenant)
 *   MSN_OPS_TRIAGE_TIMEOUT_MS  call deadline (default 60000)
 */
import { z } from 'zod';
import type { DeploymentRecord, EnvironmentRecord, LogLine, ReleaseItemRecord, ReleaseRecord, RollbackPlan } from './types.js';

export type TriageTrigger = 'verify_failed' | 'deploy_failed' | 'rollback_completed' | 'rollback_failed';
export type TriageAction = 'rollback' | 'hold' | 'fix_forward' | 'escalate';

/** Change set of a release work item (review.change_sets; monitoring/facts.ts PgDeployFacts.changes). */
export interface TriageChange { changeSetId: string; workItemId: string; title: string; headCommit: string | null; files: string[] }

export interface TriageFacts {
  trigger: TriageTrigger; reason: string;
  release: ReleaseRecord; deployment: DeploymentRecord; env: EnvironmentRecord; items: ReleaseItemRecord[];
  changes: TriageChange[]; logs: LogLine[];
  rollback?: { status: string; plan: RollbackPlan | null };
}

export interface TriageHypothesis { id: string; title: string; category: string; confidence: number; evidenceRefs: string[]; suspectedChangeRef: string; suspectedWorkItemId: string }
export interface TriageReport {
  reportId: string; trigger: TriageTrigger; recommendedAction: TriageAction; actionRationale: string; allowedActions: TriageAction[];
  hypotheses: TriageHypothesis[]; suspectedChangeRef: string; suspectedWorkItemId: string; suspectedCommit: string; decidedBy: 'rule' | 'model'; summary: string;
  notes: string[]; grounding: { claimsChecked: number; claimsDropped: number; hypothesesDropped: number };
}

export interface DeploymentTriageClient {
  /** null = not configured. */
  readonly url: string | null;
  triage(tenantId: string, req: Record<string, unknown>): Promise<TriageReport>;
}

const MAX_LOG_LINES = 300;
const VERIFY_KINDS = ['smoke', 'canary', 'telemetry'] as const;
const PRODUCTION_KINDS: ReadonlySet<string> = new Set(['production', 'prod']);

/** Pure: the AI service request (camelCase TriageRequest of msn_ai.ops.models). Logs are newest-last, stderr/system first. */
export function buildTriageRequest(f: TriageFacts): Record<string, unknown> {
  const d = f.deployment; const r = f.release; const env = f.env;
  const tier = new Map(f.items.map((i) => [i.workItemId, i.riskTier]));
  const verify: Array<{ kind: string; passed: boolean; notRun?: boolean; summary: string; observations: Record<string, unknown> }> = Object.entries(d.verification ?? {})
    .map(([kind, v]) => ({ kind, passed: !!v.passed, summary: String(v.summary ?? '').slice(0, 4000), observations: { evidenceId: v.evidenceId, method: v.method } }));
  // kinds the run never reached are reported as not run (never a pass)
  if (f.trigger === 'verify_failed') for (const k of VERIFY_KINDS) if (!verify.some((v) => v.kind === k)) verify.push({ kind: k, passed: false, notRun: true, summary: 'no result recorded for this run', observations: {} });
  const unhealthy = /never became healthy/i.test([f.reason, ...verify.map((v) => v.summary)].join(' '));
  const withChange = new Set(f.changes.map((c) => c.workItemId));
  const changes = [
    ...f.changes.map((c) => ({ ref: c.changeSetId, workItemId: c.workItemId, title: c.title, riskTier: tier.get(c.workItemId) ?? '', headCommit: c.headCommit ?? '', files: c.files.slice(0, 500) })),
    ...f.items.filter((i) => !withChange.has(i.workItemId)).map((i) => ({ ref: i.workItemId, workItemId: i.workItemId, title: i.title, riskTier: i.riskTier, files: [] as string[] })),
  ].slice(0, 100);
  const logs = f.logs.slice(-MAX_LOG_LINES).map((l) => ({ line: l.line.slice(0, 4000), at: l.at, stream: l.stream, source: `deploy:${d.deploymentId}` }));
  const plan = f.rollback?.plan ?? d.rollbackPlan;
  return {
    trigger: f.trigger, releaseId: r.releaseId, deploymentId: d.deploymentId, projectId: r.projectId, version: r.version,
    environment: env.name, environmentKind: env.kind, production: PRODUCTION_KINDS.has(env.kind), reason: f.reason.slice(0, 4000),
    ...(unhealthy ? { healthy: false } : {}),
    verify, metrics: [], changes, logs,
    rollback: { available: !!plan && plan.strategy !== 'none', strategy: plan?.strategy ?? '', toVersion: plan?.toVersion ?? '', status: f.rollback?.status ?? '' },
  };
}

const LABELS: Record<Exclude<TriageAction, 'escalate'>, string> = { rollback: 'Roll back to the previous release', hold: 'Hold releases to this environment', fix_forward: 'Fix forward with a new release' };

/** Pure: Inbox escalation payload for a report (options = allowed actions; `investigate` stands for escalate). */
export function escalationFor(f: TriageFacts, rep: TriageReport) {
  const options = [
    ...rep.allowedActions.filter((a): a is Exclude<TriageAction, 'escalate'> => a !== 'escalate').map((id) => ({ id, label: LABELS[id] })),
    { id: 'investigate', label: 'Investigate manually' },
  ];
  const recommended = rep.recommendedAction === 'escalate' ? 'investigate' : rep.recommendedAction;
  const top = rep.hypotheses[0];
  return {
    title: `Triage ${f.release.version} on ${f.env.name}: ${rep.recommendedAction.replace('_', ' ')}`.slice(0, 300),
    escalation: {
      reason: (rep.summary || `${f.trigger}: ${f.reason}`).slice(0, 2000), source: 'failure' as const, origin: 'platform' as const,
      options, ...(options.some((o) => o.id === recommended) ? { recommendedOptionId: recommended } : {}),
      diagnosis: {
        kind: 'deployment_triage', agent: 'monitoring', sideEffects: 'none', trigger: f.trigger, releaseId: f.release.releaseId, deploymentId: f.deployment.deploymentId,
        environmentId: f.env.environmentId, reportId: rep.reportId, recommendedAction: rep.recommendedAction, actionRationale: rep.actionRationale, decidedBy: rep.decidedBy,
        suspectedChangeRef: rep.suspectedChangeRef, suspectedWorkItemId: rep.suspectedWorkItemId, suspectedCommit: rep.suspectedCommit,
        topHypothesis: top ? { title: top.title, category: top.category, confidence: top.confidence } : null,
        report: rep,
      },
    },
  };
}

export interface TriageInbox {
  escalate(tenantId: string, input: { requestedBy: string; projectId?: string; title?: string; escalation: unknown }): Promise<{ itemId: string }>;
}

export interface TriageOutcome { report: TriageReport; inboxItemId: string }

/** Runs one triage and stores it. Never throws (returns null on any failure). */
export class DeploymentTriage {
  constructor(private readonly d: { client: DeploymentTriageClient; inbox: TriageInbox; logger?: { warn(msg: string, data?: Record<string, unknown>): void } }) {}
  get enabled() { return !!this.d.client.url; }

  async run(tenantId: string, f: TriageFacts): Promise<TriageOutcome | null> {
    if (!this.enabled) return null;
    try {
      const report = await this.d.client.triage(tenantId, buildTriageRequest(f));
      if (!report || !Array.isArray(report.hypotheses) || !report.recommendedAction) throw new Error('triage returned no report');
      const e = escalationFor(f, report);
      const item = await this.d.inbox.escalate(tenantId, { requestedBy: 'system:deployments', projectId: f.release.projectId, title: e.title, escalation: e.escalation });
      return { report, inboxItemId: item.itemId };
    } catch (err) {
      this.d.logger?.warn('deployment triage failed', { tenantId, deploymentId: f.deployment.deploymentId, trigger: f.trigger, error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }
}

export class HttpDeploymentTriageClient implements DeploymentTriageClient {
  constructor(readonly url: string | null, private readonly token: string | undefined, private readonly timeoutMs: number, private readonly fetchImpl: typeof fetch = fetch) {}
  async triage(tenantId: string, req: Record<string, unknown>): Promise<TriageReport> {
    if (!this.url) throw new Error('triage not configured (MSN_OPS_TRIAGE_URL is empty)');
    if (!this.token) throw new Error('triage token not configured (MSN_OPS_TRIAGE_TOKEN / MSN_SERVICE_TOKEN)');
    const r = await this.fetchImpl(`${this.url.replace(/\/+$/, '')}/v1/ops/triage`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, 'x-msn-tenant': tenantId },
      body: JSON.stringify(req), signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = (await r.json().catch(() => null)) as TriageReport | null;
    if (!r.ok || !body) throw new Error(`AI service triage answered HTTP ${r.status}`);
    return body;
  }
}

/** Test double: records requests, answers with `report` or throws `fail`. */
export class FakeDeploymentTriageClient implements DeploymentTriageClient {
  readonly calls: Array<{ tenantId: string; req: Record<string, unknown> }> = [];
  fail: Error | null = null;
  report: Partial<TriageReport> = {};
  constructor(readonly url: string | null = 'http://fake-ai') {}
  async triage(tenantId: string, req: Record<string, unknown>): Promise<TriageReport> {
    this.calls.push({ tenantId, req });
    if (this.fail) throw this.fail;
    return {
      reportId: 'TRI-fake', trigger: req.trigger as TriageTrigger, recommendedAction: 'hold', actionRationale: 'fake', allowedActions: ['hold', 'fix_forward', 'escalate'],
      hypotheses: [{ id: 'H-1', title: 'Fake hypothesis', category: 'unknown', confidence: 0.2, evidenceRefs: ['reason'], suspectedChangeRef: '', suspectedWorkItemId: '' }],
      suspectedChangeRef: '', suspectedWorkItemId: '', suspectedCommit: '', decidedBy: 'rule', summary: 'fake summary', notes: [], grounding: { claimsChecked: 1, claimsDropped: 0, hypothesesDropped: 0 },
      ...this.report,
    };
  }
}

const Schema = z.object({
  MSN_OPS_TRIAGE_URL: z.string().url().or(z.literal('')).optional(),
  MSN_OPS_TRIAGE_TOKEN: z.string().optional(),
  MSN_SERVICE_TOKEN: z.string().optional(),
  MSN_OPS_TRIAGE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
});
export interface TriageConfig { url: string | null; token: string | undefined; timeoutMs: number }

export function loadTriageConfig(msnEnv: string, env: Record<string, string | undefined> = process.env): TriageConfig {
  const r = Schema.safeParse(env);
  if (!r.success) throw new Error(`invalid triage configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const c = r.data;
  const devLike = msnEnv === 'local' || msnEnv === 'dev';
  const url = c.MSN_OPS_TRIAGE_URL === undefined ? (devLike ? 'http://localhost:8090' : null) : c.MSN_OPS_TRIAGE_URL || null;
  return { url, token: c.MSN_OPS_TRIAGE_TOKEN || c.MSN_SERVICE_TOKEN || undefined, timeoutMs: c.MSN_OPS_TRIAGE_TIMEOUT_MS };
}
