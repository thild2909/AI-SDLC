/**
 * Project runs ("Human as Requester", docs/modules/project-orchestrator.md). A non-technical requester describes a whole
 * product in natural language (+ documents); the platform creates the run and its epic, then the orchestrator's
 * ProjectLifecycle workflow drives the run through `step` calls (ProjectRunService.Step over gRPC). The platform stays
 * the source of truth: the backlog (epic → features → stories), the intake of every story (child WorkItemLifecycle
 * workflows), the Inbox, the autonomy policy + decision log, releases and the delivery package all live here.
 *
 * The epic's orchestration row points at the project workflow (prj-<tenant>-<run>), so the requester's answers /
 * decisions on the epic's Inbox items (project questions, PRD confirmation, backlog acceptance, escalations) are
 * signalled to ProjectLifecycle by the usual LifecycleService.decide path.
 */
import { ulid } from 'ulid';
import type { z } from 'zod';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import type { Principal } from '../common/tx.js';
import { RiskTier, SideEffectClass } from '../common/contracts.js';
import { systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import { projectWorkflowId, type OrchestratorClient } from '../clients/orchestrator.client.js';
import type { ApiFacade, Caller } from '../api/facade.js';
import type { BacklogNode, BacklogService } from '../backlog/backlog.service.js';
import type { DecompositionService } from '../backlog/decompose.js';
import { principalRef, type InboxService } from '../inbox/inbox.service.js';
import type { QuestionPayload } from '../inbox/types.js';
import type { LifecycleService, OrchestrationStore } from '../lifecycle/lifecycle.service.js';
import type { ProjectService } from '../work/projects.service.js';
import type { DeploymentService } from '../deployments/deployments.service.js';
import { decideApproval, type AutonomyContext, type AutonomyMode, type DecisionOutcome } from './autonomy.js';
import type { AutonomyService } from './autonomy.service.js';
import { ACTIVE_RUN_STATUSES, PgProjectRunStore, RUN_STATUSES, type ProjectRunRecord, type RunBudget, type RunStatus } from './store.js';
import type * as T from './types.js';

export interface ProjectRunDeps {
  db: Db; events?: EventSink; clock?: Clock;
  projects: ProjectService; facade: ApiFacade; lifecycle: LifecycleService; orchestrations: OrchestrationStore; orchestrator: OrchestratorClient;
  backlog: BacklogService; decompositions: DecompositionService; inbox: InboxService; autonomy: AutonomyService;
  deployments?: DeploymentService;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
}

/** Story statuses that count as delivered for the project (T2+ stories wait in `releasing` for the project release). */
export const DELIVERED = new Set(['done', 'releasing']);
const TERMINAL_STORY = new Set(['done', 'cancelled', 'rejected', 'rolled_back']);
const DEFAULT_BUDGET: Required<Pick<RunBudget, 'maxRounds' | 'maxReworkPerStory' | 'wipLimit' | 'includeShould'>> = { maxRounds: 2000, maxReworkPerStory: 2, wipLimit: 3, includeShould: true };

/** Rule estimate of a story (the estimator role's `estimate@1` replaces it when available): Fibonacci points. */
export function ruleEstimate(s: { title: string; description: string; priority?: string | null }): { points: number; hours: number; basis: string } {
  const acs = (s.description.match(/^\s*-\s+/gm) ?? []).length;
  const len = s.description.length;
  let raw = 2 + Math.min(acs, 6) + (len > 3000 ? 3 : len > 1200 ? 2 : len > 400 ? 1 : 0) + (/integrat|payment|migrat|auth|report|dashboard|import|export/i.test(`${s.title} ${s.description}`) ? 2 : 0);
  raw = Math.max(1, raw);
  const points = [1, 2, 3, 5, 8, 13].find((f) => f >= raw) ?? 13;
  return { points, hours: points * 4, basis: `rule: ${acs} acceptance criteria, ${len} chars of description` };
}

/** Principal of the requester (decisions / creations attributed to the human who asked for the project). */
export function principalOfRef(ref: string): Principal {
  const i = ref.indexOf(':');
  const kind = i > 0 ? ref.slice(0, i) : 'user';
  const id = i > 0 ? ref.slice(i + 1) : ref;
  return { id, kind: kind === 'user' ? 'human' : kind === 'agent' ? 'agent' : 'service', roles: ['member'] };
}

export interface StoryView {
  workItemId: string; title: string; level: string; priority: string | null; status: string; parentWorkItemId: string | null; dependsOn: string[];
  orchestration: string | null; reworkRound: number; riskTier: string;
  /** Status of the story's WorkItemLifecycle once it ended (`stories` step only; '' = running / unknown). */
  workflowStatus?: string;
}

const flatten = (nodes: BacklogNode[], out: BacklogNode[] = []): BacklogNode[] => { for (const n of nodes) { out.push(n); flatten(n.children, out); } return out; };
const str = (v: unknown, max = 20_000) => (typeof v === 'string' ? v.slice(0, max) : '');
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export class ProjectRunService {
  private readonly store = new PgProjectRunStore();
  private readonly clock: Clock;
  private readonly events: EventSink;
  constructor(private readonly d: ProjectRunDeps) {
    this.clock = d.clock ?? systemClock;
    this.events = d.events ?? nullEventSink;
  }
  private now() { return this.clock.now().toISOString(); }
  private tx<T>(tenantId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> { return this.d.db.withTenant(tenantId, fn); }

  // ================================================================== REST / tRPC (caller-scoped)
  /** POST /v1/projects/{id}:run — creates the run and its epic (+ documents), then starts ProjectLifecycle. */
  async start(c: Caller, projectId: string, input: z.infer<typeof T.StartRunInput>) {
    const project = await this.d.projects.require(c.tenantId, projectId);
    const active = await this.tx(c.tenantId, (tx) => this.store.activeRun(tx, projectId));
    if (active) throw new PlatformError('BUSY', `project ${projectId} already has an active run (${active.runId})`, 'RUN_ACTIVE');
    const request = input.request.trim();
    const title = (input.title?.trim() || request.split(/\r?\n/)[0]!.replace(/^(tôi muốn|i want to|we want to|build|xây dựng)\s+/i, '')).slice(0, 120) || 'Project request';
    const requestedBy = principalRef(c.principal);
    // the epic carries the request + the requirement documents (extracted text reaches every story via parent-goal injection)
    const epic = await this.d.facade.createWorkItem(c, {
      projectId: project.projectId, kind: 'feature', title, description: request, level: 'epic', priority: 'must',
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    });
    const runId = `prun_${ulid().toLowerCase()}`;
    const budget: RunBudget = { ...DEFAULT_BUDGET, ...input.budget, ...(input.budget?.deadlineHours ? { deadlineAt: new Date(this.clock.now().getTime() + input.budget.deadlineHours * 3600_000).toISOString() } : {}) };
    delete (budget as Record<string, unknown>).deadlineHours;
    const at = this.now();
    const run: ProjectRunRecord = {
      runId, tenantId: c.tenantId, projectId, epicWorkItemId: epic.workItemId, title, request, mode: input.mode, status: 'starting', phase: 'intake',
      workflowId: projectWorkflowId(c.tenantId, runId), workflowRunId: null, budget, detail: { phases: [{ phase: 'intake', at }], attachments: (input.attachments ?? []).map((a) => a.filename) },
      delivery: null, prdConfirmedAt: null, prdConfirmedBy: null, statusReason: null, requestedBy, createdAt: at, updatedAt: at, finishedAt: null,
    };
    try {
      await this.tx(c.tenantId, async (tx) => {
        await this.store.insertRun(tx, run);
        await this.events.emit({ eventType: 'project.run_started', tenantId: c.tenantId, projectId, workItemId: epic.workItemId, actor: requestedBy,
          payload: { runId, mode: input.mode, title, epicWorkItemId: epic.workItemId, budget }, idempotencyKey: `project.run_started:${runId}` }, { tenantId: c.tenantId, tx });
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new PlatformError('BUSY', `project ${projectId} already has an active run`, 'RUN_ACTIVE');
      throw e;
    }
    // answers / decisions on the epic's Inbox items are signalled to the project workflow
    await this.d.orchestrations.put(c.tenantId, { workItemId: epic.workItemId, workflowId: run.workflowId!, status: 'submitted', submittedAt: at });
    if (!this.d.orchestrator.startProject) throw new PlatformError('UPSTREAM_TRANSIENT', 'the orchestrator client cannot start projects', 'ORCHESTRATOR_UNAVAILABLE');
    try {
      const ref = await this.d.orchestrator.startProject({ scope: { tenantId: c.tenantId, projectId, principal: requestedBy }, runId, epicWorkItemId: epic.workItemId, title, request, mode: input.mode, budget: budget as Record<string, unknown> });
      await this.tx(c.tenantId, (tx) => this.store.patchRun(tx, runId, { status: 'running', workflowRunId: ref.runId }, this.now()));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await this.tx(c.tenantId, (tx) => this.store.patchRun(tx, runId, { status: 'failed', statusReason: `orchestrator unavailable: ${msg}`.slice(0, 1000), finishedAt: this.now() }, this.now()));
      throw new PlatformError('UPSTREAM_TRANSIENT', `the project workflow could not be started: ${msg}`, 'ORCHESTRATOR_UNAVAILABLE');
    }
    return this.view(c, projectId, runId);
  }

  /** POST /v1/projects/{id}/run:cancel — cancels the active run (signal to the workflow; the run is marked cancelled). */
  async cancel(c: Caller, projectId: string, reason: string) {
    const run = await this.tx(c.tenantId, (tx) => this.store.activeRun(tx, projectId));
    if (!run) throw new PlatformError('NOT_FOUND', `project ${projectId} has no active run`, 'NO_ACTIVE_RUN');
    const by = principalRef(c.principal);
    if (run.workflowId) {
      await this.d.orchestrator.signal({ tenantId: c.tenantId, workflowId: run.workflowId, runId: run.workflowRunId ?? '' }, 'cancel', { reason }, by)
        .catch((e: unknown) => this.d.logger?.warn('project cancel signal failed (run marked cancelled)', { runId: run.runId, error: e instanceof Error ? e.message : String(e) }));
    }
    await this.tx(c.tenantId, async (tx) => {
      await this.store.patchRun(tx, run.runId, { status: 'cancelled', statusReason: `cancelled by ${by}: ${reason}`.slice(0, 1000), finishedAt: this.now() }, this.now());
      await this.events.emit({ eventType: 'project.run_cancelled', tenantId: c.tenantId, projectId, actor: by, payload: { runId: run.runId, reason }, idempotencyKey: `project.run_cancelled:${run.runId}` }, { tenantId: c.tenantId, tx });
    });
    return this.view(c, projectId, run.runId);
  }

  async listRuns(c: Caller, projectId: string) {
    await this.d.projects.require(c.tenantId, projectId);
    return { items: (await this.tx(c.tenantId, (tx) => this.store.listRuns(tx, projectId))).map(runSummary), nextCursor: null as string | null };
  }

  /** GET /v1/projects/{id}/run[?runId=] — run, phase timeline, stories board, questions for the requester, decision log, delivery. */
  async view(c: Caller, projectId: string, runId?: string) {
    const run = await this.tx(c.tenantId, async (tx) => (runId ? this.store.getRun(tx, runId) : (await this.store.listRuns(tx, projectId, 1))[0] ?? null));
    if (!run || run.projectId !== projectId) throw new PlatformError('NOT_FOUND', runId ? `run ${runId} not found in project ${projectId}` : `project ${projectId} has no run`, 'NO_RUN');
    const stories = run.epicWorkItemId ? await this.storyViews(c.tenantId, run.epicWorkItemId, true) : [];
    const ids = new Set([run.epicWorkItemId, ...stories.map((s) => s.workItemId)].filter((x): x is string => !!x));
    const open = (await this.d.inbox.list(c.tenantId, { status: 'open' })).filter((i) => i.workItemId && ids.has(i.workItemId));
    const decisions = await this.d.autonomy.list(c.tenantId, { runId: run.runId, workItemIds: [...ids], limit: 300 });
    const asked = new Set(decisions.filter((d) => d.outcome === 'asked_user' && d.inboxItemId).map((d) => d.inboxItemId!));
    const waiting = open.filter((i) => run.mode === 'supervised' || i.workItemId === run.epicWorkItemId || asked.has(i.itemId)).map((i) => ({
      itemId: i.itemId, kind: i.kind, title: i.title, workItemId: i.workItemId ?? null, createdAt: i.createdAt, slaDueAt: i.slaDueAt,
      ...(i.kind === 'question' ? { question: (i.payload as QuestionPayload).question, options: (i.payload as QuestionPayload).options, recommendedOptionId: (i.payload as QuestionPayload).recommendedOptionId } : {}),
    }));
    const board: Record<string, StoryView[]> = {};
    for (const s of stories.filter((x) => x.level === 'story')) (board[boardColumn(s)] ??= []).push(s);
    return { run: runSummary(run), request: run.request, timeline: run.detail.phases ?? [], detail: { ...run.detail, phases: undefined }, stories, board, waitingForYou: waiting, openItems: open.length, decisions, delivery: run.delivery };
  }

  // ================================================================== ProjectLifecycle steps (gRPC ProjectRunService.Step)
  async step(tenantId: string, runId: string, step: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = await this.tx(tenantId, (tx) => this.store.getRun(tx, runId));
    if (!run) throw new PlatformError('NOT_FOUND', `project run ${runId} not found`, 'NO_RUN');
    switch (step) {
      case 'state': return this.stateOf(run);
      case 'phase': return this.stepPhase(run, input);
      case 'classify': return this.stepClassify(run, input);
      case 'decision': return this.stepDecision(run, input);
      case 'record_prd': return this.patch(run, { detail: { prd: prdSummary(input.spec) } });
      case 'confirm_prd': return this.stepConfirmPrd(run, input);
      case 'decompose': return this.stepDecompose(run, input);
      case 'accept': return this.stepAccept(run, input);
      case 'estimate': return this.stepEstimate(run);
      case 'stories': return { stories: await this.withWorkflowStatus(tenantId, await this.storyViews(tenantId, this.epicOf(run), false)), usage: await this.usage(tenantId, run) };
      case 'submit': return this.stepSubmit(run, input);
      case 'rework': return this.stepRework(run, input);
      case 'acceptance': return this.stepAcceptance(run, input);
      case 'release': return this.stepRelease(run, input);
      case 'release_status': return this.stepReleaseStatus(run, input);
      case 'deliver': return this.stepDeliver(run, input);
      case 'finish': return this.stepFinish(run, input);
      default: throw new PlatformError('BAD_INPUT', `unknown project step '${step}'`, 'UNKNOWN_STEP');
    }
  }

  private epicOf(run: ProjectRunRecord): string {
    if (!run.epicWorkItemId) throw new PlatformError('BAD_INPUT', `run ${run.runId} has no epic`, 'NO_EPIC');
    return run.epicWorkItemId;
  }
  private callerOf(run: ProjectRunRecord): Caller { const p = principalOfRef(run.requestedBy); return { tenantId: run.tenantId, principal: p, roles: p.roles }; }
  private async patch(run: ProjectRunRecord, p: Parameters<PgProjectRunStore['patchRun']>[2], note?: string) {
    await this.tx(run.tenantId, (tx) => this.store.patchRun(tx, run.runId, p, this.now(), note));
    return {};
  }
  private stateOf(run: ProjectRunRecord) {
    return { runId: run.runId, projectId: run.projectId, epicWorkItemId: run.epicWorkItemId, mode: run.mode, status: run.status, phase: run.phase, prdConfirmed: !!run.prdConfirmedAt,
      budget: run.budget, request: run.request, title: run.title, requestedBy: run.requestedBy };
  }
  private autonomyContext(run: ProjectRunRecord, tier?: RiskTier): AutonomyContext {
    return { mode: run.mode, projectId: run.projectId, level: 'epic', prdConfirmed: !!run.prdConfirmedAt, runId: run.runId, ...(run.epicWorkItemId ? { epicId: run.epicWorkItemId } : {}), onBehalfOf: run.requestedBy, ...(tier ? { tier } : {}) };
  }

  private async stepPhase(run: ProjectRunRecord, input: Record<string, unknown>) {
    const phase = str(input.phase, 64);
    if (!phase) throw new PlatformError('BAD_INPUT', 'phase is required');
    const status = str(input.status, 32) as RunStatus;
    if (status && !RUN_STATUSES.includes(status)) throw new PlatformError('BAD_INPUT', `unknown run status ${status}`);
    // a run cancelled by the requester stays cancelled whatever the workflow reports
    const keep = !ACTIVE_RUN_STATUSES.has(run.status) && run.status !== 'starting';
    const detail = input.detail && typeof input.detail === 'object' ? input.detail as Record<string, unknown> : undefined;
    await this.tx(run.tenantId, async (tx) => {
      await this.store.patchRun(tx, run.runId, { ...(phase !== run.phase ? { phase } : {}), ...(status && !keep ? { status } : {}), ...(detail ? { detail } : {}) }, this.now(), str(input.note, 500) || undefined);
      if (phase !== run.phase) await this.events.emit({ eventType: 'project.phase_changed', tenantId: run.tenantId, projectId: run.projectId, ...(run.epicWorkItemId ? { workItemId: run.epicWorkItemId } : {}), actor: 'system:project-orchestrator',
        payload: { runId: run.runId, from: run.phase, to: phase, ...(status ? { status } : {}), ...(input.note ? { note: str(input.note, 500) } : {}) } }, { tenantId: run.tenantId, tx });
    });
    return {};
  }

  /** The platform decides whether a project-level action needs the requester (autonomy policy) and logs policy decisions. */
  private async stepClassify(run: ProjectRunRecord, input: Record<string, unknown>) {
    const action = str(input.action, 200);
    const se = SideEffectClass.safeParse(input.sideEffectClass); const tier = RiskTier.safeParse(input.tier);
    const v = decideApproval(this.autonomyContext(run, tier.success ? tier.data : undefined), { action, ...(se.success ? { sideEffectClass: se.data } : {}) });
    const outcome: DecisionOutcome = v.auto ? 'auto_approved' : 'asked_user';
    if (run.mode === 'requester') {
      await this.d.autonomy.record(run.tenantId, {
        projectId: run.projectId, runId: run.runId, workItemId: run.epicWorkItemId, inboxItemId: null, action, decisionClass: v.classification.decisionClass, subtype: v.classification.subtype ?? null,
        rule: v.rule, outcome, mode: run.mode, reversible: v.classification.reversible, evidence: input.evidence && typeof input.evidence === 'object' ? input.evidence as Record<string, unknown> : {},
        reason: v.reason, decidedBy: 'policy:requester-mode',
      });
    }
    return { decisionClass: v.classification.decisionClass, ...(v.classification.subtype ? { subtype: v.classification.subtype } : {}), rule: v.rule, reversible: v.classification.reversible, needsHuman: !v.auto, reason: v.reason };
  }

  private async stepDecision(run: ProjectRunRecord, input: Record<string, unknown>) {
    const outcome = str(input.outcome, 32) as DecisionOutcome;
    if (!['auto_approved', 'auto_answered', 'auto_resolved', 'asked_user'].includes(outcome)) throw new PlatformError('BAD_INPUT', `unknown outcome ${outcome}`);
    const cls = str(input.decisionClass, 40) || 'business_critical';
    await this.d.autonomy.record(run.tenantId, {
      projectId: run.projectId, runId: run.runId, workItemId: str(input.workItemId, 200) || run.epicWorkItemId, inboxItemId: str(input.inboxItemId, 200) || null, action: str(input.action, 200) || 'project.decision',
      decisionClass: cls as 'business_critical', subtype: (str(input.subtype, 40) || null) as null, rule: str(input.rule, 200) || 'workflow', outcome, mode: run.mode, reversible: input.reversible === true,
      evidence: input.evidence && typeof input.evidence === 'object' ? input.evidence as Record<string, unknown> : {}, reason: str(input.reason, 2000), decidedBy: str(input.decidedBy, 200) || 'system:project-orchestrator',
    });
    return {};
  }

  private async stepConfirmPrd(run: ProjectRunRecord, input: Record<string, unknown>) {
    const by = str(input.by, 200) || run.requestedBy;
    if (run.prdConfirmedAt) return {};
    await this.tx(run.tenantId, async (tx) => {
      await this.store.patchRun(tx, run.runId, { prdConfirmedAt: this.now(), prdConfirmedBy: by }, this.now());
      await this.events.emit({ eventType: 'project.prd_confirmed', tenantId: run.tenantId, projectId: run.projectId, ...(run.epicWorkItemId ? { workItemId: run.epicWorkItemId } : {}), actor: by,
        payload: { runId: run.runId, inboxItemId: str(input.inboxItemId, 200) || null }, idempotencyKey: `project.prd_confirmed:${run.runId}` }, { tenantId: run.tenantId, tx });
    });
    return {};
  }

  private async stepDecompose(run: ProjectRunRecord, input: Record<string, unknown>) {
    const workItemId = str(input.workItemId, 200) || this.epicOf(run);
    const childLevel = input.childLevel === 'story' ? 'story' : 'feature';
    // idempotent: an open proposal of the same level is reused (a retried activity never asks the Product Agent twice)
    const existing = (await this.d.decompositions.list(run.tenantId, workItemId)).find((p) => p.status === 'proposed' && p.childLevel === childLevel);
    const r = existing ?? await this.d.decompositions.propose(run.tenantId, run.requestedBy, workItemId, { childLevel, ...(typeof input.maxItems === 'number' ? { maxItems: input.maxItems } : {}) });
    return { proposalId: r.proposalId, decidedBy: r.decidedBy, items: r.items.map((i) => ({ ref: i.ref, title: i.title, priority: i.priority, dependsOn: i.dependsOn, acceptanceCriteria: i.acceptanceCriteria.length })), notes: r.notes };
  }

  private async stepAccept(run: ProjectRunRecord, input: Record<string, unknown>) {
    const workItemId = str(input.workItemId, 200) || this.epicOf(run);
    const proposalId = str(input.proposalId, 200);
    const rec = await this.d.decompositions.get(run.tenantId, workItemId, proposalId);
    if (rec.status === 'accepted') return { created: Object.entries(rec.createdItems).map(([ref, id]) => ({ ref, workItemId: id })) };
    const refs = strs(input.refs).length ? strs(input.refs) : rec.items.filter((i) => i.priority !== 'wont').map((i) => i.ref);
    if (!refs.length) return { created: [] };
    // stories are created without submission: the project scheduler submits them (priority, dependencies, WIP limit)
    const r = await this.d.facade.acceptDecomposition(this.callerOf(run), workItemId, proposalId, { items: refs.slice(0, 30), start: false });
    return { created: r.created.map((x) => ({ ref: x.ref, workItemId: x.workItemId })) };
  }

  private async stepEstimate(run: ProjectRunRecord) {
    const stories = (await this.storyNodes(run.tenantId, this.epicOf(run))).filter((n) => n.level === 'story');
    const estimates = stories.map((n) => ({ workItemId: n.item.workItemId, title: n.item.title, ...ruleEstimate({ title: n.item.title, description: n.item.description ?? '', priority: n.item.priority ?? null }) }));
    const totalPoints = estimates.reduce((a, e) => a + e.points, 0);
    const out = { estimates, totalPoints, totalHours: totalPoints * 4, estimatedBy: 'rule' };
    await this.patch(run, { detail: { estimates: out } });
    return out;
  }

  private async stepRework(run: ProjectRunRecord, input: Record<string, unknown>) {
    const o = await this.d.lifecycle.rework(run.tenantId, str(input.workItemId, 200), principalOfRef(run.requestedBy), str(input.feedback, 4000) || 'Rework requested by the project orchestrator.');
    return { orchestration: o.status, round: o.reworkRound ?? 0 };
  }

  /** Project acceptance (rule over the backlog): every must story delivered, every feature with must/should stories covered. */
  private async stepAcceptance(run: ProjectRunRecord, input: Record<string, unknown>) {
    const nodes = await this.storyNodes(run.tenantId, this.epicOf(run));
    const stories = nodes.filter((n) => n.level === 'story');
    const must = stories.filter((n) => (n.item.priority ?? 'must') === 'must');
    const mustDone = must.filter((n) => DELIVERED.has(n.item.status));
    const should = stories.filter((n) => n.item.priority === 'should');
    const uncovered: string[] = []; const notes: string[] = [];
    for (const f of nodes.filter((n) => n.level === 'feature')) {
      const fs = flatten(f.children).filter((n) => n.level === 'story' && ['must', 'should', undefined, null].includes(n.item.priority as string | undefined));
      if (fs.length && !fs.some((n) => DELIVERED.has(n.item.status))) uncovered.push(`${f.item.workItemId} ${f.item.title}`);
    }
    if (input.includeShould !== false) {
      const missing = should.filter((n) => !DELIVERED.has(n.item.status));
      if (missing.length) notes.push(`${missing.length} should-have stor${missing.length === 1 ? 'y' : 'ies'} not delivered (time / budget)`);
    }
    if (!stories.length) notes.push('no stories in the backlog');
    const out = { passed: stories.length > 0 && mustDone.length === must.length && uncovered.length === 0, mustTotal: must.length, mustDone: mustDone.length, storiesTotal: stories.length,
      storiesDelivered: stories.filter((n) => DELIVERED.has(n.item.status)).length, uncovered, notes };
    await this.patch(run, { detail: { acceptance: out } });
    return out;
  }

  /** Release of the delivered stories to the project's production environment (the deployment approval is the requester's). */
  private async stepRelease(run: ProjectRunRecord, input: Record<string, unknown>) {
    const prior = (run.detail.release ?? null) as Record<string, unknown> | null;
    if (prior && typeof prior.releaseId === 'string' && prior.status !== 'blocked') return prior;
    const dep = this.d.deployments;
    const skipped = async (reason: string) => { const r = { status: 'skipped', reason }; await this.patch(run, { detail: { release: r } }); return r; };
    if (!dep) return skipped('the deployments module is not enabled');
    const envs = (await dep.listEnvironments(run.tenantId, run.projectId)).filter((e) => !e.archivedAt).sort((a, b) => a.position - b.position);
    if (!envs.length) return skipped('no deployment environment is configured for the project (add one in Deployments)');
    const target = envs.find((e) => e.kind === 'production') ?? envs[envs.length - 1]!;
    const ids = strs(input.workItemIds);
    if (!ids.length) return skipped('no delivered story to release');
    try {
      const n = Number((run.detail.releaseAttempts as number | undefined) ?? 0) + 1;
      const rel = await dep.createRelease(run.tenantId, run.requestedBy, { projectId: run.projectId, version: `prj-${run.runId.slice(-8)}.${n}`, title: `${run.title}`.slice(0, 200), notes: '', workItemIds: ids.slice(0, 200), artifacts: [] });
      await this.patch(run, { detail: { releaseAttempts: n } });
      await dep.submitRelease(run.tenantId, principalOfRef(run.requestedBy), { id: rel.releaseId, environmentId: target.environmentId });
      const r = { status: 'submitted', releaseId: rel.releaseId, environmentId: target.environmentId, environment: target.name, environmentKind: target.kind };
      await this.patch(run, { detail: { release: r } });
      return r;
    } catch (e) {
      const r = { status: 'blocked', reason: e instanceof Error ? e.message.slice(0, 1000) : String(e), environment: target.name };
      await this.patch(run, { detail: { release: r } });
      return r;
    }
  }

  private async stepReleaseStatus(run: ProjectRunRecord, input: Record<string, unknown>) {
    const id = str(input.releaseId, 200);
    if (!id || !this.d.deployments) return { status: 'unknown' };
    const r = await this.d.deployments.getRelease(run.tenantId, id) as unknown as { status: string; version?: string };
    return { status: r.status, version: r.version ?? null };
  }

  private async stepDeliver(run: ProjectRunRecord, input: Record<string, unknown>) {
    const pkg = (input.package && typeof input.package === 'object' ? input.package : {}) as Record<string, unknown>;
    const stories = run.epicWorkItemId ? await this.storyViews(run.tenantId, run.epicWorkItemId, true) : [];
    const decisions = await this.d.autonomy.list(run.tenantId, { runId: run.runId, limit: 1000 });
    const usage = await this.usage(run.tenantId, run);
    const delivery = {
      ...pkg, runId: run.runId, title: run.title, request: run.request, mode: run.mode, generatedAt: this.now(),
      prd: run.detail.prd ?? null, estimates: run.detail.estimates ?? null, acceptance: run.detail.acceptance ?? null, release: run.detail.release ?? null,
      stories: stories.map((s) => ({ workItemId: s.workItemId, title: s.title, level: s.level, priority: s.priority, status: s.status, parentWorkItemId: s.parentWorkItemId })),
      traceability: { epic: run.epicWorkItemId, features: stories.filter((s) => s.level === 'feature').map((f) => ({ workItemId: f.workItemId, title: f.title, stories: stories.filter((s) => s.parentWorkItemId === f.workItemId).map((s) => s.workItemId) })) },
      decisions: { total: decisions.length, autoDecided: decisions.filter((d) => d.outcome !== 'asked_user').length, askedUser: decisions.filter((d) => d.outcome === 'asked_user').length },
      usage, links: { backlog: `/backlog/${run.epicWorkItemId}`, run: `/projects/${run.projectId}/run`, deployments: `/deployments?projectId=${run.projectId}`, monitoring: `/monitoring?projectId=${run.projectId}` },
    };
    await this.tx(run.tenantId, async (tx) => {
      await this.store.patchRun(tx, run.runId, { delivery }, this.now());
      await this.events.emit({ eventType: 'project.delivered', tenantId: run.tenantId, projectId: run.projectId, ...(run.epicWorkItemId ? { workItemId: run.epicWorkItemId } : {}), actor: 'system:project-orchestrator',
        payload: { runId: run.runId, stories: stories.length, delivered: stories.filter((s) => DELIVERED.has(s.status)).length, release: run.detail.release ?? null }, idempotencyKey: `project.delivered:${run.runId}` }, { tenantId: run.tenantId, tx });
    });
    return { delivered: true };
  }

  private async stepFinish(run: ProjectRunRecord, input: Record<string, unknown>) {
    const status = str(input.status, 32) as RunStatus;
    if (!['done', 'failed', 'cancelled', 'stopped'].includes(status)) throw new PlatformError('BAD_INPUT', `finish status must be done | failed | cancelled | stopped`);
    if (!ACTIVE_RUN_STATUSES.has(run.status)) return {}; // already settled (e.g. cancelled by the requester)
    await this.tx(run.tenantId, async (tx) => {
      await this.store.patchRun(tx, run.runId, { status, phase: status === 'done' ? 'delivered' : status, statusReason: str(input.reason, 1000) || null, finishedAt: this.now() }, this.now(), str(input.reason, 500) || undefined);
      await this.events.emit({ eventType: 'project.run_finished', tenantId: run.tenantId, projectId: run.projectId, ...(run.epicWorkItemId ? { workItemId: run.epicWorkItemId } : {}), actor: 'system:project-orchestrator',
        payload: { runId: run.runId, status, reason: str(input.reason, 1000) || null }, idempotencyKey: `project.run_finished:${run.runId}` }, { tenantId: run.tenantId, tx });
    });
    return {};
  }

  // ================================================================== helpers
  private async stepSubmit(run: ProjectRunRecord, input: Record<string, unknown>) {
    try {
      return { orchestration: (await this.d.lifecycle.submitOrHold(run.tenantId, str(input.workItemId, 200), principalOfRef(run.requestedBy))).status };
    } catch (e) {
      // a business refusal (dependencies reopened, not a story…) is reported to the scheduler, never retried blindly
      if (e instanceof PlatformError) return { orchestration: 'refused', error: e.message.slice(0, 1000) };
      throw e;
    }
  }

  /** In-progress stories whose WorkItemLifecycle ended (changes requested, failed…) get the workflow's final status. */
  private async withWorkflowStatus(tenantId: string, stories: StoryView[]): Promise<StoryView[]> {
    const out: StoryView[] = [];
    for (const s of stories) {
      if (s.level !== 'story' || s.orchestration !== 'submitted' || DELIVERED.has(s.status) || TERMINAL_STORY.has(s.status) || s.status === 'intake') { out.push(s); continue; }
      const o = await this.d.orchestrations.get(tenantId, s.workItemId);
      let workflowStatus = '';
      if (o?.workflowId) {
        try {
          const st = await this.d.orchestrator.describe({ tenantId, workflowId: o.workflowId, runId: o.runId ?? '' });
          if (st.status && st.status !== 'running' && st.status !== 'RUNNING') workflowStatus = st.status;
        } catch { /* unknown: treated as running */ }
      }
      out.push({ ...s, workflowStatus });
    }
    return out;
  }

  private async storyNodes(tenantId: string, epicId: string): Promise<BacklogNode[]> {
    const t = await this.d.backlog.tree(tenantId, { rootId: epicId });
    return flatten(t.roots).filter((n) => n.item.workItemId !== epicId);
  }

  private async storyViews(tenantId: string, epicId: string, withContainers: boolean): Promise<StoryView[]> {
    const nodes = (await this.storyNodes(tenantId, epicId)).filter((n) => withContainers || n.level === 'story');
    const out: StoryView[] = [];
    for (const n of nodes) {
      const o = n.level === 'story' ? await this.d.orchestrations.get(tenantId, n.item.workItemId) : null;
      out.push({ workItemId: n.item.workItemId, title: n.item.title, level: n.level, priority: n.item.priority ?? null, status: n.item.status, parentWorkItemId: n.item.parentWorkItemId ?? null,
        dependsOn: n.dependsOn, orchestration: o?.status ?? null, reworkRound: o?.reworkRound ?? 0, riskTier: n.item.riskTier });
    }
    return out;
  }

  /** Tokens / USD spent by the run's stories (work-item budgets, else their tasks' budgets). Best effort. */
  private async usage(tenantId: string, run: ProjectRunRecord): Promise<{ tokens: number; usd: number }> {
    if (!run.epicWorkItemId) return { tokens: 0, usd: 0 };
    try {
      const ids = (await this.storyNodes(tenantId, run.epicWorkItemId)).map((n) => n.item.workItemId);
      if (!ids.length) return { tokens: 0, usd: 0 };
      return await this.tx(tenantId, async (tx) => {
        const wi = (await tx.query<{ tokens: string; usd: string }>(`SELECT COALESCE(SUM(spent_tokens),0) AS tokens, COALESCE(SUM(spent_usd),0) AS usd FROM exec.budgets WHERE scope_kind = 'work_item' AND scope_id = ANY($1)`, [ids])).rows[0];
        if (wi && (Number(wi.tokens) > 0 || Number(wi.usd) > 0)) return { tokens: Number(wi.tokens), usd: Number(wi.usd) };
        const t = (await tx.query<{ tokens: string; usd: string }>(`SELECT COALESCE(SUM(b.spent_tokens),0) AS tokens, COALESCE(SUM(b.spent_usd),0) AS usd FROM exec.budgets b JOIN work.tasks t ON t.task_id = b.scope_id
          WHERE b.scope_kind = 'task' AND t.work_item_id = ANY($1)`, [ids])).rows[0];
        return { tokens: Number(t?.tokens ?? 0), usd: Number(t?.usd ?? 0) };
      });
    } catch (e) {
      this.d.logger?.warn('project usage unavailable', { runId: run.runId, error: e instanceof Error ? e.message : String(e) });
      return { tokens: 0, usd: 0 };
    }
  }
}

function boardColumn(s: StoryView): string {
  if (s.status === 'done') return 'done';
  if (TERMINAL_STORY.has(s.status)) return 'stopped';
  if (s.status === 'releasing') return 'releasing';
  if (s.status === 'intake' && s.orchestration !== 'submitted') return s.orchestration === 'held_dependencies' ? 'blocked' : 'backlog';
  if (['verifying', 'awaiting_approval'].includes(s.status)) return 'review';
  return 'in_progress';
}

export function runSummary(r: ProjectRunRecord) {
  return { runId: r.runId, projectId: r.projectId, epicWorkItemId: r.epicWorkItemId, title: r.title, mode: r.mode as AutonomyMode, status: r.status, phase: r.phase, budget: r.budget,
    prdConfirmedAt: r.prdConfirmedAt, prdConfirmedBy: r.prdConfirmedBy, statusReason: r.statusReason, requestedBy: r.requestedBy, workflowId: r.workflowId, createdAt: r.createdAt, updatedAt: r.updatedAt, finishedAt: r.finishedAt };
}

/** PRD summary kept on the run (bounded): goal, requirements, acceptance, non-goals, constraints, open questions. */
export function prdSummary(spec: unknown): Record<string, unknown> {
  const s = (spec && typeof spec === 'object' ? spec : {}) as Record<string, unknown>;
  const list = (v: unknown, n = 60) => (Array.isArray(v) ? v.slice(0, n) : []);
  return { specId: s.spec_id ?? s.specId ?? null, version: s.version ?? null, goal: str(s.goal, 4000), requirements: list(s.requirements), acceptance: list(s.acceptance), nonGoals: list(s.non_goals ?? s.nonGoals),
    constraints: list(s.constraints), behaviors: list(s.behaviors_ears ?? s.behaviors), openQuestions: list(s.open_questions ?? s.openQuestions, 20) };
}
