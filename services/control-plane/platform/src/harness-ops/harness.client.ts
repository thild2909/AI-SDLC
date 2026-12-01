/**
 * Client of the Go harness-runner (services/execution-plane/harness-runner): msn.harness.v1.HarnessAdminService
 * (operator read models + resume requests) and the control RPCs of msn.harness.v1.HarnessService (Steer / Pause /
 * Resume / Cancel / GetStatus / StreamEvents). Loads api/proto at runtime (@grpc/proto-loader), like the other clients.
 * Every call carries the caller's tenant: the harness answers NOT_FOUND for another tenant's session.
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '../common/errors.js';
import { structToJson, type ProtoStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';
import type {
  AttestationInfo, BudgetDimension, CheckpointInfo, ContractSummary, HarnessEvent, ListSessionsQuery, LoopStep, ResumeRequestView, RunnerHealth, SandboxInfo,
  SessionDetail, SessionPage, SessionSummary, StepEvent, ToolCallStep, BudgetAmountsView, TaskOutcomeView,
} from './model.js';

export interface HarnessRef { tenantId: string; sessionId: string }

export interface HarnessOpsClient {
  listSessions(tenantId: string, q: ListSessionsQuery): Promise<SessionPage>;
  getSession(ref: HarnessRef): Promise<SessionDetail>;
  listCheckpoints(ref: HarnessRef): Promise<CheckpointInfo[]>;
  resumeFromCheckpoint(ref: HarnessRef, input: { checkpointId: string; actor: string; reason: string; fencingToken?: number }): Promise<ResumeRequestView>;
  runnerHealth(tenantId: string): Promise<RunnerHealth>;
  steer(ref: HarnessRef, message: string, actor: string): Promise<void>;
  pause(ref: HarnessRef): Promise<{ checkpointId: string; workspaceFingerprint: string }>;
  resume(ref: HarnessRef, checkpointId: string, fencingToken: number): Promise<{ sessionId: string; state: string; fencingToken: number }>;
  cancel(ref: HarnessRef, cause: string, actor: string): Promise<void>;
  /** Server stream of HarnessEvent (history replay then live, until the current run ends). Returns a cancel function. */
  streamEvents(ref: HarnessRef, onEvent: (e: HarnessEvent) => void, onEnd: (err?: Error) => void): () => void;
  close?(): void;
}

// ---------------------------------------------------------------- proto loading (harness.proto only; shared loader untouched)
const cache = new Map<string, grpc.GrpcObject>();
export function loadHarnessProtos(protoDir: string): grpc.GrpcObject {
  const hit = cache.get(protoDir);
  if (hit) return hit;
  const files = ['msn/common/v1/common.proto', 'msn/harness/v1/harness.proto'];
  for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
  const obj = grpc.loadPackageDefinition(protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] }));
  cache.set(protoDir, obj);
  return obj;
}

// ---------------------------------------------------------------- error mapping (herr: "CODE: message" + gRPC status)
const GRPC_TO_CODE: Record<number, PlatformError['code']> = {
  3: 'BAD_INPUT', 4: 'TIMEOUT', 5: 'NOT_FOUND', 6: 'CONFLICT', 7: 'PERMISSION_DENIED', 8: 'RATE_LIMITED', 9: 'BUSY', 10: 'CONFLICT', 13: 'INTERNAL', 14: 'UPSTREAM_TRANSIENT', 16: 'NEED_LOGIN',
};
const MSN_CODES = new Set(['TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN', 'PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'BAD_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'PLATFORM_BLOCKED',
  'BUSY', 'CONFLICT', 'CONSENT_REQUIRED', 'APPROVAL_REQUIRED', 'BUDGET_EXHAUSTED', 'SANDBOX_NOT_ATTESTED', 'STALE_FENCING_TOKEN', 'BLOCKED_SPEC', 'INTERNAL']);

export function harnessError(e: unknown): PlatformError {
  if (e instanceof PlatformError) return e;
  const se = e as Partial<grpc.ServiceError> | undefined;
  const details = typeof se?.details === 'string' ? se.details : e instanceof Error ? e.message : String(e);
  const m = /^([A-Z_]+):\s*(.*)$/s.exec(details);
  if (m && MSN_CODES.has(m[1]!)) return new PlatformError(m[1] as PlatformError['code'], `harness: ${m[2]}`, 'HARNESS');
  if (se?.code === 14) return new PlatformError('UPSTREAM_TRANSIENT', `harness-runner unavailable: ${details}`, 'HARNESS_UNAVAILABLE');
  return new PlatformError(GRPC_TO_CODE[se?.code ?? 13] ?? 'UPSTREAM_BROKEN', `harness: ${details}`, 'HARNESS');
}

// ---------------------------------------------------------------- proto → view normalisation
type P = Record<string, unknown>;
const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const n = (v: unknown) => (typeof v === 'number' ? v : v === undefined || v === null || v === '' ? 0 : Number(v));
const b = (v: unknown) => v === true;
const arr = (v: unknown): P[] => (Array.isArray(v) ? (v as P[]) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(s) : []);
const st = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? structToJson(v as ProtoStruct) : null);
const opt = (v: unknown) => (s(v) === '' ? null : s(v));

export const budget = (v: unknown): BudgetAmountsView | null => {
  if (!v || typeof v !== 'object') return null;
  const x = v as P;
  return { tokens: n(x.tokens), usd: n(x.usd), wallClockSec: n(x.wallClockSec), toolCalls: n(x.toolCalls), repairLoops: n(x.repairLoops) };
};

export function summaryFrom(x: P): SessionSummary {
  return {
    sessionId: s(x.sessionId), taskId: s(x.taskId), workItemId: s(x.workItemId), projectId: s(x.projectId), state: s(x.state), adapter: s(x.adapter), sandboxProfile: s(x.sandboxProfile),
    agentRole: s(x.agentRole), riskTier: s(x.riskTier), fencingToken: n(x.fencingToken), turn: n(x.turn), repairLoops: n(x.repairLoops), lastCheckpointId: opt(x.lastCheckpointId),
    outcome: opt(x.outcome), outcomeReason: opt(x.outcomeReason), runnerId: opt(x.runnerId), live: b(x.live), loopPhase: s(x.loopPhase) || 'idle', spent: budget(x.spent), limit: budget(x.limit),
    createdAt: s(x.createdAt), updatedAt: opt(x.updatedAt), agentRunId: opt(x.agentRunId), goal: s(x.goal),
  };
}
const stepEvent = (x: P): StepEvent => ({ seq: n(x.seq), kind: s(x.kind), phase: s(x.phase), at: s(x.at), summary: s(x.summary), data: st(x.data) });
const toolCall = (x: P): ToolCallStep => ({
  callId: s(x.callId), capability: s(x.capability), toolId: opt(x.toolId), sideEffectClass: opt(x.sideEffectClass), status: s(x.status) || 'pending', errorCode: opt(x.errorCode),
  message: opt(x.message), durationMs: n(x.durationMs), latencyMs: n(x.latencyMs), policyDecisionId: opt(x.policyDecisionId), verdict: opt(x.verdict), policyReason: opt(x.policyReason),
  decidingPolicies: strs(x.decidingPolicies), guardVerdict: opt(x.guardVerdict), hookReasons: strs(x.hookReasons), args: st(x.args), result: st(x.result), native: b(x.native),
  sideEffect: b(x.sideEffect), idempotencyKey: opt(x.idempotencyKey), backend: opt(x.backend), requestedAt: opt(x.requestedAt), completedAt: opt(x.completedAt),
});
const loopStep = (x: P): LoopStep => ({
  turn: n(x.turn), startedAt: opt(x.startedAt), endedAt: opt(x.endedAt), durationMs: n(x.durationMs), toolCalls: arr(x.toolCalls).map(toolCall), events: arr(x.events).map(stepEvent),
  tokensIn: n(x.tokensIn), tokensOut: n(x.tokensOut), usd: n(x.usd), workspaceFingerprint: opt(x.workspaceFingerprint), text: opt(x.text),
});
export const checkpointFrom = (x: P): CheckpointInfo => ({
  checkpointId: s(x.checkpointId), kind: s(x.kind), sequence: n(x.sequence), journalSeq: n(x.journalSeq), workspaceFingerprint: s(x.workspaceFingerprint), fencingToken: n(x.fencingToken),
  agentRunId: s(x.agentRunId), createdAt: s(x.createdAt), latest: b(x.latest), resumable: b(x.resumable), notResumableReason: opt(x.notResumableReason),
});
export const resumeFrom = (x: P): ResumeRequestView => ({
  requestId: s(x.requestId), sessionId: s(x.sessionId), taskId: s(x.taskId), checkpointId: s(x.checkpointId), requestedBy: s(x.requestedBy), reason: s(x.reason),
  status: s(x.status) as ResumeRequestView['status'], honouredFencingToken: n(x.honouredFencingToken) || null, createdAt: s(x.createdAt), resolvedAt: opt(x.resolvedAt), note: opt(x.note),
});
const attestation = (x: unknown): AttestationInfo | null => {
  if (!x || typeof x !== 'object') return null;
  const a = x as P;
  return { attestationId: opt(a.attestationId), digest: s(a.digest), signed: b(a.signed), signatureKeyId: opt(a.signatureKeyId), issuedAt: opt(a.issuedAt), expiresAt: opt(a.expiresAt),
    policyBundleHash: opt(a.policyBundleHash), kernel: opt(a.kernel), verified: b(a.verified), problems: strs(a.problems), profileHash: opt(a.profileHash) };
};
const sandboxFrom = (x: unknown): SandboxInfo | null => {
  if (!x || typeof x !== 'object') return null;
  const v = x as P;
  return {
    sandboxId: opt(v.sandboxId), driver: opt(v.driver), imageRef: opt(v.imageRef), imageDigest: opt(v.imageDigest), profileId: s(v.profileId), isolation: opt(v.isolation), minIsolation: opt(v.minIsolation),
    networkMode: opt(v.networkMode), egressAllow: strs(v.egressAllow), credentialProxy: (s(v.credentialProxy) || 'not_required') as SandboxInfo['credentialProxy'], attestation: attestation(v.attestation),
    live: b(v.live), status: s(v.status) || 'none', cpus: n(v.cpus), memoryMb: n(v.memoryMb), ttlSec: n(v.ttlSec), readOnlyWorkspace: b(v.readOnlyWorkspace), sideEffects: strs(v.sideEffects), source: s(v.source) || 'journal',
  };
};
const contractFrom = (x: unknown): ContractSummary | null => {
  if (!x || typeof x !== 'object') return null;
  const c = x as P;
  return {
    taskId: s(c.taskId), workItemId: s(c.workItemId), projectId: s(c.projectId), agentRole: s(c.agentRole), goal: s(c.goal), riskTier: s(c.riskTier), autonomy: s(c.autonomy), contractHash: s(c.contractHash),
    specId: opt(c.specId), specVersion: n(c.specVersion), acceptanceIds: strs(c.acceptanceIds), requiredChecks: strs(c.requiredChecks), ownershipPaths: strs(c.ownershipPaths), protectedPaths: strs(c.protectedPaths),
    allowedCapabilities: strs(c.allowedCapabilities), forbiddenActions: strs(c.forbiddenActions), memoryProfile: opt(c.memoryProfile), contextProfile: opt(c.contextProfile), repoRef: opt(c.repoRef),
    baseCommit: opt(c.baseCommit), escalationSlaMinutes: n(c.escalationSlaMinutes), budget: budget(c.budget), nonGoals: strs(c.nonGoals),
  };
};
const outcomeFrom = (x: unknown): TaskOutcomeView | null => {
  if (!x || typeof x !== 'object') return null;
  const o = x as P;
  const err = o.error as P | undefined;
  return { outcome: s(o.outcome).replace(/^OUTCOME_/, '').toLowerCase(), reason: s(o.reason), evidenceIds: strs(o.evidenceIds), checkpointId: opt(o.checkpointId), inboxItemId: opt(o.inboxItemId),
    attestationDigest: opt(o.attestationDigest), headCommit: opt(o.headCommit), errorCode: err && s(err.code) && !s(err.code).endsWith('UNSPECIFIED') ? s(err.code).replace(/^ERROR_CODE_/, '') : null, usage: budget(o.usage) };
};

export function detailFrom(x: P): SessionDetail {
  const j = (x.journal ?? {}) as P;
  return {
    summary: summaryFrom((x.summary ?? {}) as P), contract: contractFrom(x.contract), loopPhase: s(x.loopPhase) || 'idle', steps: arr(x.steps).map(loopStep), checkpoints: arr(x.checkpoints).map(checkpointFrom),
    budget: arr((x.budget as P | undefined)?.dimensions).map((d): BudgetDimension => ({ name: s(d.name), used: n(d.used), limit: n(d.limit), pct: n(d.pct), status: (s(d.status) || 'unlimited') as BudgetDimension['status'] })),
    sandbox: sandboxFrom(x.sandbox),
    attributions: arr(x.attributions).map((a) => ({ attributionId: opt(a.attributionId), failureClass: s(a.failureClass) || 'UNKNOWN', confidence: n(a.confidence), rootCause: s(a.rootCause), rootCauseKey: opt(a.rootCauseKey),
      recoveryKind: opt(a.recoveryKind), recoveryPlanned: opt(a.recoveryPlanned), escalated: b(a.escalated), at: s(a.at), seq: n(a.seq), error: opt(a.error) })),
    entropy: arr(x.entropy).map((e) => ({ evidenceId: opt(e.evidenceId), score: n(e.score), blocking: n(e.blocking), warnings: n(e.warnings), withinThresholds: b(e.withinThresholds), at: s(e.at), seq: n(e.seq) })),
    resumeRequests: arr(x.resumeRequests).map(resumeFrom),
    journal: { entries: n(j.entries), chainValid: b(j.chainValid), brokenAtSeq: n(j.brokenAtSeq) || null, headHash: opt(j.headHash) },
    decisionTrace: strs(x.decisionTrace), outcome: outcomeFrom(x.outcome),
    interventions: arr(x.interventions).map((i) => ({ type: s(i.type), actor: s(i.actor), reasonCode: s(i.reasonCode), at: s(i.at), seq: n(i.seq) })),
    lifecycle: arr(x.lifecycle).map(stepEvent),
  };
}

export function healthFrom(x: P): RunnerHealth {
  const by = (x.tenantSessionsByState ?? {}) as Record<string, unknown>;
  return {
    runnerId: s(x.runnerId), harnessVersion: s(x.harnessVersion), draining: b(x.draining), maxSessions: n(x.maxSessions), activeSessions: n(x.activeSessions), freeSlots: n(x.freeSlots), backlog: n(x.backlog),
    tenantSessionsByState: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, n(v)])),
    drivers: arr(x.drivers).map((d) => ({ name: s(d.name), isolation: s(d.isolation), kernel: opt(d.kernel), allowedIsolation: strs(d.allowedIsolation), healthy: b(d.healthy), detail: opt(d.detail) })),
    profiles: arr(x.profiles).map((p) => ({ profileId: s(p.profileId), imagePinned: b(p.imagePinned), imageDigest: opt(p.imageDigest), minIsolation: s(p.minIsolation), networkMode: s(p.networkMode), attestable: b(p.attestable), detail: opt(p.detail) })),
    hooksManifestDigest: opt(x.hooksManifestDigest), hookProfile: opt(x.hookProfile),
    hooks: arr(x.hooks).map((h) => ({ id: s(h.id), version: s(h.version), events: strs(h.events), failMode: s(h.failMode), profile: s(h.profile), protected: b(h.protected), owner: s(h.owner), disabled: b(h.disabled) })),
    defaultAdapter: s(x.defaultAdapter), adapters: strs(x.adapters), policyBundleHash: opt(x.policyBundleHash), startedAt: opt(x.startedAt), uptimeSec: n(x.uptimeSec), store: s(x.store),
  };
}

// ---------------------------------------------------------------- gRPC implementation
export class GrpcHarnessOpsClient implements HarnessOpsClient {
  private readonly admin: grpc.Client;
  private readonly ctl: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 5000, credentials = grpc.credentials.createInsecure()) {
    const protos = loadHarnessProtos(protoDir);
    this.admin = new (serviceCtor(protos, 'msn.harness.v1.HarnessAdminService'))(addr, credentials);
    this.ctl = new (serviceCtor(protos, 'msn.harness.v1.HarnessService'))(addr, credentials);
  }
  private async call<T>(c: grpc.Client, method: string, req: unknown, deadline = this.deadlineMs): Promise<T> {
    try { return await unary<unknown, T>(c, method, req, deadline); } catch (e) { throw harnessError(e); }
  }
  async listSessions(tenantId: string, q: ListSessionsQuery): Promise<SessionPage> {
    const r = await this.call<P>(this.admin, 'ListSessions', {
      tenantId, states: q.states ?? [], taskId: q.taskId ?? '', workItemId: q.workItemId ?? '', agentRole: q.agentRole ?? '', adapter: q.adapter ?? '', pageSize: q.limit ?? 50, pageToken: q.cursor ?? '',
    });
    return { items: arr(r.sessions).map(summaryFrom), nextCursor: opt(r.nextPageToken) };
  }
  async getSession(ref: HarnessRef) { return detailFrom(await this.call<P>(this.admin, 'GetSession', ref)); }
  async listCheckpoints(ref: HarnessRef) { return arr((await this.call<P>(this.admin, 'ListCheckpoints', ref)).checkpoints).map(checkpointFrom); }
  async resumeFromCheckpoint(ref: HarnessRef, i: { checkpointId: string; actor: string; reason: string; fencingToken?: number }) {
    return resumeFrom(await this.call<P>(this.admin, 'ResumeFromCheckpoint', { session: ref, checkpointId: i.checkpointId, actor: i.actor, reason: i.reason, fencingToken: i.fencingToken ?? 0 }));
  }
  async runnerHealth(tenantId: string) { return healthFrom(await this.call<P>(this.admin, 'GetRunnerHealth', { tenantId })); }
  async steer(ref: HarnessRef, message: string, actor: string) { await this.call(this.ctl, 'Steer', { session: ref, message, actor }); }
  async pause(ref: HarnessRef) {
    // Pause blocks until the next turn boundary (≤ 60 s in the harness)
    const r = await this.call<P>(this.ctl, 'Pause', ref, Math.max(this.deadlineMs, 65_000));
    return { checkpointId: s(r.checkpointId), workspaceFingerprint: s(r.workspaceFingerprint) };
  }
  async resume(ref: HarnessRef, checkpointId: string, fencingToken: number) {
    const r = await this.call<P>(this.ctl, 'Resume', { session: ref, checkpointId, fencingToken });
    return { sessionId: s(r.sessionId), state: s(r.state), fencingToken: n(r.fencingToken) };
  }
  async cancel(ref: HarnessRef, cause: string, actor: string) { await this.call(this.ctl, 'Cancel', { session: ref, cause, actor }); }
  streamEvents(ref: HarnessRef, onEvent: (e: HarnessEvent) => void, onEnd: (err?: Error) => void): () => void {
    const fn = (this.ctl as unknown as Record<string, (r: unknown, m: grpc.Metadata) => grpc.ClientReadableStream<P>>).StreamEvents!;
    const call = fn.call(this.ctl, ref, new grpc.Metadata());
    let done = false;
    const end = (err?: Error) => { if (!done) { done = true; onEnd(err); } };
    call.on('data', (x: P) => onEvent({ seq: n(x.seq), sessionId: s(x.sessionId), type: s(x.type), data: st(x.data) ?? {}, at: s(x.at) }));
    call.on('error', (e: grpc.ServiceError) => end(e.code === grpc.status.CANCELLED ? undefined : harnessError(e)));
    call.on('end', () => end());
    return () => { done = true; call.cancel(); };
  }
  close() { this.admin.close(); this.ctl.close(); }
}
