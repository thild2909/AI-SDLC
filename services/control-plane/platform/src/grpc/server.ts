/**
 * gRPC servers for msn.platform.v1 PolicyService, EvidenceService, WorkService, InboxService, EventService
 * (@grpc/grpc-js + @grpc/proto-loader on the repo api/proto/). Tenancy comes from the request scope (internal callers);
 * an optional bearer token (MSN_GRPC_TOKEN) authenticates callers until mTLS is in place.
 * Domain errors: RPCs returning msn.common.v1.Error answer in-band; others fail with a status whose
 * `grpc-status-details-bin` carries msn.common.v1.Error.
 */
import { USAGE_EVENT, type UsageAccrual } from '../harness-ops/usage.js';
import * as grpc from '@grpc/grpc-js';
import { timingSafeEqual } from 'node:crypto';
import { Gate, TaskStatus, WorkItemStatus, type EvidenceInputLike } from '../common/contracts.js';
import { PlatformError, isPlatformError } from '../common/errors.js';
import type { ActorKind } from '../common/tx.js';
import type { PgEventStore } from '../events/event-store.js';
import type { EvidenceService } from '../evidence/evidence.service.js';
import { TargetKind } from '../evidence/core.js';
import { checkMethod } from '../evidence/evidence.service.js';
import type { InboxService } from '../inbox/inbox.service.js';
import type { InterventionLogger } from '../inbox/interventions.js';
import { EscalationSource, type EscalationPayload } from '../inbox/types.js';
import type { LifecycleService } from '../lifecycle/lifecycle.service.js';
import type { Metrics } from '../metrics/metrics.js';
import type { PolicyService } from '../policy/policy.service.js';
import type { WorkItemService } from '../work/work-items.service.js';
import type { WorkflowService } from '../work/workflows.service.js';
import type { SpecService } from '../work/specs.service.js';
import type { DeploymentService } from '../deployments/deployments.service.js';
import { releaseServiceHandlers } from '../deployments/grpc.js';
import type { ReviewReadiness } from '../reviews/readiness.js';
import { mergeSkipped, previewUnavailable, type ResultPullRequests } from '../reviews/result-pr.js';
import {
  OK_ERROR, autonomyFromProto, decidedByToProto, errorToProto, jsonToStruct, proofToProto, riskTierFromProto, roleFromProto, sideEffectFromProto, structToJson,
  type ProtoStruct,
} from './codec.js';
import { loadProtos, serviceCtor } from './proto.js';
import type { ImpactPort } from '../impact/impact.service.js';
import { maxRadius, packageImpact, reportDigest, type BlastRadius, type ImpactReport } from '../impact/model.js';
import { toServiceError } from './status.js';
import { DELIVERABLE_EVENT } from '../deliverables/catalog.js';
import type { DeliverableRecorder } from '../deliverables/service.js';

export interface GrpcDeps {
  policy: PolicyService; evidence: EvidenceService; workItems: WorkItemService; workflows: WorkflowService; specs: SpecService; inbox: InboxService;
  interventions: InterventionLogger; lifecycle: LifecycleService; events: PgEventStore; metrics?: Metrics; token?: string;
  /** Deployments (release management): serves msn.platform.v1.ReleaseService when wired. */
  deployments?: DeploymentService;
  /** Cost accounting: `usage.recorded` events are appended together with their budget charge (harness-ops/usage.ts). */
  usage?: Pick<UsageAccrual, 'append'>;
  /** Rendezvous with the async change review (reviews/readiness.ts) before task gates are evaluated. */
  reviewReadiness?: Pick<ReviewReadiness, 'awaitTask'>;
  /** SDLC stage 5: the work item result pull request (reviews/result-pr.ts) behind WorkService.OpenResultPullRequest. */
  resultPullRequests?: Pick<ResultPullRequests, 'open'> & Partial<Pick<ResultPullRequests, 'refresh' | 'merge' | 'preview'>>;
  /** Max wait for an in-flight review analysis in EvaluateGates (default 25 s; the orchestrator's activity timeout is 30 s). */
  reviewWaitMs?: number;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
  /** Knowledge Graph change impact for orchestrator approval packages (basis graph | heuristic), like deploy / architecture approvals. */
  impact?: ImpactPort;
}

type ApprovalImpact = { summary: string; affectedComponents: string[]; blastRadius?: BlastRadius; basis?: 'graph' | 'heuristic'; affectedServices?: string[]; affectedWorkItems?: string[]; affectedTests?: string[] };
/**
 * Enriches an orchestrator approval's impact with the graph analysis: graph basis ⇒ graph dependents (services, work
 * items, tests; components merged with the caller's) and a blast radius never below the caller's; otherwise the
 * caller's own radius stays (basis `heuristic`).
 */
export function enrichApprovalImpact(impact: ApprovalImpact, graph: ImpactReport | null, workItemIds: readonly string[] = []): ApprovalImpact {
  const callerRadius = impact.blastRadius;
  const pi = packageImpact(graph, callerRadius ?? 'low', callerRadius ?? 'low');
  if (pi.basis !== 'graph') return { ...impact, basis: 'heuristic' };
  return {
    ...impact, basis: 'graph', blastRadius: callerRadius ? maxRadius(pi.blastRadius, callerRadius) : pi.blastRadius,
    affectedComponents: [...new Set([...impact.affectedComponents, ...(pi.graphComponents ?? [])])].slice(0, 50),
    affectedServices: pi.affectedServices ?? [], affectedWorkItems: [...new Set([...workItemIds, ...(pi.affectedWorkItems ?? [])])].slice(0, 50), affectedTests: pi.affectedTests ?? [],
  };
}
/** Task gates fed by the change review's evidence (G2 secret_scan / static analysis, G4, GD). */
const REVIEW_FED_GATES: ReadonlySet<string> = new Set(['G2', 'G4', 'GD']);
export type Scope = { tenantId?: string; projectId?: string; principal?: string; role?: string };
type Req = Record<string, unknown>;
const ACTOR_KINDS: readonly ActorKind[] = ['orchestrator', 'harness', 'agent', 'human', 'system'];
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const HARNESS_EVIDENCE_KINDS = new Set(['sandbox_attestation', 'check_result', 'entropy_report', 'harness_completion', 'workspace_diff']);
/**
 * `{kind:'discovery_brief', work_item_id, tier, round, ready, phase, gaps[], required_topics[], brief_topics[]}` from the
 * Go orchestrator (wil-g0-evaluation) → G0 input evidence (subject + verification binding = the work item). params hold
 * only the tier, so every sign-off round's brief is a new version of the same lineage (the latest one speaks); the open
 * gaps become `DISCOVERY_GAP` limitations and the topic coverage the evidence coverage. A brief with open gaps (or one the
 * AI did not mark ready) is `blocked` — never a pass (docs/00 §4 inv. 3).
 */
export function discoveryBriefEvidence(raw: Record<string, unknown>, scope: Scope, principal: string): { input: EvidenceInputLike; bind: Array<{ kind: string; id: string; role: 'verification' }> } {
  const wi = str(raw.work_item_id);
  if (!wi) throw new PlatformError('BAD_INPUT', 'discovery_brief evidence requires work_item_id');
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x)).filter((x) => x.trim() !== '') : []);
  const gaps = list(raw.gaps); const required = list(raw.required_topics);
  const ready = raw.ready === true && gaps.length === 0;
  const gapTopics = new Set(gaps.map((g) => g.split(':')[0]!.trim()));
  const covered = required.filter((t) => !gapTopics.has(t)).length;
  const round = Number(raw.round ?? 0);
  return {
    input: {
      tenantId: str(scope.tenantId), projectId: str(scope.projectId) || 'unknown', subject: { kind: 'work_item', id: wi }, operation: 'discovery_brief', method: 'discovery_brief',
      params: { tier: str(raw.tier) }, result: ready ? 'passed' : 'blocked', confidence: 'derived', authority: 'outside_service', producer: { principal },
      ...(required.length ? { coverage: { status: ready ? 'complete' as const : 'partial' as const, examined: covered, total: required.length } } : {}),
      limitations: gaps.map((g) => ({ code: 'DISCOVERY_GAP', message: g })),
      links: [`work_item:${wi}`, `round:${Number.isFinite(round) ? round : 0}`, ...(str(raw.phase) ? [`phase:${str(raw.phase)}`] : [])],
      summary: `discovery brief round ${round}: ${ready ? 'ready' : `${gaps.length} open gap(s)`}; topics ${list(raw.brief_topics).join(', ') || '-'}`,
    },
    bind: [{ kind: TargetKind.WORK_ITEM, id: wi, role: 'verification' }],
  };
}

const isHarnessEvidence = (raw: Record<string, unknown>) => raw.produced_by === 'harness' && HARNESS_EVIDENCE_KINDS.has(str(raw.kind));
/** Check methods (P3) whose task-level run (no `:<AC>` suffix) is bound as proof to every AC of the task. */
const TASK_WIDE_AC_PROOF_METHODS: ReadonlySet<string> = new Set(['integration_test', 'api_test', 'e2e']);
/** Diagnosis keys only the harness sets on its escalations (controller.escalate): marks them `origin: 'harness'`. */
const HARNESS_DIAGNOSIS_KEYS = ['agent_run_id', 'session_id'] as const;
const ESCALATION_LABELS: Record<string, string> = { retry: 'Retry', cancel: 'Cancel', replan: 'Re-plan', rework: 'Rework', acknowledge: 'Acknowledge' };
const camel = (s: string) => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

function tenantOf(t: unknown): string {
  if (typeof t !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(t)) throw new PlatformError('BAD_INPUT', 'tenant_id is required');
  return t;
}
function actorKind(v: unknown): ActorKind {
  const k = str(v).toLowerCase() as ActorKind;
  if (!ACTOR_KINDS.includes(k)) throw new PlatformError('BAD_INPUT', `unknown actor_kind '${String(v)}'`);
  return k;
}
/** snake_case keys → camelCase (top level + one nested level), used for Struct payloads from Go/Python. */
function camelize(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[camel(k)] = v && typeof v === 'object' && !Array.isArray(v) && !['params', 'payload', 'details', 'diagnosis'].includes(k) ? camelize(v as Record<string, unknown>) : v;
  return out;
}

export type UnaryWrap = <T>(method: string, fn: (req: Req) => Promise<T>) => grpc.handleUnaryCall<Req, T>;

export class PlatformGrpcServer {
  private server?: grpc.Server;
  private port = 0;
  private readonly extra: Array<{ path: string; make: (wrap: UnaryWrap) => Record<string, unknown> }> = [];
  /** SDLC deliverables capture (DeliverablesModule): attached after construction, best effort. */
  private deliverables?: DeliverableRecorder;
  constructor(private readonly d: GrpcDeps, private readonly protoDir: string) {}

  /** Deliverables module: records `deliverable.recorded` events and harness role outputs (idempotent, failures logged). */
  attachDeliverables(recorder: DeliverableRecorder): void { this.deliverables = recorder; }

  /** Best-effort deliverable capture: a failure is logged, never fails the RPC. */
  private async captureDeliverable(what: string, tenantId: string, fn: (r: DeliverableRecorder) => Promise<unknown>): Promise<void> {
    if (!this.deliverables) return;
    try { await fn(this.deliverables); } catch (e) {
      this.d.logger?.warn('deliverable capture failed (best effort)', { what, tenantId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Full harness role output of a `harness_completion` (before the evidence summary cut) → deliverable source. */
  private async captureHarnessOutput(tenantId: string, raw: Record<string, unknown>, evidenceId: string, scope: Scope): Promise<void> {
    if (!this.deliverables || str(raw.kind) !== 'harness_completion' || !raw.data || typeof raw.data !== 'object') return;
    const data = raw.data as Record<string, unknown>;
    if (!str(data.output_schema) || (!data.design_artifact && !data.api_spec)) return;
    const taskId = str(raw.task_id);
    await this.captureDeliverable('harness_completion', tenantId, async (rec) => {
      const workItemId = str(raw.work_item_id) || (await this.d.workflows.getTask(tenantId, taskId)).workItemId;
      await rec.recordHarness(tenantId, { workItemId, projectId: str(scope.projectId) || null, taskId, evidenceId, data });
    });
  }

  /** Modules add their own services before start (project-runs: msn.platform.v1.ProjectRunService). Same auth + metrics. */
  register(path: string, make: (wrap: UnaryWrap) => Record<string, unknown>): void { this.extra.push({ path, make }); }

  get boundPort() { return this.port; }

  private wrap<T>(service: string, method: string, fn: (req: Req, call: grpc.ServerUnaryCall<Req, T>) => Promise<T>): grpc.handleUnaryCall<Req, T> {
    return (call, cb) => {
      const t0 = process.hrtime.bigint();
      const done = (code: string) => this.d.metrics?.grpcDuration.observe({ rpc_service: service, rpc_method: method, rpc_grpc_status_code: code }, Number(process.hrtime.bigint() - t0) / 1e9);
      if (this.d.token) {
        const got = String(call.metadata.get('authorization')[0] ?? '').replace(/^Bearer\s+/i, '');
        const a = Buffer.from(got); const b = Buffer.from(this.d.token);
        if (a.length !== b.length || !timingSafeEqual(a, b)) { done('16'); cb(toServiceError(new PlatformError('NEED_LOGIN', 'missing or invalid gRPC bearer token')) as grpc.ServiceError, null); return; }
      }
      fn(call.request, call).then((r) => { done('0'); cb(null, r); }, (e: unknown) => {
        const se = toServiceError(e);
        done(String(se.code));
        cb(se as grpc.ServiceError, null);
      });
    };
  }
  /** For RPCs whose response IS msn.common.v1.Error: domain errors in-band, unexpected ones as gRPC status. */
  private inband(fn: (req: Req) => Promise<void>) {
    return async (req: Req) => {
      try { await fn(req); return OK_ERROR; } catch (e) {
        if (isPlatformError(e) || (e as { name?: string })?.name === 'ZodError') return errorToProto(e);
        throw e;
      }
    };
  }

  handlers() {
    const d = this.d;
    const policy = {
      Evaluate: this.wrap('PolicyService', 'Evaluate', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const ev = await d.policy.evaluate({
          phase: str(r.phase), tenantId: tenantOf(scope.tenantId), principal: str(scope.principal), sessionId: str(r.sessionId), action: str(r.action), resource: str(r.resource),
          ...(scope.projectId ? { projectId: scope.projectId } : {}), ...(roleFromProto(scope.role) ? { role: roleFromProto(scope.role)! } : {}), ...(str(r.taskId) ? { taskId: str(r.taskId) } : {}),
          ...(autonomyFromProto(r.autonomy) ? { autonomy: autonomyFromProto(r.autonomy)! } : {}), ...(riskTierFromProto(r.riskTier) ? { riskTier: riskTierFromProto(r.riskTier)! } : {}),
          ...(str(r.capability) ? { capability: str(r.capability) } : {}), args: structToJson(r.args as ProtoStruct), effects: (r.effects as string[]) ?? [],
          ...(sideEffectFromProto(r.sideEffectClass) ? { sideEffectClass: sideEffectFromProto(r.sideEffectClass)! } : {}),
          allowedCapabilities: (r.allowedCapabilities as string[]) ?? [], ...(str(r.content) ? { content: str(r.content) } : {}),
        });
        d.metrics?.policyDecisions.inc({ phase: ev.decision.phase, verdict: ev.verdict });
        const dec = ev.decision;
        return { decisionId: dec.decisionId, verdict: dec.verdict, decidedBy: decidedByToProto(dec.decidedBy), decidingPolicies: dec.decidingPolicies, reason: dec.reason, labels: dec.labels, riskScore: dec.riskScore,
          transformedContent: dec.transformed === undefined ? '' : typeof dec.transformed === 'string' ? dec.transformed : JSON.stringify(dec.transformed), bundleVersion: dec.policyBundleVersion };
      }),
      ResolveAsk: this.wrap('PolicyService', 'ResolveAsk', async (r) => {
        if (!str(r.approver)) throw new PlatformError('BAD_INPUT', 'approver is required');
        const dec = await d.policy.resolveAsk(tenantOf(r.tenantId), str(r.decisionId), r.approved === true, str(r.approver));
        return { decisionId: dec.decisionId, verdict: dec.verdict, decidedBy: decidedByToProto(dec.decidedBy), decidingPolicies: dec.decidingPolicies, reason: dec.reason, labels: dec.labels, riskScore: dec.riskScore, transformedContent: '', bundleVersion: dec.policyBundleVersion };
      }),
    };

    const evidence = {
      Record: this.wrap('EvidenceService', 'Record', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const raw = structToJson(r.evidence as ProtoStruct);
        const { input, bind } = isHarnessEvidence(raw) ? await this.harnessEvidence(tenantId, raw, scope) : this.toEvidenceInput(raw, scope);
        const ev = await d.evidence.record(tenantId, input);
        for (const b of bind) await d.evidence.bind(tenantId, ev.evidenceId, { kind: b.kind, id: b.id }, b.role);
        if (isHarnessEvidence(raw)) await this.captureHarnessOutput(tenantId, raw, ev.evidenceId, scope);
        return { evidenceId: ev.evidenceId, evidenceVersion: ev.evidenceVersion };
      }),
      Bind: this.wrap('EvidenceService', 'Bind', this.inband(async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        await d.evidence.bind(tenantOf(scope.tenantId), str(r.evidenceId), { kind: str(r.targetKind), id: str(r.targetId) }, (str(r.role) || 'proof') as 'proof');
      })),
      EvaluateGates: this.wrap('EvidenceService', 'EvaluateGates', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const requested = ((r.gates as string[]) ?? []).filter(Boolean);
        // Gate ids G0–G6/GD are evaluated by the gate engine; anything else (`lint`, `unit:AC-1`, or `check:<id>`) is a
        // harness required-check id answered from check_result evidence bound to the task (not_run ≠ passed).
        const checks = requested.filter((g) => !Gate.safeParse(g).success).map((g) => (g.startsWith('check:') ? g.slice(6) : g));
        const gates = requested.filter((g) => Gate.safeParse(g).success).map((g) => Gate.parse(g));
        if (checks.length && !str(r.taskId)) throw new PlatformError('BAD_INPUT', `unknown gate ${checks[0]} (check ids need task_id)`);
        const tier = riskTierFromProto(r.tier);
        // the change review of the task's latest workspace diff records G2/G4/GD evidence asynchronously: wait for the
        // in-flight deterministic analysis (bounded below the orchestrator's 30 s activity timeout) — reviews/readiness.ts
        if (str(r.taskId) && (!gates.length || gates.some((g) => REVIEW_FED_GATES.has(g))) && this.d.reviewReadiness) {
          const ready = await this.d.reviewReadiness.awaitTask(tenantOf(scope.tenantId), str(r.taskId), this.d.reviewWaitMs ?? 25_000);
          if (!ready) this.d.logger?.warn('review analysis still running after the wait; evaluating gates without it', { taskId: str(r.taskId) });
        }
        // GQ of a work item reads the result PR's human approvals + CI (stage 5/7): refresh them from GitHub first
        if (!str(r.taskId) && str(r.workItemId) && (!gates.length || gates.includes('GQ')) && d.resultPullRequests?.refresh) {
          await d.resultPullRequests.refresh(tenantOf(scope.tenantId), str(r.workItemId));
        }
        const checkResults = checks.length ? await d.evidence.checkStatuses(tenantOf(scope.tenantId), str(r.taskId), checks) : [];
        if (!gates.length && checks.length) {
          return { gates: checkResults.map((c) => ({ gate: c.gate, status: c.status, proofLevel: 0, evidenceIds: c.evidenceIds, reasons: c.reasons })), allPassed: checkResults.every((c) => c.status === 'passed'), summaryHash: '' };
        }
        const res = await d.evidence.evaluateGates(tenantOf(scope.tenantId), { ...(str(r.taskId) ? { taskId: str(r.taskId) } : {}), ...(str(r.workItemId) ? { workItemId: str(r.workItemId) } : {}) }, { ...(gates.length ? { gates } : {}), ...(tier ? { tier } : {}) });
        if (checkResults.length) {
          return {
            gates: [...res.gates.map((g) => ({ gate: g.gate, status: g.status, proofLevel: proofToProto(g.proofLevel), evidenceIds: g.evidenceIds, reasons: [...g.reasons, ...(g.waiverApprovalId ? [`waiver_approval:${g.waiverApprovalId}`] : [])] })),
              ...checkResults.map((c) => ({ gate: c.gate, status: c.status, proofLevel: 0, evidenceIds: c.evidenceIds, reasons: c.reasons }))],
            allPassed: res.gates.every((g) => g.status === 'passed' || (g.status === 'waived' && !!g.waiverApprovalId)) && checkResults.every((c) => c.status === 'passed'), summaryHash: res.summaryHash,
          };
        }
        for (const g of res.gates) d.metrics?.gateEvaluations.inc({ gate: g.gate, status: g.status });
        // when specific gates were requested, all_passed refers to them; otherwise to every tier-required gate
        const allPassed = gates.length ? res.gates.every((g) => g.status === 'passed' || (g.status === 'waived' && !!g.waiverApprovalId)) : res.allPassed;
        return {
          gates: res.gates.map((g) => ({ gate: g.gate, status: g.status, proofLevel: proofToProto(g.proofLevel), evidenceIds: g.evidenceIds, reasons: [...g.reasons, ...(g.waiverApprovalId ? [`waiver_approval:${g.waiverApprovalId}`] : [])] })),
          allPassed, summaryHash: res.summaryHash,
        };
      }),
      Bundle: this.wrap('EvidenceService', 'Bundle', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        return jsonToStruct(JSON.parse(JSON.stringify(await d.evidence.bundle(tenantOf(scope.tenantId), str(r.taskId)))));
      }),
      PresignUpload: this.wrap('EvidenceService', 'PresignUpload', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        return d.evidence.presignUpload(tenantOf(scope.tenantId), str(r.sha256), str(r.contentType), Number(r.size ?? 0));
      }),
    };

    const work = {
      GetWorkItem: this.wrap('WorkService', 'GetWorkItem', async (r) => {
        const tenantId = tenantOf(r.tenantId);
        const wi = await d.workItems.get(tenantId, str(r.workItemId));
        const spec = await d.specs.specOfWorkItem(tenantId, wi.workItemId);
        const wf = await d.workflows.workflowOfWorkItem(tenantId, wi.workItemId);
        const tasks = wf ? await d.workflows.listTasks(tenantId, wf.workflowId) : [];
        return jsonToStruct(JSON.parse(JSON.stringify({ ...wi, spec, plan: wf ? { planId: wf.workflowId, profileHash: wf.profileHash, status: wf.status } : null, tasks: tasks.map((t) => ({ taskId: t.taskId, nodeId: t.nodeId, status: t.status, verificationStatus: t.verificationStatus, fencingToken: t.fencingToken ?? null })) })));
      }),
      TransitionWorkItem: this.wrap('WorkService', 'TransitionWorkItem', this.inband(async (r) => {
        const ref = (r.ref ?? {}) as { tenantId?: string; workItemId?: string };
        const to = WorkItemStatus.safeParse(str(r.to));
        if (!to.success) throw new PlatformError('BAD_INPUT', `unknown work item status '${str(r.to)}'`);
        await d.lifecycle.transitionWorkItem(tenantOf(ref.tenantId), str(ref.workItemId), to.data, { actorKind: actorKind(r.actorKind), ...(str(r.reason) ? { reason: str(r.reason) } : {}) });
      })),
      UpsertPlan: this.wrap('WorkService', 'UpsertPlan', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const out = await d.lifecycle.upsertOrchestratorPlan(tenantOf(scope.tenantId), str(r.workItemId), structToJson(r.descriptor as ProtoStruct), str(scope.principal) || 'orchestrator');
        return jsonToStruct(out);
      }),
      TransitionTask: this.wrap('WorkService', 'TransitionTask', this.inband(async (r) => {
        const to = TaskStatus.safeParse(str(r.to));
        if (!to.success) throw new PlatformError('BAD_INPUT', `unknown task status '${str(r.to)}'`);
        const token = Number(r.fencingToken ?? 0);
        await d.lifecycle.transitionTask(tenantOf(r.tenantId), str(r.taskId), to.data, {
          actorKind: actorKind(r.actorKind), ...(str(r.reason) ? { reason: str(r.reason) } : {}), ...(token > 0 ? { fencingToken: token } : {}),
          ...(str(r.gateSummaryHash) ? { gateSummaryHash: str(r.gateSummaryHash) } : {}),
          // derived from platform data (harness_completion evidence), never asserted by the caller
          ...(to.data === 'verifying' ? { completionGuardPassed: await d.lifecycle.harnessCompletionRecorded(tenantOf(r.tenantId), str(r.taskId)) } : {}),
        });
      })),
      ClaimTask: this.wrap('WorkService', 'ClaimTask', async (r) => {
        const ttl = Number(r.ttlSec ?? 0);
        try {
          const g = await d.workflows.claimTask(tenantOf(r.tenantId), str(r.taskId), str(r.holder), ttl > 0 ? ttl * 1000 : undefined);
          return { granted: true, fencingToken: g.lease.fencingToken, expiresAt: g.lease.expiresAt };
        } catch (e) {
          if (isPlatformError(e) && e.reason === 'LEASE_HELD') return { granted: false, fencingToken: 0, expiresAt: '' };
          throw e;
        }
      }),
      OpenResultPullRequest: this.wrap('WorkService', 'OpenResultPullRequest', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const workItemId = str(r.workItemId);
        if (!workItemId) throw new PlatformError('BAD_INPUT', 'work_item_id is required');
        const input = { workItemId, remote: str(r.remote), branch: str(r.branch), ...(str(r.baseBranch) ? { baseBranch: str(r.baseBranch) } : {}),
          ...(str(r.headCommit) ? { headCommit: str(r.headCommit) } : {}), ...(str(r.title) ? { title: str(r.title) } : {}), ...(str(r.body) ? { body: str(r.body) } : {}) };
        if (!d.resultPullRequests) return { opened: false, number: 0, url: '', state: '', repo: '', created: false, skippedReason: 'result pull requests not wired on this platform' };
        return d.resultPullRequests.open(tenantId, input);
      }),
      MergeResultPullRequest: this.wrap('WorkService', 'MergeResultPullRequest', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const workItemId = str(r.workItemId);
        if (!workItemId) throw new PlatformError('BAD_INPUT', 'work_item_id is required');
        const tier = riskTierFromProto(r.tier);
        const number = Number(r.number ?? 0);
        const input = { workItemId, ...(str(r.repo) ? { repo: str(r.repo) } : {}), ...(number > 0 ? { number } : {}), ...(str(r.headCommit) ? { headCommit: str(r.headCommit) } : {}),
          ...(str(r.mergeMethod) ? { mergeMethod: str(r.mergeMethod) } : {}), ...(tier ? { tier } : {}) };
        if (!d.resultPullRequests?.merge) return mergeSkipped('result pull requests not wired on this platform', { ...(input.repo ? { repo: input.repo } : {}), ...(number > 0 ? { number } : {}) });
        return d.resultPullRequests.merge(tenantId, input);
      }),
      PrepareResultPreview: this.wrap('WorkService', 'PrepareResultPreview', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const workItemId = str(r.workItemId);
        if (!workItemId) throw new PlatformError('BAD_INPUT', 'work_item_id is required');
        if (!d.resultPullRequests?.preview) return previewUnavailable('live preview not wired on this platform');
        return d.resultPullRequests.preview(tenantId, { workItemId, headCommit: str(r.headCommit), start: r.start === true });
      }),
      AddDelegatedTask: this.wrap('WorkService', 'AddDelegatedTask', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const b = (r.budget ?? {}) as Record<string, unknown>;
        const se = sideEffectFromProto(r.sideEffectClass);
        const { task, created } = await d.workflows.addDelegatedTask(tenantId, {
          workItemId: str(r.workItemId), parentTaskId: str(r.parentTaskId), delegationId: str(r.delegationId), idempotencyKey: str(r.idempotencyKey),
          role: str(r.role), title: str(r.title), ownershipPaths: ((r.ownershipPaths as string[]) ?? []).filter(Boolean), ...(se ? { sideEffectClass: se } : {}),
          depth: Number(r.depth ?? 0), budget: { tokens: Number(b.tokens ?? 0), usd: Number(b.usd ?? 0), wallClockSec: Number(b.wallClockSec ?? 0), toolCalls: Number(b.toolCalls ?? 0) },
          ...(str(r.requestedBy) ? { requestedBy: str(r.requestedBy) } : {}),
        }, { kind: 'orchestrator', id: str(scope.principal) || 'orchestrator' });
        return { taskId: task.taskId, created };
      }),
      ValidateFencing: this.wrap('WorkService', 'ValidateFencing', async (r) => {
        try { await d.workflows.validateFencing(tenantOf(r.tenantId), str(r.taskId), Number(r.fencingToken ?? 0)); return { valid: true }; } catch (e) {
          if (isPlatformError(e, 'STALE_FENCING_TOKEN')) return { valid: false };
          throw e;
        }
      }),
    };

    const inbox = {
      Ask: this.wrap('InboxService', 'Ask', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const target = await this.target(tenantId, str(r.taskId));
        const opts = ((r.options as string[]) ?? []).filter(Boolean);
        const options = opts.length ? [...new Set(opts)].map((o) => ({ id: o, label: o })) : [{ id: 'free_text', label: 'Answer in free text' }];
        const rec = str(r.recommended);
        const item = await d.inbox.askQuestion(tenantId, {
          requestedBy: str(scope.principal) || 'orchestrator', ...target, ...(scope.projectId ? { projectId: scope.projectId } : {}), ...(Number(r.slaMinutes) > 0 ? { slaMinutes: Number(r.slaMinutes) } : {}),
          question: { question: str(r.question), options, recommendedOptionId: options.some((o) => o.id === rec) ? rec : options[0]!.id, allowFreeText: !opts.length || !options.some((o) => o.id === rec), ...(rec && !options.some((o) => o.id === rec) ? { recommendationRationale: rec } : {}),
            // why the question is asked / what the answer changes: shown above the question (Inbox, work item, workspace)
            ...(str(r.context).trim() ? { context: str(r.context).trim().slice(0, 2000) } : {}) },
        });
        // the orchestrator asks about a graph node whose harness session escalated: that harness escalation is the same
        // event and nobody waits on it — close it so the Inbox shows ONE actionable item (and autopilot decides one)
        if (target.taskId) await this.supersedeHarnessEscalations(tenantId, target.taskId, item.itemId);
        return { inboxItemId: item.itemId };
      }),
      RequestApproval: this.wrap('InboxService', 'RequestApproval', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const se = sideEffectFromProto(r.sideEffectClass) ?? 'SE3';
        const p = structToJson(r.package as ProtoStruct);
        const action = str(r.action) || str(p.action);
        if (!action) throw new PlatformError('BAD_INPUT', 'approval action is required');
        const impact = (p.impact && typeof p.impact === 'object' ? p.impact : {}) as Record<string, unknown>;
        const pkg = {
          action, sideEffectClass: se,
          impact: { summary: str(impact.summary) || str(p.summary) || action, affectedComponents: (impact.affected_components ?? impact.affectedComponents ?? p.affected_components ?? []) as string[], ...(impact.blast_radius ?? impact.blastRadius ? { blastRadius: (impact.blast_radius ?? impact.blastRadius) as 'low' } : {}) },
          evidenceIds: ((p.evidence_ids ?? p.evidenceIds ?? []) as string[]),
          ...(str(p.tier) || (p.risk as Record<string, unknown> | undefined)?.tier ? { risk: { tier: (str(p.tier) || (p.risk as Record<string, string>).tier) as 'T1' } } : {}),
          ...(str(p.diff_ref ?? p.diffRef) ? { diffRef: str(p.diff_ref ?? p.diffRef) } : {}), ...(str(p.rollback_plan ?? p.rollbackPlan) ? { rollbackPlan: str(p.rollback_plan ?? p.rollbackPlan) } : {}),
          // the harness sends the PDP decision of the `ask` as `decision_id`: resolving it on the final decision commits
          // (approved) or discards (rejected) the session-state updates the engine held for that ask
          ...(str(p.policy_decision_id ?? p.policyDecisionId ?? p.decision_id) ? { policyDecisionId: str(p.policy_decision_id ?? p.policyDecisionId ?? p.decision_id) } : {}),
          ...(p.two_person_rule === true || p.twoPersonRule === true ? { twoPersonRule: true } : {}), details: p,
        };
        const taskTarget: { taskId?: string; workItemId?: string } = str(r.taskId) ? await this.target(tenantId, str(r.taskId)) : {};
        // graph impact (same as deploy / architecture approvals); any failure ⇒ the caller's heuristic stays
        const wiId = str(r.workItemId) || taskTarget.workItemId || '';
        const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);
        const paths = list(p.paths ?? p.changed_files ?? p.changedFiles).slice(0, 200);
        const graph = await this.approvalImpact(tenantId, str(scope.projectId), wiId, list(pkg.impact.affectedComponents), paths);
        if (d.impact) {
          pkg.impact = enrichApprovalImpact(pkg.impact as ApprovalImpact, graph, wiId ? [wiId] : []) as typeof pkg.impact;
          if (graph) (pkg.details as Record<string, unknown>).impactAnalysis = reportDigest(graph);
        }
        const { item } = await d.inbox.requestApproval(tenantId, {
          requestedBy: str(scope.principal) || 'orchestrator', ...taskTarget, ...(str(r.workItemId) ? { workItemId: str(r.workItemId) } : {}), ...(scope.projectId ? { projectId: scope.projectId } : {}),
          ...(Number(r.slaMinutes) > 0 ? { slaMinutes: Number(r.slaMinutes) } : {}), package: pkg,
        });
        return { inboxItemId: item.itemId };
      }),
      Escalate: this.wrap('InboxService', 'Escalate', async (r) => {
        const scope = (r.scope ?? {}) as Scope;
        const tenantId = tenantOf(scope.tenantId);
        const diag = structToJson(r.diagnosis as ProtoStruct);
        const src = EscalationSource.safeParse(diag.source);
        // options / recommendation from the caller (orchestrator: diagnosis.options ["retry","cancel","replan"], .recommended);
        // default Retry / Cancel. Harness escalations carry its session ids (or an explicit diagnosis.origin).
        const asked = (Array.isArray(diag.options) ? diag.options : []).map((o) => (typeof o === 'string' ? o : o && typeof o === 'object' ? str((o as Record<string, unknown>).id) : '')).filter((o) => /^[a-z][a-z0-9_.-]{0,63}$/i.test(o));
        const ids = asked.length ? [...new Set(asked)] : ['retry', 'cancel'];
        const options = ids.map((id) => ({ id, label: ESCALATION_LABELS[id] ?? id }));
        const rec = str(diag.recommended) || str(diag.recommended_option_id) || str(diag.recommendedOptionId);
        const origin = ['harness', 'orchestrator', 'platform'].includes(str(diag.origin)) ? str(diag.origin) as 'harness'
          : HARNESS_DIAGNOSIS_KEYS.some((k) => str(diag[k])) ? 'harness' : 'orchestrator';
        const item = await d.inbox.escalate(tenantId, {
          requestedBy: str(scope.principal) || 'orchestrator', ...(await this.target(tenantId, str(r.taskId))), ...(scope.projectId ? { projectId: scope.projectId } : {}),
          escalation: { reason: str(r.reason) || 'escalation', source: src.success ? src.data : 'other', ...(str(diag.attribution_id) ? { attributionId: str(diag.attribution_id) } : {}), diagnosis: diag,
            options, ...(ids.includes(rec) ? { recommendedOptionId: rec } : {}), origin },
        });
        return { inboxItemId: item.itemId };
      }),
      RecordIntervention: this.wrap('InboxService', 'RecordIntervention', this.inband(async (r) => {
        const x = camelize(structToJson(r as unknown as ProtoStruct));
        const tenantId = tenantOf(x.tenantId);
        await d.interventions.record(tenantId, {
          type: str(x.type), reasonCode: str(x.reasonCode), actor: str(x.actor), ...(str(x.taskId) ? { taskId: str(x.taskId) } : {}), ...(str(x.workItemId) ? { workItemId: str(x.workItemId) } : {}),
          ...(str(x.linkedAttribution) ? { linkedAttribution: str(x.linkedAttribution) } : {}), ...(typeof x.durationMin === 'number' ? { durationMin: x.durationMin } : {}), ...(str(x.payloadRef) ? { payloadRef: str(x.payloadRef) } : {}),
        });
      })),
    };

    const events = {
      Append: this.wrap('EventService', 'Append', async (r) => {
        const ts = r.occurredAt as { seconds?: number; nanos?: number } | null | undefined;
        const occurredAt = ts && (ts.seconds || ts.nanos) ? new Date(Number(ts.seconds ?? 0) * 1000 + Math.floor(Number(ts.nanos ?? 0) / 1e6)).toISOString() : undefined;
        const opt = (k: string) => (str(r[k]) ? { [k]: str(r[k]) } : {});
        const appendFn = str(r.eventType) === USAGE_EVENT && d.usage ? d.usage.append.bind(d.usage) : d.events.append.bind(d.events);
        const { event } = await appendFn({
          eventType: str(r.eventType), tenantId: tenantOf(r.tenantId), actor: str(r.actor) || 'unknown', payload: structToJson(r.payload as ProtoStruct),
          ...(Number(r.eventVersion) > 0 ? { eventVersion: Number(r.eventVersion) } : {}), ...(occurredAt ? { occurredAt } : {}),
          ...opt('eventId'), ...opt('projectId'), ...opt('workItemId'), ...opt('taskId'), ...opt('executionId'), ...opt('correlationId'), ...opt('causationId'), ...opt('idempotencyKey'), ...opt('schemaRef'),
        });
        if (event.eventType === 'risk.assessed' && event.workItemId) {
          // the orchestrator's Decision-Plane tier governs the lifecycle: reflect it on the work item (raise only)
          const tier = String((event.payload as Record<string, unknown>).tier ?? '');
          if (/^T[0-4]$/.test(tier)) await d.workItems.raiseRiskTier(event.tenantId, event.workItemId, tier as 'T2', 'rule').catch(() => false);
        }
        if (event.eventType === DELIVERABLE_EVENT && event.workItemId) {
          // the FULL structured source (spec / discovery brief / plan / PRD) → work.deliverables (idempotent per version)
          await this.captureDeliverable(DELIVERABLE_EVENT, event.tenantId, (rec) => rec.recordEvent(event.tenantId, { workItemId: event.workItemId, projectId: event.projectId ?? null, payload: event.payload }));
        }
        const ms = new Date(event.occurredAt).getTime();
        return {
          eventId: event.eventId, eventType: event.eventType, eventVersion: event.eventVersion, tenantId: event.tenantId, projectId: event.projectId ?? '', workItemId: event.workItemId ?? '', taskId: event.taskId ?? '',
          executionId: event.executionId ?? '', actor: event.actor, occurredAt: { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 }, correlationId: event.correlationId, causationId: event.causationId ?? '',
          idempotencyKey: event.idempotencyKey ?? '', payload: jsonToStruct(event.payload as Record<string, unknown>), schemaRef: event.schemaRef, prevHash: event.prevHash, entryHash: event.entryHash,
        };
      }),
    };
    return { policy, evidence, work, inbox, events };
  }

  /** KnowledgeService impact of an approval's work item / components / paths; null when not wired or on any failure. */
  private async approvalImpact(tenantId: string, projectId: string, workItemId: string, componentKeys: string[], paths: string[]): Promise<ImpactReport | null> {
    if (!this.d.impact) return null;
    try {
      const pid = projectId || (workItemId ? (await this.d.workItems.get(tenantId, workItemId)).projectId : '');
      if (!pid) return null;
      return await this.d.impact.analyze(tenantId, { projectId: pid, ...(workItemId ? { workItemIds: [workItemId] } : {}), componentKeys, paths });
    } catch (e) {
      this.d.logger?.warn('approval impact analysis failed (heuristic kept)', { tenantId, workItemId, error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  }

  /** Cancels the task's open harness escalations (best effort): superseded by the orchestrator's question `byItemId`. */
  private async supersedeHarnessEscalations(tenantId: string, taskId: string, byItemId: string): Promise<void> {
    try {
      for (const e of await this.d.inbox.list(tenantId, { taskId, kind: 'escalation', status: 'open' })) {
        if ((e.payload as EscalationPayload).origin !== 'harness') continue;
        await this.d.inbox.cancel(tenantId, e.itemId, 'system:orchestrator', `superseded by the orchestrator question ${byItemId}`).catch(() => undefined);
      }
    } catch { /* best effort: the escalation stays visible */ }
  }

  /** `wi:<id>` (orchestrator convention, AskRequest has no work_item_id) or a raw work item id → workItemId; else taskId. */
  private async target(tenantId: string, id: string): Promise<{ taskId?: string; workItemId?: string }> {
    if (!id) return {};
    if (id.startsWith('wi:')) return { workItemId: id.slice(3) };
    const task = await this.d.workflows.getTask(tenantId, id).catch(() => undefined);
    if (task) return { taskId: id, workItemId: task.workItemId };
    const wi = await this.d.workItems.get(tenantId, id).catch(() => undefined);
    return wi ? { workItemId: id } : { taskId: id };
  }

  /**
   * Struct → EvidenceInput. Accepts the camelCase/snake_case EvidenceInput shape, or `{kind: 'spec_replay', …}` from the Go
   * orchestrator (spec draft + replay result, bound to the work item as G1 input). Optional `bindings: [{target_kind, target_id, role}]`.
   */
  /**
   * Harness envelope `{kind, task_id, work_item_id, contract_hash, produced_by:"harness", session_id, agent_run_id, data, at}`
   * → typed evidence (subject = task). check_result: method from the check id (lint/typecheck/unit_test/…), result as
   * observed in the attested sandbox, bound to the task as proof and — for `<check>:<acId>` ids — to the spec-qualified
   * AC `<specId>:<acId>` (so G3 can prove ACs). Attestation / entropy / completion claims are supporting evidence only.
   */
  private async harnessEvidence(tenantId: string, raw: Record<string, unknown>, scope: Scope): Promise<{ input: EvidenceInputLike; bind: Array<{ kind: string; id: string; role: 'proof' | 'verification' | 'supporting' | 'baseline' | 'counterevidence' }> }> {
    const kind = str(raw.kind); const taskId = str(raw.task_id);
    const data = (raw.data && typeof raw.data === 'object' ? raw.data : {}) as Record<string, unknown>;
    // the work item's RESULT diff (harness PublishResult) has no task: subject = work item (reviews: change set `wi:<id>`)
    if (!taskId && kind === 'workspace_diff' && str(raw.work_item_id)) return this.workItemResultDiff(tenantId, raw, data, scope);
    if (!taskId) throw new PlatformError('BAD_INPUT', `${kind} evidence requires task_id`);
    const producer = { principal: 'system:harness', ...(str(raw.agent_run_id) ? { agentRunId: str(raw.agent_run_id) } : {}), ...(str(data.tool_call_id) ? { toolCallId: str(data.tool_call_id) } : {}) };
    const environment = { ...(str(data.attestation_digest) ? { sandboxAttestation: str(data.attestation_digest) } : {}), ...(str(data.base_commit) ? { commit: str(data.base_commit) } : {}), runner: `harness:${str(raw.session_id)}` };
    const results = new Set(['passed', 'failed', 'skipped', 'not_run', 'blocked', 'waived']);
    const links = [`contract:${str(raw.contract_hash)}`, `session:${str(raw.session_id)}`, `at:${str(raw.at)}`];
    const base = { tenantId: str(scope.tenantId), projectId: str(scope.projectId) || 'unknown', subject: { kind: 'task', id: taskId }, producer, environment, links, confidence: 'observed' as const, authority: 'our_run' as const };
    const bind: Array<{ kind: string; id: string; role: 'proof' | 'supporting' }> = [];
    if (kind === 'check_result') {
      const checkId = str(data.check_id); const res = str(data.result).toLowerCase().replace(/[\s-]+/g, '_');
      const method = checkMethod(checkId);
      // `not_applicable`: the harness found no such tool configured in the repository (e.g. no type checker). Recorded
      // as `skipped` + params.not_applicable; gates accept it ONLY for lint/typecheck (gates.ts NOT_APPLICABLE_METHODS).
      const notApplicable = res === 'not_applicable' || res === 'n/a' || res === 'na';
      const result = (notApplicable ? 'skipped' : res === 'pass' || res === 'ok' ? 'passed' : results.has(res) ? res : 'failed') as 'passed';
      bind.push({ kind: TargetKind.TASK, id: taskId, role: 'proof' });
      const ac = checkId.includes(':') ? checkId.slice(checkId.indexOf(':') + 1) : '';
      if (ac || TASK_WIDE_AC_PROOF_METHODS.has(method)) {
        const subject = await this.d.evidence.subjectForTask(tenantId, taskId).catch(() => undefined);
        if (subject?.specId) {
          // `<check>:<AC>` proves that AC; a task-level integration/api/e2e run (T2+ base check `integration`, no AC
          // suffix) exercises the task's whole change, so it is bound to every AC of the task (else G3 at T2+ never
          // reached the tier's P3 floor). A failing run then fails those ACs too — as it should.
          const targets = ac ? subject.acceptanceCriteria.filter((a) => a.acId === ac) : subject.acceptanceCriteria;
          for (const a of targets) bind.push({ kind: TargetKind.AC, id: `${subject.specId}:${a.acId}`, role: 'proof' });
        }
      }
      return {
        input: { ...base, operation: `check:${checkId}`, method, params: { check_id: checkId, capability: str(data.capability), ...(notApplicable ? { not_applicable: true, reason: str(data.reason) || str(data.summary) || 'no tool configured in the repository' } : {}) },
          result, summary: JSON.stringify({ kind, ...data }).slice(0, 2000) }, bind,
      };
    }
    if (kind === 'workspace_diff') {
      // reviews: the task workspace `git diff` is stored as a CAS artifact (the change set source for Code & Reviews)
      const text = typeof data.unified_diff === 'string' ? data.unified_diff : '';
      const ref = await this.d.evidence.storeArtifact(tenantId, Buffer.from(text, 'utf8'), { contentType: 'text/x-diff' });
      bind.push({ kind: TargetKind.TASK, id: taskId, role: 'supporting' });
      const files = Array.isArray(data.changed_files) ? data.changed_files.map(String) : [];
      return { input: { ...base, operation: kind, method: kind, params: { kind, contract_hash: str(raw.contract_hash), diff_sha256: ref.sha256, truncated: data.truncated === true, files: files.length },
        result: 'passed', confidence: 'observed', artifacts: [{ role: 'supporting', sha256: ref.sha256, contentType: 'text/x-diff' }], summary: `workspace diff: ${files.length} file(s)${data.truncated === true ? ' (truncated)' : ''}` }, bind };
    }
    const result = kind === 'entropy_report' ? (data.within_thresholds === false ? 'failed' : 'passed') : 'passed';
    bind.push({ kind: TargetKind.TASK, id: taskId, role: 'supporting' });
    const full = JSON.stringify(data);
    // the summary stays bounded; a cut design / role output is never silent: flagged here, recorded in full as a
    // deliverable source (work.deliverables) by captureHarnessOutput
    const cut = full.length > 2000 && kind === 'harness_completion' && !!str(data.output_schema)
      ? [{ code: 'SUMMARY_TRUNCATED', message: `summary cut at 2000 of ${full.length} chars; the full ${str(data.output_schema)} output is recorded as a work item deliverable` }] : [];
    return { input: { ...base, operation: kind, method: kind, params: { kind, contract_hash: str(raw.contract_hash) }, result, ...(kind === 'harness_completion' ? { confidence: 'derived' as const } : {}),
      ...(cut.length ? { limitations: cut } : {}), summary: full.slice(0, 2000) }, bind };
  }

  /**
   * Work-item result diff: `{kind:'workspace_diff', produced_by:'harness', work_item_id, data:{unified_diff, head_commit,
   * base_commit, changed_files, branch, truncated}}` → evidence (subject = work item, diff as CAS artifact) bound to the
   * work item as supporting. The reviews hook turns it into the change set `harness` / `wi:<workItemId>`.
   */
  private async workItemResultDiff(tenantId: string, raw: Record<string, unknown>, data: Record<string, unknown>, scope: Scope): Promise<{ input: EvidenceInputLike; bind: Array<{ kind: string; id: string; role: 'supporting' }> }> {
    const workItemId = str(raw.work_item_id);
    const text = typeof data.unified_diff === 'string' ? data.unified_diff : '';
    const ref = await this.d.evidence.storeArtifact(tenantId, Buffer.from(text, 'utf8'), { contentType: 'text/x-diff' });
    const files = Array.isArray(data.changed_files) ? data.changed_files.map(String) : [];
    const head = str(data.head_commit); const baseCommit = str(data.base_commit);
    return {
      input: {
        tenantId: str(scope.tenantId), projectId: str(scope.projectId) || 'unknown', subject: { kind: 'work_item', id: workItemId }, operation: 'workspace_diff', method: 'workspace_diff',
        producer: { principal: 'system:harness', ...(str(raw.agent_run_id) ? { agentRunId: str(raw.agent_run_id) } : {}) },
        environment: { ...(head || baseCommit ? { commit: head || baseCommit } : {}), runner: `harness:${str(raw.session_id) || 'publish'}` },
        links: [`work_item:${workItemId}`, ...(head ? [`commit:${head}`] : []), `at:${str(raw.at)}`],
        params: { kind: 'workspace_diff', scope: 'work_item', diff_sha256: ref.sha256, head_commit: head, base_commit: baseCommit, changed_files: files, files: files.length, branch: str(data.branch), truncated: data.truncated === true },
        result: 'passed', confidence: 'observed', authority: 'our_run', artifacts: [{ role: 'supporting', sha256: ref.sha256, contentType: 'text/x-diff' }],
        summary: `work item result diff: ${files.length} file(s)${head ? ` @ ${head.slice(0, 12)}` : ''}${data.truncated === true ? ' (truncated)' : ''}`,
      },
      bind: [{ kind: TargetKind.WORK_ITEM, id: workItemId, role: 'supporting' }],
    };
  }

  private toEvidenceInput(raw: Record<string, unknown>, scope: Scope): { input: EvidenceInputLike; bind: Array<{ kind: string; id: string; role: 'proof' | 'verification' | 'supporting' | 'baseline' | 'counterevidence' }> } {
    const principal = str(scope.principal) || 'unknown';
    if (raw.kind === 'spec_replay') {
      const wi = str(raw.work_item_id);
      if (!wi) throw new PlatformError('BAD_INPUT', 'spec_replay evidence requires work_item_id');
      const replay = Number(raw.replay_score ?? 0); const blocking = Number(raw.blocking_open_questions ?? 0);
      const params: Record<string, unknown> = {
        spec_id: str(raw.spec_id), spec_version: Number(raw.spec_version ?? 0), ambiguity_score: Number(raw.ambiguity_score ?? 0), replay_score: replay,
        blocking_open_questions: blocking, acceptance: raw.acceptance ?? [], replay_gaps: raw.replay_gaps ?? [], tier: str(raw.tier),
      };
      return {
        input: {
          tenantId: str(scope.tenantId), projectId: str(scope.projectId) || 'unknown', subject: { kind: 'work_item', id: wi }, operation: 'spec_replay', method: 'spec_replay', params,
          result: replay >= 0.8 && blocking === 0 ? 'passed' : 'failed', confidence: 'derived', authority: 'outside_service', producer: { principal },
          summary: `spec replay ${replay} (${blocking} blocking open questions)`,
        },
        bind: [{ kind: TargetKind.WORK_ITEM, id: wi, role: 'verification' }],
      };
    }
    if (raw.kind === 'discovery_brief') return discoveryBriefEvidence(raw, scope, principal);
    const x = camelize(raw);
    const bindings = Array.isArray(x.bindings) ? (x.bindings as Array<Record<string, unknown>>).map((b) => camelize(b)).map((b) => ({ kind: str(b.targetKind), id: str(b.targetId), role: (str(b.role) || 'proof') as 'proof' })) : [];
    delete x.bindings; delete x.kind; delete x.idempotencyKey;
    if (!x.producer) x.producer = { principal };
    if (!x.projectId) x.projectId = str(scope.projectId) || 'unknown';
    return { input: { ...(x as unknown as EvidenceInputLike), tenantId: str(scope.tenantId) }, bind: bindings };
  }

  async start(host: string, port: number): Promise<number> {
    const protos = loadProtos(this.protoDir);
    const server = new grpc.Server({ 'grpc.max_receive_message_length': 16 * 1024 * 1024 });
    const h = this.handlers();
    server.addService(serviceCtor(protos, 'msn.platform.v1.PolicyService').service, h.policy as unknown as grpc.UntypedServiceImplementation);
    server.addService(serviceCtor(protos, 'msn.platform.v1.EvidenceService').service, h.evidence as unknown as grpc.UntypedServiceImplementation);
    server.addService(serviceCtor(protos, 'msn.platform.v1.WorkService').service, h.work as unknown as grpc.UntypedServiceImplementation);
    server.addService(serviceCtor(protos, 'msn.platform.v1.InboxService').service, h.inbox as unknown as grpc.UntypedServiceImplementation);
    server.addService(serviceCtor(protos, 'msn.platform.v1.EventService').service, h.events as unknown as grpc.UntypedServiceImplementation);
    if (this.d.deployments) {
      const rel = releaseServiceHandlers(this.d.deployments, (m, fn) => this.wrap('ReleaseService', m, fn), (fn) => this.inband(fn));
      server.addService(serviceCtor(protos, 'msn.platform.v1.ReleaseService').service, rel as unknown as grpc.UntypedServiceImplementation);
    }
    for (const x of this.extra) {
      const svc = x.path.split('.').pop() ?? x.path;
      server.addService(serviceCtor(protos, x.path).service, x.make((m, fn) => this.wrap(svc, m, (req) => fn(req))) as unknown as grpc.UntypedServiceImplementation);
    }
    this.port = await new Promise<number>((resolve, reject) => server.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))));
    this.server = server;
    return this.port;
  }

  async stop(graceMs = 5000): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { s.forceShutdown(); resolve(); }, graceMs);
      s.tryShutdown(() => { clearTimeout(t); resolve(); });
    });
  }
}
