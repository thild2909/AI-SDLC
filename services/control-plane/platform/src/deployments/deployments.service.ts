/**
 * DeploymentService — release management (environments, releases, deployments, rollbacks).
 *  - Humans (REST/tRPC): environments CRUD, releases from releasable work items, submit to an environment, approve via
 *    the Inbox (2-person rule), cancel, manual rollback with the recorded plan, history + logs, environment board.
 *  - The Go ReleaseWorkflow (gRPC ReleaseService): pre-checks + plan, state transitions, approval request with a risk
 *    summary, deployment logs, production evidence (bound to the work items: G5 smoke / G6 production proof),
 *    rollback records, and the releasing → done fallback for work items whose lifecycle workflow is gone.
 * Every state change emits a hash-chained event in the same transaction (outbox pattern).
 */
import { buildReleaseNotes, resultArtifacts, type ReleaseNoteItem } from './release-notes.js';
import { RiskTier, type Gate, type GateResult } from '../common/contracts.js';
import { PlatformError, toPlatformError } from '../common/errors.js';
import type { Principal, TxContext } from '../common/tx.js';
import { paginate, systemClock, type Clock } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import type { EventSink } from '../events/sink.js';
import { TargetKind, qualifyAc } from '../evidence/core.js';
import type { EvidenceContextResolver, EvidenceService } from '../evidence/evidence.service.js';
import { principalRef, type InboxService } from '../inbox/inbox.service.js';
import type { ApprovalRow } from '../inbox/types.js';
import type { LifecycleService } from '../lifecycle/lifecycle.service.js';
import type { ProjectService } from '../work/projects.service.js';
import type { WorkItemService } from '../work/work-items.service.js';
import type { WorkflowService } from '../work/workflows.service.js';
import { assertSupportedSchema, validateJson } from './json-schema.js';
import { releaseWorkflowId, type ReleaseOrchestratorClient } from './orchestrator.client.js';
import {
  DEFAULT_COST_POLICY, IN_FLIGHT, RELEASABLE_WORK_ITEM_STATUSES, SUBMITTABLE, canTransitionRelease, costGuardrail, deploySideEffect, evidenceMethod, freezeStatus, isProduction, maxTier, readiness,
  releaseGates, requiredApprovalsWithCost, riskSummary, rollbackPlan, sanitizeLogLine, type ItemFacts,
} from './rules.js';
import { DeployStore, deployId } from './store.js';
import type { DeploymentTriage, TriageChange, TriageTrigger } from './triage.js';
import type { ImpactPort } from '../impact/impact.service.js';
import { packageImpact, reportDigest, type BlastRadius, type ImpactReport } from '../impact/model.js';
import type {
  CostGuardrail, CostPolicyRecord, CreateEnvironmentInput, CreateReleaseInput, DeploymentRecord, EnvironmentRecord, LogLine, ProductionEvidenceKind, ReleaseRecord, ReleaseStatus, RollbackPlan,
  SetCostPolicyInput, UpdateEnvironmentInput, UpdateReleaseInput,
} from './types.js';

export interface DeploymentDeps {
  db: Db; events: EventSink; projects: ProjectService; workItems: WorkItemService; workflows: WorkflowService; evidence: EvidenceService; inbox: InboxService;
  lifecycle: LifecycleService; orchestrator: ReleaseOrchestratorClient; contexts?: EvidenceContextResolver; clock?: Clock;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
  /** SE0 triage of failed runs / rollbacks (triage.ts): proposal stored as an Inbox escalation; `await` in tests. */
  triage?: { agent: DeploymentTriage; changes?: (tenantId: string, workItemIds: string[]) => Promise<TriageChange[]>; mode?: 'await' | 'background' };
  /** Change impact from the Knowledge Graph (src/impact) for the approval package; absent / no graph data ⇒ risk-tier heuristic. */
  impact?: ImpactPort;
}

const ACTIVE_DEPLOYMENT: ReadonlySet<string> = new Set(['pending', 'awaiting_approval', 'running', 'verifying']);
const RUN_TRANSITIONS: ReadonlySet<ReleaseStatus> = new Set(['approved', 'rejected', 'cancelled', 'deploying', 'verifying', 'released', 'failed']);
const SYSTEM_ACTOR = 'system:deployments';
const SYSTEM_LOG_SEQ_BASE = 9_000_000_000;

export interface RunPlan {
  releaseId: string; version: string; projectId: string; deploymentId: string; environmentId: string; environmentName: string; environmentKind: string; production: boolean;
  maxTier: string; driver: string; targetConfig: Record<string, unknown>; artifacts: { name: string; digest: string }[];
  workItems: Array<{ workItemId: string; title: string; tier: string; status: string; gatesPassed: boolean; reasons: string[] }>;
  rollbackPlan: RollbackPlan; requiredApprovals: number; ready: boolean; blockers: string[]; frozenUntil: string | null; releaseStatus: string; deploymentStatus: string;
  cost: CostGuardrail | null;
}

export type ReleasedListener = (tenantId: string, e: { releaseId: string; deploymentId: string; environmentId: string; actor: string }) => Promise<unknown>;

export class DeploymentService {
  private readonly store = new DeployStore();
  private readonly clock: Clock;
  private readonly releasedListeners: ReleasedListener[] = [];
  constructor(private readonly d: DeploymentDeps) { this.clock = d.clock ?? systemClock; }
  /** Called after a run moved its release to `released` (after commit; e.g. the release baseline of src/versions). */
  addReleasedListener(fn: ReleasedListener): void { this.releasedListeners.push(fn); }
  private now() { return this.clock.now().toISOString(); }
  private tx<T>(tenantId: string, fn: (tx: SqlExecutor, ctx: TxContext) => Promise<T>): Promise<T> { return this.d.db.withTenant(tenantId, (tx) => fn(tx, { tenantId, tx })); }
  private emit(ctx: TxContext, eventType: string, actor: string, payload: Record<string, unknown>, extra: { projectId?: string; idempotencyKey?: string } = {}) {
    return this.d.events.emit({ eventType, tenantId: ctx.tenantId, actor, payload, ...(extra.projectId ? { projectId: extra.projectId } : {}), ...(extra.idempotencyKey ? { idempotencyKey: extra.idempotencyKey } : {}) }, ctx);
  }

  // ================================================================== target schemas / validation
  targetSchemas(tenantId: string) { return this.tx(tenantId, (tx) => this.store.schemas(tx)); }
  private async validateTarget(tx: SqlExecutor, driver: string, config: Record<string, unknown>) {
    const s = (await this.store.schemas(tx)).find((x) => x.driver === driver);
    if (!s) throw new PlatformError('BAD_INPUT', `unknown deployment driver '${driver}'`, 'UNKNOWN_DRIVER');
    try { assertSupportedSchema(s.jsonSchema); } catch (e) { throw new PlatformError('INTERNAL', `target schema of ${driver} is invalid: ${(e as Error).message}`); }
    const errors = validateJson(s.jsonSchema, config);
    if (errors.length) throw new PlatformError('BAD_INPUT', `invalid ${driver} target configuration: ${errors.join('; ')}`, 'INVALID_TARGET_CONFIG', errors);
  }

  // ================================================================== environments
  listEnvironments(tenantId: string, projectId?: string) { return this.tx(tenantId, (tx) => this.store.listEnvs(tx, projectId ? { projectId } : {})); }
  async getEnvironment(tenantId: string, id: string) {
    const env = await this.tx(tenantId, (tx) => this.store.getEnv(tx, id));
    if (!env) throw new PlatformError('NOT_FOUND', `environment ${id} not found`);
    return env;
  }

  async createEnvironment(tenantId: string, actor: string, input: CreateEnvironmentInput): Promise<EnvironmentRecord> {
    await this.d.projects.require(tenantId, input.projectId);
    return this.tx(tenantId, async (tx, ctx) => {
      await this.validateTarget(tx, input.driver, input.targetConfig);
      const envs = await this.store.listEnvs(tx, { projectId: input.projectId });
      if (envs.some((e) => e.name === input.name)) throw new PlatformError('BUSY', `environment ${input.name} already exists in ${input.projectId}`, 'DUPLICATE');
      if (input.kind === 'production' && envs.some((e) => e.kind === 'production')) throw new PlatformError('BAD_INPUT', `project ${input.projectId} already has a production environment`, 'DUPLICATE_PRODUCTION');
      const at = this.now();
      const env: EnvironmentRecord = {
        environmentId: deployId('env'), tenantId, projectId: input.projectId, name: input.name, kind: input.kind,
        position: input.position ?? (envs.length ? Math.max(...envs.map((e) => e.position)) + 1 : 0), description: input.description, protection: input.protection,
        driver: input.driver, targetConfig: input.targetConfig, cost: input.cost ?? {}, currentReleaseId: null, currentDeploymentId: null, healthStatus: 'unknown', healthDetail: {}, healthCheckedAt: null,
        revision: 1, createdBy: actor, createdAt: at, updatedAt: at, archivedAt: null,
      };
      await this.store.insertEnv(tx, env);
      await this.emit(ctx, 'environment.created', actor, { environmentId: env.environmentId, name: env.name, kind: env.kind, position: env.position, driver: env.driver, protection: env.protection, cost: env.cost }, { projectId: env.projectId });
      return env;
    });
  }

  async updateEnvironment(tenantId: string, actor: string, input: UpdateEnvironmentInput): Promise<EnvironmentRecord> {
    return this.tx(tenantId, async (tx, ctx) => {
      const env = await this.store.getEnv(tx, input.id);
      if (!env || env.archivedAt) throw new PlatformError('NOT_FOUND', `environment ${input.id} not found`);
      if (env.revision !== input.expectedRevision) throw new PlatformError('BUSY', `environment ${env.name} changed (revision ${env.revision} ≠ ${input.expectedRevision})`, 'CONFLICT');
      const next: EnvironmentRecord = {
        ...env, ...(input.kind ? { kind: input.kind } : {}), ...(input.position !== undefined ? { position: input.position } : {}), ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.protection ? { protection: input.protection } : {}), ...(input.driver ? { driver: input.driver } : {}), ...(input.targetConfig ? { targetConfig: input.targetConfig } : {}),
        ...(input.cost ? { cost: input.cost } : {}), updatedAt: this.now(),
      };
      if (input.driver || input.targetConfig) {
        if ((await this.store.listDeployments(tx, { environmentId: env.environmentId })).some((d) => ACTIVE_DEPLOYMENT.has(d.status))) throw new PlatformError('BUSY', `environment ${env.name} has a deployment in flight`, 'ENVIRONMENT_BUSY');
        await this.validateTarget(tx, next.driver, next.targetConfig);
      }
      if (next.kind === 'production' && env.kind !== 'production' && (await this.store.listEnvs(tx, { projectId: env.projectId })).some((e) => e.kind === 'production')) {
        throw new PlatformError('BAD_INPUT', `project ${env.projectId} already has a production environment`, 'DUPLICATE_PRODUCTION');
      }
      if (!(await this.store.updateEnv(tx, next, env.revision))) throw new PlatformError('BUSY', `environment ${env.name} changed concurrently`, 'CONFLICT');
      const changed = Object.keys(input).filter((k) => !['id', 'expectedRevision'].includes(k));
      await this.emit(ctx, 'environment.updated', actor, { environmentId: env.environmentId, name: env.name, changed, revision: env.revision + 1 }, { projectId: env.projectId });
      return { ...next, revision: env.revision + 1 };
    });
  }

  async archiveEnvironment(tenantId: string, actor: string, id: string): Promise<EnvironmentRecord> {
    return this.tx(tenantId, async (tx, ctx) => {
      const env = await this.store.getEnv(tx, id);
      if (!env || env.archivedAt) throw new PlatformError('NOT_FOUND', `environment ${id} not found`);
      if ((await this.store.listDeployments(tx, { environmentId: id })).some((d) => ACTIVE_DEPLOYMENT.has(d.status))) throw new PlatformError('BUSY', `environment ${env.name} has a deployment in flight`, 'ENVIRONMENT_BUSY');
      const next = { ...env, archivedAt: this.now(), updatedAt: this.now() };
      if (!(await this.store.updateEnv(tx, next, env.revision))) throw new PlatformError('BUSY', `environment ${env.name} changed concurrently`, 'CONFLICT');
      await this.emit(ctx, 'environment.archived', actor, { environmentId: id, name: env.name }, { projectId: env.projectId });
      return { ...next, revision: env.revision + 1 };
    });
  }

  // ================================================================== cost guardrails
  /** The project's cost policy (the default — auto-approve threshold 0, USD — when none was set). */
  async getCostPolicy(tenantId: string, projectId: string): Promise<CostPolicyRecord> {
    return this.tx(tenantId, async (tx) => (await this.store.getCostPolicy(tx, projectId)) ?? { projectId, ...DEFAULT_COST_POLICY });
  }
  async setCostPolicy(tenantId: string, actor: string, input: SetCostPolicyInput): Promise<CostPolicyRecord> {
    await this.d.projects.require(tenantId, input.projectId);
    return this.tx(tenantId, async (tx, ctx) => {
      const before = await this.store.getCostPolicy(tx, input.projectId);
      const ok = await this.store.putCostPolicy(tx, tenantId, { projectId: input.projectId, autoApproveMonthlyDelta: input.autoApproveMonthlyDelta, currency: input.currency, updatedBy: actor, at: this.now(), ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}) });
      if (!ok) throw new PlatformError('BUSY', `cost policy of ${input.projectId} changed (revision ${before?.revision ?? 0} ≠ ${input.expectedRevision})`, 'CONFLICT');
      const after = (await this.store.getCostPolicy(tx, input.projectId))!;
      await this.emit(ctx, 'deploy.cost_policy_updated', actor, { projectId: input.projectId, autoApproveMonthlyDelta: after.autoApproveMonthlyDelta, currency: after.currency, revision: after.revision,
        previous: before ? { autoApproveMonthlyDelta: before.autoApproveMonthlyDelta, currency: before.currency } : null }, { projectId: input.projectId });
      return after;
    });
  }
  /** Cost guardrail of a run on `env`: baseline = the cost recorded by the environment's current deployment. */
  private async evaluateCost(tx: SqlExecutor, env: EnvironmentRecord): Promise<CostGuardrail> {
    let current = env.currentDeploymentId ? await this.store.getDeployment(tx, env.currentDeploymentId) : null;
    // after a rollback the current run is the rollback run: the baseline is the cost of the restored deployment
    if (current && !current.cost && current.kind === 'rollback' && current.rollbackPlan?.previousDeploymentId) current = await this.store.getDeployment(tx, current.rollbackPlan.previousDeploymentId);
    const policy = (await this.store.getCostPolicy(tx, env.projectId)) ?? { projectId: env.projectId, ...DEFAULT_COST_POLICY };
    return costGuardrail({ env, previous: current?.cost?.snapshot ?? null, policy });
  }

  /** What runs where: environments in promotion order with the current release, health, freeze and the run in flight. */
  async board(tenantId: string, projectId?: string) {
    const now = this.clock.now();
    return this.tx(tenantId, async (tx) => {
      const envs = await this.store.listEnvs(tx, projectId ? { projectId } : {});
      const releases = new Map((await this.store.listReleases(tx, projectId ? { projectId } : {})).map((r) => [r.releaseId, r]));
      const out = [];
      for (const e of envs) {
        const deps = await this.store.listDeployments(tx, { environmentId: e.environmentId });
        const current = e.currentReleaseId ? releases.get(e.currentReleaseId) ?? (await this.store.getRelease(tx, e.currentReleaseId)) : null;
        const currentDep = e.currentDeploymentId ? deps.find((d) => d.deploymentId === e.currentDeploymentId) ?? null : null;
        const active = deps.find((d) => d.kind === 'deploy' && ACTIVE_DEPLOYMENT.has(d.status)) ?? null;
        const last = deps[0] ?? null;
        const fz = freezeStatus(e.protection, now);
        out.push({
          environment: e,
          current: current ? { releaseId: current.releaseId, version: current.version, title: current.title, status: current.status, deployedAt: currentDep?.finishedAt ?? null, deploymentId: currentDep?.deploymentId ?? null } : null,
          active: active ? { deploymentId: active.deploymentId, releaseId: active.releaseId, version: active.version, status: active.status, startedAt: active.startedAt, createdAt: active.createdAt } : null,
          last: last ? { deploymentId: last.deploymentId, kind: last.kind, version: last.version, status: last.status, finishedAt: last.finishedAt, error: last.error } : null,
          freeze: { frozen: fz.frozen, until: fz.until?.toISOString() ?? null, reasons: fz.reasons },
        });
      }
      return { environments: out, generatedAt: now.toISOString() };
    });
  }

  // ================================================================== work-item facts (pre-checks)
  private async itemFacts(tenantId: string, ids: string[]): Promise<ItemFacts[]> {
    const out: ItemFacts[] = [];
    for (const id of ids) {
      const wi = await this.d.workItems.get(tenantId, id).catch(() => null);
      if (!wi) { out.push({ workItemId: id, title: id, tier: 'T4', status: 'missing', tasks: [] }); continue; }
      const wf = await this.d.workflows.workflowOfWorkItem(tenantId, id);
      const tasks = wf ? await this.d.workflows.listTasks(tenantId, wf.workflowId) : [];
      const facts: ItemFacts['tasks'] = [];
      for (const t of tasks) {
        const latest: Partial<Record<Gate, GateResult>> = {};
        if (t.status === 'completed') for (const g of await this.d.evidence.gateResults(tenantId, { taskId: t.taskId })) latest[g.gate] = g;
        facts.push({ taskId: t.taskId, nodeId: t.nodeId, status: t.status, ...(t.role ? { role: t.role } : {}), latestGates: latest });
      }
      out.push({ workItemId: id, title: wi.title, tier: wi.riskTier, status: wi.status, tasks: facts });
    }
    return out;
  }

  /** Work items that can go into a new release (release-approved or done), with the releases that already contain them. */
  async candidates(tenantId: string, projectId: string) {
    const all = (await this.d.workItems.list(tenantId, { projectId })).filter((w) => RELEASABLE_WORK_ITEM_STATUSES.has(w.status));
    const inReleases = await this.tx(tenantId, (tx) => this.store.releasesOfWorkItems(tx, all.map((w) => w.workItemId)));
    return all.map((w) => ({
      workItemId: w.workItemId, title: w.title, kind: w.kind, riskTier: w.riskTier, status: w.status, updatedAt: w.updatedAt,
      releases: inReleases.filter((r) => r.workItemId === w.workItemId).map((r) => ({ releaseId: r.releaseId, version: r.version, status: r.status })),
    }));
  }

  // ================================================================== releases
  private async loadItems(tenantId: string, projectId: string, ids: string[]) {
    const unique = [...new Set(ids)];
    const items = [];
    for (const id of unique) {
      const wi = await this.d.workItems.get(tenantId, id).catch(() => null);
      if (!wi) throw new PlatformError('BAD_INPUT', `work item ${id} not found`, 'UNKNOWN_WORK_ITEM');
      if (wi.projectId !== projectId) throw new PlatformError('BAD_INPUT', `work item ${id} belongs to project ${wi.projectId}`, 'WRONG_PROJECT');
      if (!RELEASABLE_WORK_ITEM_STATUSES.has(wi.status)) throw new PlatformError('BAD_INPUT', `work item ${id} is ${wi.status}: only release-approved (releasing) or done work items can be released`, 'NOT_RELEASABLE');
      items.push({ releaseId: '', workItemId: wi.workItemId, title: wi.title, riskTier: wi.riskTier, state: 'included' as const });
    }
    return items;
  }

  async createRelease(tenantId: string, actor: string, input: CreateReleaseInput) {
    await this.d.projects.require(tenantId, input.projectId);
    const items = await this.loadItems(tenantId, input.projectId, input.workItemIds);
    const { notes, artifacts } = await this.generatedNotes(tenantId, input, items);
    const rel = await this.tx(tenantId, async (tx, ctx) => {
      const at = this.now();
      const r: ReleaseRecord = {
        releaseId: deployId('rel'), tenantId, projectId: input.projectId, version: input.version, title: input.title, notes, status: 'draft', artifacts,
        maxTier: maxTier(items.map((i) => i.riskTier)), targetEnvironmentId: null, currentDeploymentId: null, statusReason: null, revision: 1, createdBy: actor, createdAt: at, updatedAt: at, releasedAt: null,
      };
      try { await this.store.insertRelease(tx, r, items.map((i) => ({ ...i, releaseId: r.releaseId }))); } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new PlatformError('BUSY', `version ${input.version} already exists in ${input.projectId}`, 'DUPLICATE_VERSION');
        throw e;
      }
      await this.emit(ctx, 'release.created', actor, { releaseId: r.releaseId, version: r.version, workItemIds: items.map((i) => i.workItemId), maxTier: r.maxTier, artifacts: r.artifacts }, { projectId: r.projectId });
      return r;
    });
    return this.getRelease(tenantId, rel.releaseId);
  }

  /** Generated release notes (when none were given) + the items' result artifacts (release-notes.ts). Best effort. */
  private async generatedNotes(tenantId: string, input: CreateReleaseInput, items: Array<{ workItemId: string; title: string; riskTier: string }>): Promise<{ notes: string; artifacts: CreateReleaseInput['artifacts'] }> {
    try {
      const noteItems: ReleaseNoteItem[] = [];
      for (const i of items) {
        const result = await this.d.evidence.workItemResult(tenantId, i.workItemId).catch(() => null);
        const trace = input.notes.trim() ? null : await this.d.evidence.traceability(tenantId, i.workItemId).catch(() => null);
        const wi = await this.d.workItems.get(tenantId, i.workItemId).catch(() => null);
        noteItems.push({ workItemId: i.workItemId, title: i.title, kind: wi?.kind, tier: i.riskTier, result,
          acceptance: (trace?.rows ?? []).map((r) => ({ acId: r.acId.includes(':') ? r.acId.slice(r.acId.indexOf(':') + 1) : r.acId, tests: r.tests })) });
      }
      return {
        notes: input.notes.trim() ? input.notes : buildReleaseNotes({ version: input.version, title: input.title, items: noteItems }),
        artifacts: resultArtifacts(input.artifacts, noteItems),
      };
    } catch (e) {
      this.d.logger?.warn('release notes generation failed', { error: String(e) });
      return { notes: input.notes, artifacts: input.artifacts };
    }
  }

  async updateRelease(tenantId: string, actor: string, input: UpdateReleaseInput) {
    const cur = await this.tx(tenantId, (tx) => this.store.getRelease(tx, input.id));
    if (!cur) throw new PlatformError('NOT_FOUND', `release ${input.id} not found`);
    const items = input.workItemIds ? await this.loadItems(tenantId, cur.projectId, input.workItemIds) : null;
    await this.tx(tenantId, async (tx, ctx) => {
      const r = await this.store.getRelease(tx, input.id, true);
      if (!r) throw new PlatformError('NOT_FOUND', `release ${input.id} not found`);
      if (r.status !== 'draft') throw new PlatformError('BAD_INPUT', `release ${r.version} is ${r.status}: only drafts can be edited`, 'INVALID_STATE');
      const next: ReleaseRecord = { ...r, ...(input.title ? { title: input.title } : {}), ...(input.notes !== undefined ? { notes: input.notes } : {}), ...(input.artifacts ? { artifacts: input.artifacts } : {}), updatedAt: this.now() };
      if (items) { next.maxTier = maxTier(items.map((i) => i.riskTier)); await this.store.replaceItems(tx, tenantId, r.releaseId, items.map((i) => ({ ...i, releaseId: r.releaseId }))); }
      if (!(await this.store.updateReleaseContent(tx, next, r.revision))) throw new PlatformError('BUSY', `release ${r.version} changed concurrently`, 'CONFLICT');
      await this.emit(ctx, 'release.updated', actor, { releaseId: r.releaseId, changed: Object.keys(input).filter((k) => k !== 'id'), ...(items ? { workItemIds: items.map((i) => i.workItemId) } : {}) }, { projectId: r.projectId });
    });
    return this.getRelease(tenantId, input.id);
  }

  async listReleases(tenantId: string, q: { projectId?: string; status?: string; cursor?: string; limit?: number }) {
    return this.tx(tenantId, async (tx) => {
      const all = await this.store.listReleases(tx, q);
      const page = paginate(all, q.cursor, q.limit ?? 50);
      const envs = new Map((await this.store.listEnvs(tx, { includeArchived: true })).map((e) => [e.environmentId, e]));
      const items = [];
      for (const r of page.items) {
        const its = await this.store.items(tx, r.releaseId);
        const dep = r.currentDeploymentId ? await this.store.getDeployment(tx, r.currentDeploymentId) : null;
        items.push({
          ...r, workItemCount: its.length, environmentName: r.targetEnvironmentId ? envs.get(r.targetEnvironmentId)?.name ?? null : null,
          runningOn: [...envs.values()].filter((e) => e.currentReleaseId === r.releaseId && !e.archivedAt).map((e) => ({ environmentId: e.environmentId, name: e.name, kind: e.kind })),
          deploymentStatus: dep?.status ?? null,
        });
      }
      return { items, nextCursor: page.nextCursor };
    });
  }

  /** Release detail: items (+ live work-item status and release gates), deployments, approvals, rollbacks, evidence. */
  async getRelease(tenantId: string, id: string) {
    const base = await this.tx(tenantId, async (tx) => {
      const r = await this.store.getRelease(tx, id);
      if (!r) throw new PlatformError('NOT_FOUND', `release ${id} not found`);
      const envs = await this.store.listEnvs(tx, { projectId: r.projectId, includeArchived: true });
      return { r, items: await this.store.items(tx, id), deployments: await this.store.listDeployments(tx, { releaseId: id }), rollbacks: await this.store.listRollbacks(tx, { releaseId: id }), envs };
    });
    const { r, items, deployments, rollbacks, envs } = base;
    const envName = (eid: string) => envs.find((e) => e.environmentId === eid)?.name ?? eid;
    const workItems = [];
    for (const it of items) {
      const wi = await this.d.workItems.get(tenantId, it.workItemId).catch(() => null);
      const gates = (await this.d.evidence.gateResults(tenantId, { workItemId: it.workItemId })).filter((g) => !g.taskId);
      const latest: Partial<Record<Gate, { status: string; reasons: string[]; evidenceIds: string[]; evaluatedAt: string }>> = {};
      for (const g of gates) latest[g.gate] = { status: g.status, reasons: g.reasons, evidenceIds: g.evidenceIds, evaluatedAt: g.evaluatedAt };
      workItems.push({ ...it, workItemStatus: wi?.status ?? 'missing', gates: { G5: latest.G5 ?? null, G6: latest.G6 ?? null } });
    }
    const approvals = [];
    for (const d of deployments.filter((x) => x.approvalId)) {
      const a = await this.d.inbox.getApproval(tenantId, d.approvalId!).catch(() => null);
      const decisions = a ? await this.d.inbox.listDecisions(tenantId, a.approvalId) : [];
      approvals.push({
        deploymentId: d.deploymentId, environmentName: envName(d.environmentId), approvalId: d.approvalId, inboxItemId: d.inboxItemId, requiredApprovals: d.requiredApprovals,
        decision: a?.decision ?? 'pending', action: a?.action ?? null, requestedBy: a?.requestedBy ?? null, requestedAt: a?.requestedAt ?? null, expiresAt: a?.expiresAt ?? null,
        decisions: decisions.map((x) => ({ approver: x.approver, decision: x.decision, rationale: x.rationale, decidedAt: x.decidedAt })),
        riskSummary: (a?.package.details as Record<string, unknown> | undefined)?.riskSummary ?? null,
        cost: d.cost,
      });
    }
    const evidence = await this.releaseEvidence(tenantId, id);
    return {
      ...r, environmentName: r.targetEnvironmentId ? envName(r.targetEnvironmentId) : null, workItems,
      deployments: deployments.map((d) => ({ ...d, environmentName: envName(d.environmentId) })), rollbacks: rollbacks.map((x) => ({ ...x, environmentName: envName(x.environmentId) })),
      approvals, evidence,
      runningOn: envs.filter((e) => e.currentReleaseId === id && !e.archivedAt).map((e) => ({ environmentId: e.environmentId, name: e.name, kind: e.kind, healthStatus: e.healthStatus })),
    };
  }

  private async releaseEvidence(tenantId: string, releaseId: string) {
    const bindings = await this.d.evidence.bindings(tenantId, { targetKind: TargetKind.RELEASE, targetId: releaseId });
    const out = [];
    for (const b of bindings) {
      const e = await this.d.evidence.get(tenantId, b.evidenceId);
      if (!e) continue;
      out.push({
        evidenceId: e.evidenceId, evidenceVersion: e.evidenceVersion, method: e.method, result: e.result, authority: e.authority, confidence: e.confidence, coverage: e.coverage ?? null,
        summary: e.summary, links: e.links, createdAt: e.createdAt, role: b.role, production: ['production_smoke', 'canary', 'telemetry'].includes(e.method),
        deploymentId: e.links.find((l) => l.startsWith('deployment:'))?.slice('deployment:'.length) ?? null,
      });
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Submit (or promote) a release to an environment: pre-checks now, then the Go ReleaseWorkflow owns the run. */
  async submitRelease(tenantId: string, by: Principal, input: { id: string; environmentId: string }) {
    const actor = principalRef(by);
    const pre = await this.tx(tenantId, async (tx) => {
      const r = await this.store.getRelease(tx, input.id);
      if (!r) throw new PlatformError('NOT_FOUND', `release ${input.id} not found`);
      const env = await this.store.getEnv(tx, input.environmentId);
      if (!env || env.archivedAt || env.projectId !== r.projectId) throw new PlatformError('NOT_FOUND', `environment ${input.environmentId} not found in project ${r.projectId}`);
      return { r, env, envs: await this.store.listEnvs(tx, { projectId: r.projectId }), items: await this.store.items(tx, r.releaseId) };
    });
    if (!SUBMITTABLE.has(pre.r.status)) throw new PlatformError('BAD_INPUT', `release ${pre.r.version} is ${pre.r.status} and cannot be submitted`, 'INVALID_STATE');
    const facts = await this.itemFacts(tenantId, pre.items.map((i) => i.workItemId));
    const check = readiness({ env: pre.env, envs: pre.envs, items: facts, releaseTier: pre.r.maxTier, releasedOn: new Set(pre.envs.filter((e) => e.currentReleaseId === pre.r.releaseId).map((e) => e.environmentId)), now: this.clock.now() });
    if (!check.ready) throw new PlatformError('BAD_INPUT', `release ${pre.r.version} is not ready for ${pre.env.name}: ${check.blockers.join('; ')}`, 'RELEASE_NOT_READY', check.blockers);
    const dep = await this.tx(tenantId, async (tx, ctx) => {
      const r = await this.store.getRelease(tx, input.id, true);
      if (!r || !SUBMITTABLE.has(r.status)) throw new PlatformError('BUSY', `release ${input.id} changed concurrently`, 'CONFLICT');
      const env = (await this.store.getEnv(tx, input.environmentId))!;
      const prev = env.currentReleaseId ? await this.store.getRelease(tx, env.currentReleaseId) : null;
      const plan = rollbackPlan(env, prev ? { releaseId: prev.releaseId, version: prev.version, artifacts: prev.artifacts, ...(env.currentDeploymentId ? { deploymentId: env.currentDeploymentId } : {}) } : null);
      const cost = await this.evaluateCost(tx, env);
      const at = this.now();
      const d: DeploymentRecord = {
        deploymentId: deployId('dep'), tenantId, releaseId: r.releaseId, environmentId: env.environmentId, kind: 'deploy', status: 'pending', driver: env.driver, version: r.version,
        previousReleaseId: prev?.releaseId ?? null, rollbackPlan: plan, approvalId: null, inboxItemId: null, requiredApprovals: requiredApprovalsWithCost(env, r.maxTier, cost), workflowId: null, runId: null,
        requestedBy: actor, error: null, verification: {}, cost, createdAt: at, startedAt: null, finishedAt: null, updatedAt: at,
      };
      try { await this.store.insertDeployment(tx, d); } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new PlatformError('BUSY', `environment ${env.name} already has a deployment in flight`, 'ENVIRONMENT_BUSY');
        throw e;
      }
      if (!(await this.store.setReleaseStatus(tx, r.releaseId, r.status, { to: 'pending_approval', reason: null, at, targetEnvironmentId: env.environmentId, currentDeploymentId: d.deploymentId }))) throw new PlatformError('BUSY', 'release changed concurrently', 'CONFLICT');
      await this.store.setItemsState(tx, r.releaseId, 'included', at);
      await this.emit(ctx, 'release.submitted', actor, { releaseId: r.releaseId, version: r.version, deploymentId: d.deploymentId, environmentId: env.environmentId, environment: env.name, from: r.status, requiredApprovals: d.requiredApprovals, rollbackStrategy: plan.strategy, costApprovalRequired: cost.requiresApproval, ...(cost.reasons.length ? { costReasons: cost.reasons } : {}) }, { projectId: r.projectId });
      return d;
    });
    try {
      const ref = await this.d.orchestrator.startRelease({ tenantId, projectId: pre.r.projectId, principal: actor }, pre.r.releaseId, dep.deploymentId);
      await this.tx(tenantId, (tx) => this.store.patchDeployment(tx, dep.deploymentId, { workflowId: ref.workflowId, runId: ref.runId }, this.now()));
    } catch (e) {
      const msg = toPlatformError(e).message;
      await this.tx(tenantId, async (tx, ctx) => {
        await this.store.patchDeployment(tx, dep.deploymentId, { status: 'failed', error: `orchestrator unavailable: ${msg}`, finishedAt: this.now() }, this.now());
        await this.store.setReleaseStatus(tx, pre.r.releaseId, 'pending_approval', { to: 'failed', reason: `orchestrator unavailable: ${msg}`, at: this.now() });
        await this.emit(ctx, 'release.status_changed', SYSTEM_ACTOR, { releaseId: pre.r.releaseId, deploymentId: dep.deploymentId, from: 'pending_approval', to: 'failed', reason: 'orchestrator_unavailable' }, { projectId: pre.r.projectId });
      });
      throw new PlatformError('UPSTREAM_TRANSIENT', `release workflow could not be started: ${msg}`, 'ORCHESTRATOR_UNAVAILABLE');
    }
    return this.getRelease(tenantId, input.id);
  }

  /** Cancel a draft directly; a run awaiting approval is cancelled through its workflow (signal `cancel`). */
  async cancelRelease(tenantId: string, by: Principal, id: string, reason = 'cancelled by user') {
    const actor = principalRef(by);
    const { r, d } = await this.tx(tenantId, async (tx) => {
      const r = await this.store.getRelease(tx, id);
      if (!r) throw new PlatformError('NOT_FOUND', `release ${id} not found`);
      return { r, d: r.currentDeploymentId ? await this.store.getDeployment(tx, r.currentDeploymentId) : null };
    });
    if (r.status === 'pending_approval' || r.status === 'approved') {
      if (d?.workflowId) {
        await this.d.orchestrator.signal({ tenantId, workflowId: d.workflowId, runId: d.runId ?? '' }, 'cancel', { reason }, actor);
        await this.tx(tenantId, (_tx, ctx) => this.emit(ctx, 'release.cancel_requested', actor, { releaseId: id, deploymentId: d.deploymentId, reason }, { projectId: r.projectId }));
        return this.getRelease(tenantId, id);
      }
      await this.transitionRelease(tenantId, { releaseId: id, deploymentId: d!.deploymentId, to: 'cancelled', reason, actor });
      return this.getRelease(tenantId, id);
    }
    if (r.status !== 'draft' && r.status !== 'rejected') throw new PlatformError('BAD_INPUT', `release ${r.version} is ${r.status}: ${['deploying', 'verifying', 'released'].includes(r.status) ? 'use rollback' : 'cannot be cancelled'}`, 'INVALID_STATE');
    await this.tx(tenantId, async (tx, ctx) => {
      if (!(await this.store.setReleaseStatus(tx, id, r.status, { to: 'cancelled', reason, at: this.now() }))) throw new PlatformError('BUSY', 'release changed concurrently', 'CONFLICT');
      await this.emit(ctx, 'release.status_changed', actor, { releaseId: id, from: r.status, to: 'cancelled', reason }, { projectId: r.projectId });
    });
    return this.getRelease(tenantId, id);
  }

  /** Approve / reject the pending release approval — the same Inbox decision path as /v1/inbox/{id}:decide. */
  async decideRelease(tenantId: string, by: Principal, input: { id: string; decision: 'approve' | 'reject'; rationale: string }) {
    const d = await this.tx(tenantId, async (tx) => {
      const r = await this.store.getRelease(tx, input.id);
      if (!r) throw new PlatformError('NOT_FOUND', `release ${input.id} not found`);
      const dep = r.currentDeploymentId ? await this.store.getDeployment(tx, r.currentDeploymentId) : null;
      if (r.status !== 'pending_approval' || !dep?.inboxItemId) throw new PlatformError('BAD_INPUT', `release ${r.version} has no pending approval`, 'NO_PENDING_APPROVAL');
      return dep;
    });
    const res = await this.d.lifecycle.decide(tenantId, d.inboxItemId!, by, { decision: input.decision, rationale: input.rationale });
    return { ...res, release: await this.getRelease(tenantId, input.id) };
  }

  /** Manual one-click rollback with the recorded plan (approver/lead/admin). */
  async requestRollback(tenantId: string, by: Principal, input: { id: string; environmentId?: string; reason: string }) {
    const actor = principalRef(by);
    const { r, d } = await this.tx(tenantId, async (tx) => {
      const r = await this.store.getRelease(tx, input.id);
      if (!r) throw new PlatformError('NOT_FOUND', `release ${input.id} not found`);
      if (r.status === 'deploying' || r.status === 'verifying') return { r, d: (await this.store.getDeployment(tx, r.currentDeploymentId!))! };
      const envId = input.environmentId ?? r.targetEnvironmentId;
      const env = envId ? await this.store.getEnv(tx, envId) : null;
      if (!env || env.currentReleaseId !== r.releaseId || !env.currentDeploymentId) throw new PlatformError('BAD_INPUT', `release ${r.version} is not the current release of ${env?.name ?? 'that environment'}`, 'NOT_CURRENT');
      const d = await this.store.getDeployment(tx, env.currentDeploymentId);
      if (!d || d.kind !== 'deploy' || d.releaseId !== r.releaseId || d.status !== 'succeeded') throw new PlatformError('BAD_INPUT', `no succeeded deployment of ${r.version} on ${env.name}`, 'NOT_CURRENT');
      if (await this.store.rollbackOfDeployment(tx, d.deploymentId)) throw new PlatformError('BUSY', `deployment ${d.deploymentId} was already rolled back`, 'ALREADY_ROLLED_BACK');
      return { r, d };
    });
    if (!d.rollbackPlan || d.rollbackPlan.strategy === 'none') throw new PlatformError('BAD_INPUT', `deployment ${d.deploymentId} has no executable rollback plan`, 'NO_ROLLBACK_PLAN');
    const ref = await this.d.orchestrator.requestRollback({ tenantId, projectId: r.projectId, principal: actor }, r.releaseId, d.deploymentId, input.reason, actor);
    await this.tx(tenantId, (_tx, ctx) => this.emit(ctx, 'rollback.requested', actor, { releaseId: r.releaseId, deploymentId: d.deploymentId, environmentId: d.environmentId, reason: input.reason, plan: d.rollbackPlan, workflowId: ref.workflowId }, { projectId: r.projectId }));
    return { workflowId: ref.workflowId, deploymentId: d.deploymentId, plan: d.rollbackPlan };
  }

  /**
   * Project deletion: what is still running on the project's targets. `inFlight`: deployments / rollbacks not settled
   * yet; `live`: environments whose current release is still deployed (an undeploy has not removed it yet).
   */
  async projectFootprint(tenantId: string, projectId: string) {
    return this.tx(tenantId, async (tx) => {
      const envs = await this.store.listEnvs(tx, { projectId, includeArchived: true });
      let inFlight = 0; const live: { environmentId: string; name: string; deploymentId: string; releaseId: string; undeployable: boolean }[] = [];
      for (const env of envs) {
        inFlight += (await this.store.listDeployments(tx, { environmentId: env.environmentId })).filter((d) => ACTIVE_DEPLOYMENT.has(d.status)).length;
        if (!env.currentDeploymentId || !env.currentReleaseId) continue;
        const d = await this.store.getDeployment(tx, env.currentDeploymentId);
        if (!d || d.status !== 'succeeded') continue;
        live.push({ environmentId: env.environmentId, name: env.name, deploymentId: d.deploymentId, releaseId: d.releaseId, undeployable: rollbackPlan(env, null).strategy === 'undeploy' });
      }
      return { inFlight, live };
    });
  }

  /**
   * Project deletion: removes the app from every target it is deployed on. The recorded rollback plan may redeploy a
   * previous release; deletion replaces it with an undeploy (docker removes the container + its volumes, kubernetes /
   * ECS scale to zero, local-process runs its undeployCommand) and starts the rollback workflow. Targets that cannot
   * undeploy are returned in `manual`.
   */
  async undeployProject(tenantId: string, by: Principal, projectId: string, reason: string) {
    const actor = principalRef(by);
    const { live } = await this.projectFootprint(tenantId, projectId);
    const started: string[] = []; const manual: string[] = [];
    for (const l of live) {
      if (!l.undeployable) { manual.push(l.name); continue; }
      const go = await this.tx(tenantId, async (tx) => {
        const env = await this.store.getEnv(tx, l.environmentId);
        const d = await this.store.getDeployment(tx, l.deploymentId);
        if (!env || !d) return false;
        const rb = await this.store.rollbackOfDeployment(tx, d.deploymentId);
        if (rb) return false; // an earlier attempt already started it: wait for that one
        await this.store.patchDeployment(tx, d.deploymentId, { rollbackPlan: rollbackPlan(env, null) }, this.now());
        return true;
      });
      if (!go) continue;
      await this.d.orchestrator.requestRollback({ tenantId, projectId, principal: actor }, l.releaseId, l.deploymentId, reason, actor);
      started.push(l.name);
    }
    return { started, manual };
  }

  // ================================================================== deployments (history, logs)
  async listDeployments(tenantId: string, q: { projectId?: string; releaseId?: string; environmentId?: string; cursor?: string; limit?: number }) {
    return this.tx(tenantId, async (tx) => {
      const all = await this.store.listDeployments(tx, q);
      const page = paginate(all, q.cursor, q.limit ?? 50);
      const envs = new Map((await this.store.listEnvs(tx, { includeArchived: true })).map((e) => [e.environmentId, e]));
      const rels = new Map<string, ReleaseRecord | null>();
      const items = [];
      for (const d of page.items) {
        if (!rels.has(d.releaseId)) rels.set(d.releaseId, await this.store.getRelease(tx, d.releaseId));
        const rel = rels.get(d.releaseId);
        items.push({ ...d, environmentName: envs.get(d.environmentId)?.name ?? d.environmentId, environmentKind: envs.get(d.environmentId)?.kind ?? null, releaseTitle: rel?.title ?? null, projectId: rel?.projectId ?? null });
      }
      return { items, nextCursor: page.nextCursor };
    });
  }
  async getDeployment(tenantId: string, id: string) {
    return this.tx(tenantId, async (tx) => {
      const d = await this.store.getDeployment(tx, id);
      if (!d) throw new PlatformError('NOT_FOUND', `deployment ${id} not found`);
      const env = await this.store.getEnv(tx, d.environmentId);
      const rel = await this.store.getRelease(tx, d.releaseId);
      const rollback = d.kind === 'deploy' ? await this.store.rollbackOfDeployment(tx, id) : (await this.store.listRollbacks(tx, { releaseId: d.releaseId })).find((x) => x.rollbackDeploymentId === id) ?? null;
      return { ...d, environmentName: env?.name ?? d.environmentId, environmentKind: env?.kind ?? null, releaseVersion: rel?.version ?? d.version, releaseTitle: rel?.title ?? null, rollback };
    });
  }
  async logs(tenantId: string, deploymentId: string, after = -1, limit = 1000) {
    return this.tx(tenantId, async (tx) => {
      if (!(await this.store.getDeployment(tx, deploymentId))) throw new PlatformError('NOT_FOUND', `deployment ${deploymentId} not found`);
      const lines = await this.store.logs(tx, deploymentId, after, limit);
      return { lines, nextAfter: lines.length ? lines[lines.length - 1]!.seq : after };
    });
  }

  // ================================================================== ReleaseService (Go ReleaseWorkflow)
  private async loadRun(tx: SqlExecutor, releaseId: string, deploymentId: string, lock = false) {
    const r = await this.store.getRelease(tx, releaseId, lock);
    const d = await this.store.getDeployment(tx, deploymentId, lock);
    if (!r || !d || d.releaseId !== r.releaseId) throw new PlatformError('NOT_FOUND', `deployment ${deploymentId} of release ${releaseId} not found`);
    const env = await this.store.getEnv(tx, d.environmentId);
    if (!env) throw new PlatformError('NOT_FOUND', `environment ${d.environmentId} not found`);
    return { r, d, env };
  }

  /** Pre-checks + plan for the run. Recomputes the rollback plan and approvals while the run has not been approved yet. */
  async prepareRelease(tenantId: string, releaseId: string, deploymentId: string): Promise<RunPlan> {
    const { r, d, env, envs, items } = await this.tx(tenantId, async (tx) => ({ ...(await this.loadRun(tx, releaseId, deploymentId)), envs: [] as EnvironmentRecord[], items: await this.store.items(tx, releaseId) }));
    const allEnvs = await this.tx(tenantId, (tx) => this.store.listEnvs(tx, { projectId: r.projectId }));
    envs.push(...allEnvs);
    const facts = await this.itemFacts(tenantId, items.map((i) => i.workItemId));
    const releasedOn = new Set(envs.filter((e) => e.currentReleaseId === r.releaseId && e.environmentId !== env.environmentId).map((e) => e.environmentId));
    const check = readiness({ env, envs, items: facts, releaseTier: r.maxTier, releasedOn, now: this.clock.now() });
    const blockers = [...check.blockers];
    if (r.currentDeploymentId !== d.deploymentId) blockers.push(`deployment ${deploymentId} is no longer the current run of release ${r.version}`);
    let plan = d.rollbackPlan ?? rollbackPlan(env, null); let required = d.requiredApprovals; let cost = d.cost;
    if (d.status === 'pending' || (d.status === 'awaiting_approval' && !d.approvalId)) {
      const prev = env.currentReleaseId ? await this.tx(tenantId, (tx) => this.store.getRelease(tx, env.currentReleaseId!)) : null;
      plan = rollbackPlan(env, prev ? { releaseId: prev.releaseId, version: prev.version, artifacts: prev.artifacts, ...(env.currentDeploymentId ? { deploymentId: env.currentDeploymentId } : {}) } : null);
      cost = await this.tx(tenantId, (tx) => this.evaluateCost(tx, env));
      required = requiredApprovalsWithCost(env, r.maxTier, cost);
      const c = cost;
      await this.tx(tenantId, (tx) => this.store.patchDeployment(tx, deploymentId, { rollbackPlan: plan, previousReleaseId: plan.toReleaseId ?? null, requiredApprovals: required, driver: env.driver, cost: c }, this.now()));
    }
    return {
      releaseId: r.releaseId, version: r.version, projectId: r.projectId, deploymentId, environmentId: env.environmentId, environmentName: env.name, environmentKind: env.kind, production: isProduction(env),
      maxTier: r.maxTier, driver: env.driver, targetConfig: env.targetConfig, artifacts: r.artifacts,
      workItems: check.items.map((i) => ({ workItemId: i.workItemId, title: i.title, tier: i.tier, status: i.status, gatesPassed: i.gatesPassed, reasons: i.reasons })),
      rollbackPlan: plan, requiredApprovals: required, ready: blockers.length === 0, blockers, frozenUntil: check.frozenUntil?.toISOString() ?? null, releaseStatus: r.status, deploymentStatus: d.status,
      cost,
    };
  }

  /** Release state machine for a run (idempotent: the current status is accepted). `rolled_back` only via finishRollback. */
  async transitionRelease(tenantId: string, p: { releaseId: string; deploymentId: string; to: ReleaseStatus; reason?: string; actor?: string; detail?: Record<string, unknown> }) {
    if (!RUN_TRANSITIONS.has(p.to)) throw new PlatformError('BAD_INPUT', `a run cannot move a release to ${p.to}`, 'INVALID_TRANSITION');
    const actor = p.actor || 'system:orchestrator';
    const out = await this.tx(tenantId, async (tx, ctx) => {
      const { r, d, env } = await this.loadRun(tx, p.releaseId, p.deploymentId, true);
      if (r.currentDeploymentId !== d.deploymentId) throw new PlatformError('BAD_INPUT', `deployment ${d.deploymentId} is not the current run of release ${r.version}`, 'STALE_RUN');
      if (r.status === p.to) return { r, d, env, changed: false };
      if (!canTransitionRelease(r.status, p.to)) throw new PlatformError('BAD_INPUT', `release ${r.version}: ${r.status} → ${p.to} not allowed`, 'INVALID_TRANSITION');
      const at = this.now(); const reason = p.reason ?? null;
      switch (p.to) {
        case 'approved': await this.store.patchDeployment(tx, d.deploymentId, { status: 'pending' }, at); break;
        case 'rejected': case 'cancelled': await this.store.patchDeployment(tx, d.deploymentId, { status: 'cancelled', error: reason, finishedAt: at }, at); break;
        case 'deploying':
          await this.store.patchDeployment(tx, d.deploymentId, { status: 'running', startedAt: at }, at);
          await this.store.setItemsState(tx, r.releaseId, 'releasing', at);
          break;
        case 'verifying': await this.store.patchDeployment(tx, d.deploymentId, { status: 'verifying' }, at); break;
        case 'released':
          await this.store.patchDeployment(tx, d.deploymentId, { status: 'succeeded', finishedAt: at }, at);
          await this.store.setItemsState(tx, r.releaseId, 'released', at);
          await this.store.setEnvCurrent(tx, env.environmentId, { releaseId: r.releaseId, deploymentId: d.deploymentId, health: 'healthy', detail: { source: 'release_verification', deploymentId: d.deploymentId, verification: d.verification }, at });
          break;
        case 'failed': {
          const started = d.status === 'running' || d.status === 'verifying';
          await this.store.patchDeployment(tx, d.deploymentId, { status: 'failed', error: reason, finishedAt: at }, at);
          if (started) await this.store.setEnvHealth(tx, env.environmentId, 'degraded', { source: 'deployment_failed', deploymentId: d.deploymentId, error: reason, ...(p.detail ?? {}) }, at);
          break;
        }
        default: break;
      }
      if (!(await this.store.setReleaseStatus(tx, r.releaseId, r.status, { to: p.to, reason, at, ...(p.to === 'released' ? { releasedAt: at } : {}) }))) throw new PlatformError('BUSY', 'release changed concurrently', 'CONFLICT');
      await this.emit(ctx, 'release.status_changed', actor, { releaseId: r.releaseId, version: r.version, deploymentId: d.deploymentId, environmentId: env.environmentId, environment: env.name, from: r.status, to: p.to, reason, ...(p.detail ? { detail: p.detail } : {}) }, { projectId: r.projectId, idempotencyKey: `release.status_changed:${d.deploymentId}:${p.to}` });
      if (['released', 'failed', 'rejected', 'cancelled'].includes(p.to)) {
        await this.emit(ctx, `deployment.${p.to === 'released' ? 'succeeded' : p.to === 'failed' ? 'failed' : 'cancelled'}`, actor, { deploymentId: d.deploymentId, releaseId: r.releaseId, environmentId: env.environmentId, version: r.version, reason }, { projectId: r.projectId, idempotencyKey: `deployment.finished:${d.deploymentId}` });
      } else if (p.to === 'deploying') {
        await this.emit(ctx, 'deployment.started', actor, { deploymentId: d.deploymentId, releaseId: r.releaseId, environmentId: env.environmentId, version: r.version, driver: env.driver }, { projectId: r.projectId, idempotencyKey: `deployment.started:${d.deploymentId}` });
      }
      return { r, d, env, changed: true };
    });
    // after commit: open inbox items of a cancelled/rejected run are closed; verifying records rollback readiness (G5)
    if (out.changed && (p.to === 'cancelled' || p.to === 'rejected') && out.d.inboxItemId) {
      await this.d.inbox.cancel(tenantId, out.d.inboxItemId, actor, p.reason ?? p.to).catch(() => undefined);
    }
    if (out.changed && p.to === 'released') {
      for (const fn of this.releasedListeners) await fn(tenantId, { releaseId: out.r.releaseId, deploymentId: out.d.deploymentId, environmentId: out.env.environmentId, actor }).catch((e) => this.d.logger?.warn('released listener failed', { error: String(e) }));
    }
    if (out.changed && p.to === 'verifying') await this.recordRollbackReadiness(tenantId, out.r, out.d, out.env).catch((e) => this.d.logger?.warn('rollback readiness evidence failed', { error: String(e) }));
    // a started run that failed without an executable rollback plan is triaged now; with a plan, after the rollback (finishRollback)
    if (out.changed && p.to === 'failed' && (out.d.status === 'running' || out.d.status === 'verifying') && (out.d.rollbackPlan ?? rollbackPlan(out.env, null)).strategy === 'none') {
      await this.triageAfter(tenantId, out.d.status === 'verifying' ? 'verify_failed' : 'deploy_failed', out.r.releaseId, out.d.deploymentId, p.reason ?? 'release failed');
    }
    return { releaseId: out.r.releaseId, status: p.to, changed: out.changed };
  }

  /** Inbox approval with the risk summary (idempotent per run). 0 required approvals ⇒ approved by rule. */
  async requestApproval(tenantId: string, releaseId: string, deploymentId: string) {
    const facts = await this.tx(tenantId, async (tx) => ({ ...(await this.loadRun(tx, releaseId, deploymentId)), items: await this.store.items(tx, releaseId) }));
    // graph impact of the release's work items (outside the transaction: remote call); failures ⇒ heuristic
    const graph = this.d.impact && !facts.d.inboxItemId && facts.items.length
      ? await this.d.impact.analyze(tenantId, { projectId: facts.r.projectId, workItemIds: facts.items.map((i) => i.workItemId) }).catch((e: unknown) => { this.d.logger?.warn('release impact analysis failed', { tenantId, releaseId, error: String(e) }); return null; })
      : null;
    return this.tx(tenantId, async (tx, ctx) => {
      const { r, d, env } = await this.loadRun(tx, releaseId, deploymentId, true);
      if (d.inboxItemId && d.approvalId) {
        const a = await this.d.inbox.getApproval(tenantId, d.approvalId, ctx);
        return { inboxItemId: d.inboxItemId, approvalId: d.approvalId, requiredApprovals: d.requiredApprovals, autoApproved: false, packageHash: a?.packageHash ?? '' };
      }
      const plan = d.rollbackPlan ?? rollbackPlan(env, null);
      const summary = riskSummary({ version: r.version, env, items: facts.items.map((i) => ({ workItemId: i.workItemId, title: i.title, tier: i.riskTier })), maxTier: r.maxTier, required: d.requiredApprovals, plan, artifacts: r.artifacts, now: this.clock.now(), cost: d.cost });
      const costGate = d.cost?.requiresApproval ? d.cost : null;
      if (d.requiredApprovals === 0) {
        await this.emit(ctx, 'release.auto_approved', 'rule:release-approvals', { releaseId, deploymentId, environment: env.name, reason: `${r.maxTier} to ${env.kind} needs no human approval`, riskSummary: summary }, { projectId: r.projectId, idempotencyKey: `release.auto_approved:${deploymentId}` });
        return { inboxItemId: '', approvalId: '', requiredApprovals: 0, autoApproved: true, packageHash: '' };
      }
      const { item, approval } = await this.d.inbox.requestApproval(tenantId, {
        requestedBy: d.requestedBy, projectId: r.projectId, title: `Deploy ${r.version} to ${env.name}${d.requiredApprovals > 1 ? ' (2 approvers)' : ''}${costGate ? ' — cost approval' : ''}`, slaMinutes: isProduction(env) ? 120 : 240, expiresInMinutes: 48 * 60,
        package: {
          action: `deploy:${releaseId}:${env.name}`, sideEffectClass: deploySideEffect(env),
          impact: { summary: `Deploy "${r.title}" (${r.version}) to ${env.name}: ${facts.items.length} work item(s), max tier ${r.maxTier}${costGate ? `. ${costGate.summary}` : ''}`, ...deployImpact(graph, summary.blastRadius, isProduction(env), facts.items.map((i) => i.workItemId)) },
          evidenceIds: [], risk: { tier: r.maxTier, notes: summary.notes.join('; ') || undefined }, rollbackPlan: plan.steps.join(' → '), twoPersonRule: d.requiredApprovals >= 2,
          details: { releaseId, deploymentId, environmentId: env.environmentId, riskSummary: summary, impactAnalysis: reportDigest(graph), ...(d.cost ? { costGuardrail: d.cost } : {}) },
        },
      }, ctx);
      await this.store.patchDeployment(tx, deploymentId, { approvalId: approval.approvalId, inboxItemId: item.itemId, status: 'awaiting_approval' }, this.now());
      await this.emit(ctx, 'release.approval_requested', 'system:orchestrator', { releaseId, deploymentId, environment: env.name, approvalId: approval.approvalId, inboxItemId: item.itemId, requiredApprovals: d.requiredApprovals, sideEffectClass: deploySideEffect(env), ...(costGate ? { costReasons: costGate.reasons } : {}) }, { projectId: r.projectId, idempotencyKey: `release.approval_requested:${deploymentId}` });
      return { inboxItemId: item.itemId, approvalId: approval.approvalId, requiredApprovals: d.requiredApprovals, autoApproved: false, packageHash: approval.packageHash };
    });
  }

  /** Decision + DISTINCT approving humans (the workflow re-checks the 2-person rule). */
  async approvalStatus(tenantId: string, approvalId: string) {
    const a = await this.d.inbox.getApproval(tenantId, approvalId);
    if (!a) throw new PlatformError('NOT_FOUND', `approval ${approvalId} not found`);
    const dep = await this.tx(tenantId, (tx) => this.store.deploymentByApproval(tx, approvalId));
    const decisions = await this.d.inbox.listDecisions(tenantId, approvalId);
    const approvers = [...new Set(decisions.filter((x) => x.decision === 'approved').map((x) => x.approver))];
    return { decision: a.decision ?? 'pending', approvers, requiredApprovals: dep?.requiredApprovals ?? (a.package.twoPersonRule || a.sideEffectClass === 'SE4' ? 2 : 1), rationale: a.rationale ?? '' };
  }

  /** Approval listener (registered on the LifecycleService): routes final `deploy:` decisions to the release workflow. */
  async onApprovalDecided(tenantId: string, approval: ApprovalRow, inboxItemId: string, actor: string, comment: string): Promise<boolean> {
    if (!approval.action.startsWith('deploy:')) return false;
    const d = await this.tx(tenantId, (tx) => this.store.deploymentByApproval(tx, approval.approvalId));
    if (!d) return false;
    const ref = { tenantId, workflowId: d.workflowId ?? releaseWorkflowId(tenantId, d.deploymentId), runId: d.runId ?? '' };
    try {
      await this.d.orchestrator.signal(ref, 'approval_decided', { inbox_item_id: inboxItemId, approval_id: approval.approvalId, approved: approval.decision === 'approved', decision: approval.decision ?? '', comment }, actor);
    } catch (e) {
      this.d.logger?.warn('release approval signal failed', { tenantId, deploymentId: d.deploymentId, error: String(e) });
    }
    return true;
  }

  async appendLogs(tenantId: string, deploymentId: string, lines: Array<{ seq: number; at?: string; stream?: string; line: string }>) {
    return this.tx(tenantId, async (tx) => {
      if (!(await this.store.getDeployment(tx, deploymentId))) throw new PlatformError('NOT_FOUND', `deployment ${deploymentId} not found`);
      const clean: LogLine[] = lines.filter((l) => Number.isInteger(l.seq) && l.seq >= 0).slice(0, 5000).map((l) => ({
        seq: l.seq, at: l.at && !Number.isNaN(Date.parse(l.at)) ? new Date(l.at).toISOString() : this.now(), stream: l.stream === 'stderr' || l.stream === 'system' ? l.stream : 'stdout', line: sanitizeLogLine(String(l.line ?? '')),
      }));
      return { appended: await this.store.appendLogs(tx, tenantId, deploymentId, clean) };
    });
  }
  /** Platform-written lines use their own seq range so they never collide with the worker's (deploy 1…, verify 900000…, retries n·1e6). */
  private async systemLog(tx: SqlExecutor, tenantId: string, deploymentId: string, line: string) {
    const seq = Math.max(SYSTEM_LOG_SEQ_BASE, await this.store.nextLogSeq(tx, deploymentId));
    await this.store.appendLogs(tx, tenantId, deploymentId, [{ seq, at: this.now(), stream: 'system', line: sanitizeLogLine(line) }]);
  }

  /** Spec-qualified AC targets of a work item with a platform spec (production evidence proves them at P4). */
  private async acTargets(tenantId: string, workItemId: string): Promise<string[]> {
    if (!this.d.contexts) return [];
    const s = await this.d.contexts.forWorkItem(tenantId, workItemId).catch(() => null);
    return s?.specId ? s.acceptanceCriteria.map((a) => qualifyAc(s.specId!, a.acId)) : [];
  }

  /**
   * Production evidence (smoke | canary | telemetry) of a run: one release-level record bound to the release
   * (verification) and one per work item bound to it (proof on production → G6; `smoke` → G5; non-production canary
   * and telemetry are supporting only). Lineage per (work item, environment, method): a newer run supersedes older ones.
   */
  async recordProductionEvidence(tenantId: string, p: { deploymentId: string; kind: ProductionEvidenceKind; passed: boolean; examined: number; total: number; observations: Record<string, unknown>; summary: string }) {
    const { r, d, env, items } = await this.tx(tenantId, async (tx) => {
      const d = await this.store.getDeployment(tx, p.deploymentId);
      if (!d) throw new PlatformError('NOT_FOUND', `deployment ${p.deploymentId} not found`);
      return { ...(await this.loadRun(tx, d.releaseId, d.deploymentId)), items: await this.store.items(tx, d.releaseId) };
    });
    if (d.kind !== 'deploy' || !['running', 'verifying'].includes(d.status)) throw new PlatformError('BAD_INPUT', `deployment ${d.deploymentId} is ${d.status}: evidence is recorded while verifying`, 'INVALID_STATE');
    const production = isProduction(env);
    const examined = Math.max(0, Math.trunc(p.examined)); const total = Math.max(examined, Math.trunc(p.total));
    const summary = `${p.kind} on ${env.name} (${r.version}): ${p.passed ? 'passed' : 'FAILED'} — ${p.summary}`.slice(0, 1000) + ` ${JSON.stringify(p.observations).slice(0, 3000)}`;
    const base = (method: string, authority: 'our_run' | 'telemetry', subject: { kind: string; id: string }) => ({
      tenantId, projectId: r.projectId, subject, operation: `release_verification:${p.kind}`, method, params: { environment_id: env.environmentId },
      result: (p.passed ? 'passed' : 'failed') as 'passed' | 'failed', confidence: 'observed' as const, authority,
      environment: { runner: `deploy:${d.deploymentId}`, commit: r.version }, coverage: { status: total === 0 ? ('unknown' as const) : examined >= total ? ('complete' as const) : ('partial' as const), examined, total },
      links: [`release:${r.releaseId}`, `deployment:${d.deploymentId}`, `environment:${env.environmentId}`], producer: { principal: 'system:orchestrator' }, summary,
    });
    const methods = [evidenceMethod(p.kind, production)];
    if (p.kind === 'smoke' && production) methods.push(evidenceMethod('smoke', false)); // production smoke also proves release readiness (G5)
    const main = methods[0]!;
    const rel = await this.d.evidence.record(tenantId, base(main.method, main.authority, { kind: 'release', id: r.releaseId }));
    await this.d.evidence.bind(tenantId, rel.evidenceId, { kind: TargetKind.RELEASE, id: r.releaseId }, 'verification');
    for (const it of items) {
      for (const m of methods) {
        const ev = await this.d.evidence.record(tenantId, base(m.method, m.authority, { kind: 'work_item', id: it.workItemId }));
        await this.d.evidence.bind(tenantId, ev.evidenceId, { kind: TargetKind.WORK_ITEM, id: it.workItemId }, m.role);
        if (production && m.role === 'proof' && m.method !== 'smoke') for (const ac of await this.acTargets(tenantId, it.workItemId)) await this.d.evidence.bind(tenantId, ev.evidenceId, { kind: TargetKind.AC, id: ac }, 'verification');
      }
    }
    await this.tx(tenantId, async (tx, ctx) => {
      const cur = (await this.store.getDeployment(tx, d.deploymentId, true))!;
      await this.store.patchDeployment(tx, d.deploymentId, { verification: { ...cur.verification, [p.kind]: { passed: p.passed, evidenceId: rel.evidenceId, method: main.method, summary: p.summary.slice(0, 500) } } }, this.now());
      await this.systemLog(tx, tenantId, d.deploymentId, `verification ${p.kind}: ${p.passed ? 'passed' : 'FAILED'} (${examined}/${total}) evidence ${rel.evidenceId}`);
      await this.emit(ctx, 'deployment.evidence_recorded', 'system:orchestrator', { deploymentId: d.deploymentId, releaseId: r.releaseId, kind: p.kind, method: main.method, passed: p.passed, evidenceId: rel.evidenceId, production, workItemIds: items.map((i) => i.workItemId) }, { projectId: r.projectId, idempotencyKey: `deployment.evidence_recorded:${rel.evidenceId}` });
    });
    return { evidenceId: rel.evidenceId, method: main.method, workItemIds: items.map((i) => i.workItemId), evidenceVersion: rel.evidenceVersion };
  }

  /** G5 `rollback_readiness`: an executable rollback plan exists for this run (recorded when verification starts). */
  private async recordRollbackReadiness(tenantId: string, r: ReleaseRecord, d: DeploymentRecord, env: EnvironmentRecord) {
    const plan = d.rollbackPlan ?? rollbackPlan(env, null);
    const items = await this.tx(tenantId, (tx) => this.store.items(tx, r.releaseId));
    for (const it of items) {
      const ev = await this.d.evidence.record(tenantId, {
        tenantId, projectId: r.projectId, subject: { kind: 'work_item', id: it.workItemId }, operation: 'rollback_readiness', method: 'rollback_readiness', params: { environment_id: env.environmentId },
        result: plan.strategy === 'none' ? 'failed' : 'passed', confidence: 'derived', authority: 'our_run', environment: { runner: `deploy:${d.deploymentId}`, commit: r.version },
        links: [`release:${r.releaseId}`, `deployment:${d.deploymentId}`], producer: { principal: 'system:deployments' }, summary: `rollback plan ${plan.strategy}: ${plan.steps.join(' → ')}`,
      });
      await this.d.evidence.bind(tenantId, ev.evidenceId, { kind: TargetKind.WORK_ITEM, id: it.workItemId }, 'proof');
    }
  }

  /** Rollback record + rollback deployment (idempotent per rolled-back deployment). */
  async startRollback(tenantId: string, p: { releaseId: string; deploymentId: string; trigger: 'automatic' | 'manual'; reason: string; requestedBy: string }) {
    return this.tx(tenantId, async (tx, ctx) => {
      const { r, d, env } = await this.loadRun(tx, p.releaseId, p.deploymentId, true);
      const existing = await this.store.rollbackOfDeployment(tx, d.deploymentId);
      if (existing) return { rollbackId: existing.rollbackId, rollbackDeploymentId: existing.rollbackDeploymentId ?? '', plan: existing.plan, driver: env.driver, targetConfig: env.targetConfig, environmentId: env.environmentId };
      if (d.kind !== 'deploy') throw new PlatformError('BAD_INPUT', `deployment ${d.deploymentId} is a rollback`, 'INVALID_STATE');
      const plan = d.rollbackPlan ?? rollbackPlan(env, null);
      const at = this.now();
      const rbDep: DeploymentRecord = {
        deploymentId: deployId('dep'), tenantId, releaseId: r.releaseId, environmentId: env.environmentId, kind: 'rollback', status: plan.strategy === 'none' ? 'failed' : 'running', driver: env.driver,
        version: plan.toVersion ?? (plan.strategy === 'undeploy' ? 'undeploy' : 'none'), previousReleaseId: r.releaseId, rollbackPlan: plan, approvalId: null, inboxItemId: null, requiredApprovals: 0,
        workflowId: null, runId: null, requestedBy: p.requestedBy || 'system:orchestrator', error: null, verification: {}, cost: null, createdAt: at, startedAt: at, finishedAt: null, updatedAt: at,
      };
      await this.store.insertDeployment(tx, rbDep);
      const rollbackId = deployId('rb');
      await this.store.insertRollback(tx, {
        rollbackId, tenantId, releaseId: r.releaseId, environmentId: env.environmentId, deploymentId: d.deploymentId, rollbackDeploymentId: rbDep.deploymentId, toReleaseId: plan.toReleaseId ?? null,
        trigger: p.trigger, reason: p.reason || p.trigger, plan, status: 'running', error: null, requestedBy: rbDep.requestedBy, createdAt: at, finishedAt: null,
      });
      await this.systemLog(tx, tenantId, d.deploymentId, `rollback (${p.trigger}) started: ${p.reason} — plan ${plan.strategy}: ${plan.steps.join(' → ')}`);
      await this.emit(ctx, 'rollback.started', p.requestedBy || 'system:orchestrator', { rollbackId, releaseId: r.releaseId, deploymentId: d.deploymentId, rollbackDeploymentId: rbDep.deploymentId, environmentId: env.environmentId, trigger: p.trigger, reason: p.reason, plan }, { projectId: r.projectId, idempotencyKey: `rollback.started:${d.deploymentId}` });
      return { rollbackId, rollbackDeploymentId: rbDep.deploymentId, plan, driver: env.driver, targetConfig: env.targetConfig, environmentId: env.environmentId };
    });
  }

  async finishRollback(tenantId: string, p: { rollbackId: string; succeeded: boolean; error?: string }) {
    let finished: { releaseId: string; deploymentId: string; reason: string; plan: RollbackPlan } | null = null;
    const res = await this.tx(tenantId, async (tx, ctx) => {
      const rb = await this.store.getRollback(tx, p.rollbackId);
      if (!rb) throw new PlatformError('NOT_FOUND', `rollback ${p.rollbackId} not found`);
      if (rb.status !== 'running') return { status: rb.status, changed: false };
      const at = this.now(); const error = p.succeeded ? null : p.error || 'rollback failed';
      await this.store.finishRollback(tx, rb.rollbackId, p.succeeded ? 'succeeded' : 'failed', error, at);
      if (rb.rollbackDeploymentId) await this.store.patchDeployment(tx, rb.rollbackDeploymentId, { status: p.succeeded ? 'succeeded' : 'failed', error, finishedAt: at }, at);
      const r = (await this.store.getRelease(tx, rb.releaseId, true))!;
      const d = (await this.store.getDeployment(tx, rb.deploymentId, true))!;
      let to: ReleaseStatus | null = null;
      if (p.succeeded) {
        await this.store.patchDeployment(tx, d.deploymentId, { status: 'rolled_back', ...(d.finishedAt ? {} : { finishedAt: at }) }, at);
        await this.store.setItemsState(tx, r.releaseId, 'rolled_back', at);
        await this.store.setEnvCurrent(tx, rb.environmentId, {
          releaseId: rb.plan.toReleaseId ?? null, deploymentId: rb.plan.toReleaseId ? rb.rollbackDeploymentId : null, health: rb.plan.toReleaseId ? 'healthy' : 'unknown',
          detail: { source: 'rollback', rollbackId: rb.rollbackId, restoredVersion: rb.plan.toVersion ?? null }, at,
        });
        if (canTransitionRelease(r.status, 'rolled_back')) to = 'rolled_back';
      } else {
        if (['deploying', 'verifying'].includes(r.status)) to = 'failed';
        if (['running', 'verifying'].includes(d.status)) await this.store.patchDeployment(tx, d.deploymentId, { status: 'failed', error: `rollback failed: ${error}`, finishedAt: at }, at);
        await this.store.setEnvHealth(tx, rb.environmentId, 'down', { source: 'rollback_failed', rollbackId: rb.rollbackId, error }, at);
      }
      if (to) {
        await this.store.setReleaseStatus(tx, r.releaseId, r.status, { to, reason: p.succeeded ? `rolled back (${rb.trigger}): ${rb.reason}` : `rollback failed: ${error}`, at });
        await this.emit(ctx, 'release.status_changed', 'system:orchestrator', { releaseId: r.releaseId, version: r.version, deploymentId: d.deploymentId, environmentId: rb.environmentId, from: r.status, to, reason: rb.reason }, { projectId: r.projectId, idempotencyKey: `release.status_changed:${d.deploymentId}:${to}:rb` });
      }
      await this.systemLog(tx, tenantId, d.deploymentId, `rollback ${p.succeeded ? 'succeeded' : `FAILED: ${error}`}${rb.plan.toVersion ? ` (restored ${rb.plan.toVersion})` : ''}`);
      await this.emit(ctx, p.succeeded ? 'rollback.completed' : 'rollback.failed', 'system:orchestrator', { rollbackId: rb.rollbackId, releaseId: r.releaseId, deploymentId: d.deploymentId, environmentId: rb.environmentId, trigger: rb.trigger, restoredReleaseId: rb.plan.toReleaseId ?? null, error }, { projectId: r.projectId, idempotencyKey: `rollback.finished:${rb.rollbackId}` });
      finished = { releaseId: r.releaseId, deploymentId: d.deploymentId, reason: p.succeeded ? `rolled back (${rb.trigger}): ${rb.reason}` : `rollback failed: ${error} (after: ${rb.reason})`, plan: rb.plan };
      return { status: p.succeeded ? 'succeeded' : 'failed', changed: true };
    });
    const f = finished as { releaseId: string; deploymentId: string; reason: string; plan: RollbackPlan } | null;
    if (f) await this.triageAfter(tenantId, p.succeeded ? 'rollback_completed' : 'rollback_failed', f.releaseId, f.deploymentId, f.reason, { status: p.succeeded ? 'succeeded' : 'failed', plan: f.plan });
    return res;
  }

  /** Requests the SE0 triage report (best effort; background unless `triage.mode = 'await'`). Never throws. */
  private async triageAfter(tenantId: string, trigger: TriageTrigger, releaseId: string, deploymentId: string, reason: string, rollback?: { status: string; plan: RollbackPlan | null }) {
    const t = this.d.triage;
    if (!t?.agent.enabled) return;
    const run = (async () => {
      const facts = await this.tx(tenantId, async (tx) => ({ ...(await this.loadRun(tx, releaseId, deploymentId)), items: await this.store.items(tx, releaseId), logs: await this.store.logs(tx, deploymentId, -1, 1000) }));
      const changes = t.changes && facts.items.length ? await t.changes(tenantId, facts.items.map((i) => i.workItemId)).catch(() => []) : [];
      const out = await t.agent.run(tenantId, { trigger, reason, release: facts.r, deployment: facts.d, env: facts.env, items: facts.items, changes, logs: facts.logs, ...(rollback ? { rollback } : {}) });
      if (!out) return;
      await this.tx(tenantId, async (tx, ctx) => {
        await this.systemLog(tx, tenantId, deploymentId, `triage (${out.report.decidedBy}): ${out.report.recommendedAction} — ${out.report.summary} (inbox ${out.inboxItemId})`);
        await this.emit(ctx, 'deployment.triage_reported', 'system:deployments', { deploymentId, releaseId, trigger, reportId: out.report.reportId, recommendedAction: out.report.recommendedAction, decidedBy: out.report.decidedBy,
          suspectedChangeRef: out.report.suspectedChangeRef || null, suspectedWorkItemId: out.report.suspectedWorkItemId || null, inboxItemId: out.inboxItemId }, { projectId: facts.r.projectId, idempotencyKey: `deployment.triage_reported:${deploymentId}:${trigger}` });
      });
    })().catch((e) => this.d.logger?.warn('deployment triage failed', { tenantId, deploymentId, trigger, error: String(e) }));
    if (t.mode === 'await') await run;
  }

  /** Fallback when no lifecycle workflow consumes `release_verified`: evaluates G5/G6 and moves releasing → done when they pass. */
  async finalizeWorkItems(tenantId: string, deploymentId: string, ids: string[]) {
    const items = await this.tx(tenantId, async (tx) => {
      const d = await this.store.getDeployment(tx, deploymentId);
      if (!d) throw new PlatformError('NOT_FOUND', `deployment ${deploymentId} not found`);
      return this.store.items(tx, d.releaseId);
    });
    const allowed = new Set(items.map((i) => i.workItemId));
    const out: Array<{ workItemId: string; status: string; reason: string }> = [];
    for (const id of ids) {
      if (!allowed.has(id)) { out.push({ workItemId: id, status: 'unknown', reason: 'not part of this release' }); continue; }
      const wi = await this.d.workItems.get(tenantId, id);
      if (wi.status !== 'releasing') { out.push({ workItemId: id, status: wi.status, reason: `work item is ${wi.status}` }); continue; }
      const ev = await this.d.evidence.evaluateGates(tenantId, { workItemId: id }, { gates: releaseGates(RiskTier.parse(wi.riskTier)) });
      const failing = ev.gates.filter((g) => g.status !== 'passed' && !(g.status === 'waived' && g.waiverApprovalId));
      if (failing.length) { out.push({ workItemId: id, status: 'releasing', reason: failing.map((g) => `${g.gate} ${g.status}: ${g.reasons.join('; ')}`).join(' | ').slice(0, 1000) }); continue; }
      try {
        const done = await this.d.lifecycle.transitionWorkItem(tenantId, id, 'done', { actorKind: 'orchestrator', actorId: 'release', reason: 'g6_passed', note: `release deployment ${deploymentId}` });
        out.push({ workItemId: id, status: done.status, reason: 'release gates passed' });
      } catch (e) { out.push({ workItemId: id, status: 'releasing', reason: toPlatformError(e).message }); }
    }
    return { items: out };
  }

  /** In-flight releases of the tenant (used to reject edits). */
  static inFlight(status: ReleaseStatus) { return IN_FLIGHT.has(status); }
}

/**
 * Deploy approval impact: graph dependents when the Knowledge Graph knows the release's work items (production never
 * below `medium`), else the risk-tier heuristic; `basis` says which. Work items stay listed as affected.
 */
export function deployImpact(graph: ImpactReport | null, heuristic: BlastRadius, production: boolean, workItemIds: string[]) {
  const p = packageImpact(graph, heuristic, production ? 'medium' : 'low');
  if (p.basis !== 'graph') return { affectedComponents: workItemIds, blastRadius: p.blastRadius, basis: p.basis };
  return {
    affectedComponents: p.graphComponents?.length ? p.graphComponents : workItemIds, blastRadius: p.blastRadius, basis: p.basis,
    affectedServices: p.affectedServices ?? [], affectedWorkItems: [...new Set([...workItemIds, ...(p.affectedWorkItems ?? [])])].slice(0, 50), affectedTests: p.affectedTests ?? [],
  };
}
