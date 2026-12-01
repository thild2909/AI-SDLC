/**
 * In-memory HarnessOpsClient for tests and offline development: tenant-scoped sessions (another tenant's session is
 * NOT_FOUND, like the Go runner), records every control call, and lets tests push StreamEvents.
 */
import { PlatformError } from '../common/errors.js';
import type { HarnessOpsClient, HarnessRef } from './harness.client.js';
import type { CheckpointInfo, HarnessEvent, ListSessionsQuery, ResumeRequestView, RunnerHealth, SessionDetail, SessionPage, SessionSummary } from './model.js';

export function fakeSession(tenantId: string, sessionId: string, over: Partial<SessionSummary> = {}): { tenantId: string; detail: SessionDetail } {
  const summary: SessionSummary = {
    sessionId, taskId: `t_${sessionId}`, workItemId: `wi_${sessionId}`, projectId: 'p1', state: 'running', adapter: 'mock', sandboxProfile: 'dev-build', agentRole: 'developer', riskTier: 'T1',
    fencingToken: 3, turn: 2, repairLoops: 0, lastCheckpointId: 'cp_2', outcome: null, outcomeReason: null, runnerId: 'r1', live: true, loopPhase: 'act',
    spent: { tokens: 1000, usd: 0.1, wallClockSec: 30, toolCalls: 4, repairLoops: 0 }, limit: { tokens: 400000, usd: 8, wallClockSec: 3600, toolCalls: 200, repairLoops: 3 },
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: null, agentRunId: `ar_${sessionId}`, goal: 'Implement login', ...over,
  };
  const checkpoints: CheckpointInfo[] = [
    { checkpointId: 'cp_1', kind: 'periodic', sequence: 1, journalSeq: 3, workspaceFingerprint: 'fp1', fencingToken: 3, agentRunId: summary.agentRunId!, createdAt: summary.createdAt, latest: false, resumable: false, notResumableReason: 'not the latest checkpoint' },
    { checkpointId: 'cp_2', kind: 'pause', sequence: 2, journalSeq: 9, workspaceFingerprint: 'fp2', fencingToken: 3, agentRunId: summary.agentRunId!, createdAt: summary.createdAt, latest: true,
      resumable: ['paused', 'escalated'].includes(summary.state), notResumableReason: ['paused', 'escalated'].includes(summary.state) ? null : `session is ${summary.state}` },
  ];
  return {
    tenantId,
    detail: {
      summary, contract: null, loopPhase: summary.loopPhase, steps: [], checkpoints, budget: [], sandbox: null, attributions: [], entropy: [], resumeRequests: [],
      journal: { entries: 10, chainValid: true, brokenAtSeq: null, headHash: 'h' }, decisionTrace: [], outcome: null, interventions: [], lifecycle: [],
    },
  };
}

export class FakeHarnessOpsClient implements HarnessOpsClient {
  sessions = new Map<string, { tenantId: string; detail: SessionDetail }>();
  calls: Array<{ method: string; ref?: HarnessRef; args: unknown[] }> = [];
  failWith?: Error;
  private streams = new Map<string, Array<{ onEvent: (e: HarnessEvent) => void; onEnd: (err?: Error) => void }>>();
  history = new Map<string, HarnessEvent[]>();

  add(tenantId: string, sessionId: string, over: Partial<SessionSummary> = {}) { const s = fakeSession(tenantId, sessionId, over); this.sessions.set(sessionId, s); return s.detail; }
  private find(ref: HarnessRef): SessionDetail {
    const s = this.sessions.get(ref.sessionId);
    if (!s || s.tenantId !== ref.tenantId) throw new PlatformError('NOT_FOUND', `harness: session ${ref.sessionId} not found`);
    return s.detail;
  }
  private rec(method: string, ref: HarnessRef | undefined, ...args: unknown[]) { this.calls.push({ method, ...(ref ? { ref } : {}), args }); if (this.failWith) throw this.failWith; }

  async listSessions(tenantId: string, q: ListSessionsQuery): Promise<SessionPage> {
    this.rec('listSessions', undefined, tenantId, q);
    const items = [...this.sessions.values()].filter((s) => s.tenantId === tenantId && (!q.states?.length || q.states.includes(s.detail.summary.state as never))).map((s) => s.detail.summary);
    return { items, nextCursor: null };
  }
  async getSession(ref: HarnessRef) { this.rec('getSession', ref); return structuredClone(this.find(ref)); }
  async listCheckpoints(ref: HarnessRef) { this.rec('listCheckpoints', ref); return structuredClone(this.find(ref).checkpoints); }
  async resumeFromCheckpoint(ref: HarnessRef, i: { checkpointId: string; actor: string; reason: string }): Promise<ResumeRequestView> {
    this.rec('resumeFromCheckpoint', ref, i);
    const d = this.find(ref);
    const r: ResumeRequestView = { requestId: `rr_${this.calls.length}`, sessionId: ref.sessionId, taskId: d.summary.taskId, checkpointId: i.checkpointId, requestedBy: i.actor, reason: i.reason,
      status: 'pending', honouredFencingToken: null, createdAt: new Date().toISOString(), resolvedAt: null, note: null };
    d.resumeRequests.unshift(r);
    return r;
  }
  async runnerHealth(tenantId: string): Promise<RunnerHealth> {
    this.rec('runnerHealth', undefined, tenantId);
    return { runnerId: 'r1', harnessVersion: 'test', draining: false, maxSessions: 4, activeSessions: 1, freeSlots: 3, backlog: 0,
      tenantSessionsByState: Object.fromEntries([...this.sessions.values()].filter((s) => s.tenantId === tenantId).map((s) => [s.detail.summary.state, 1])),
      drivers: [{ name: 'fake', isolation: 'container', kernel: 'fake-kernel', allowedIsolation: ['microvm', 'container'], healthy: true, detail: null }],
      profiles: [{ profileId: 'dev-build', imagePinned: true, imageDigest: `sha256:${'a'.repeat(64)}`, minIsolation: 'microvm', networkMode: 'proxy', attestable: true, detail: null }],
      hooksManifestDigest: 'm', hookProfile: 'standard', hooks: [], defaultAdapter: 'mock', adapters: ['mock'], policyBundleHash: 'pb', startedAt: null, uptimeSec: 1, store: 'memory' };
  }
  async steer(ref: HarnessRef, message: string, actor: string) { this.rec('steer', ref, message, actor); this.find(ref); }
  async pause(ref: HarnessRef) { this.rec('pause', ref); const d = this.find(ref); d.summary.state = 'paused'; return { checkpointId: 'cp_2', workspaceFingerprint: 'fp2' }; }
  async resume(ref: HarnessRef, checkpointId: string, fencingToken: number) {
    this.rec('resume', ref, checkpointId, fencingToken);
    const d = this.find(ref);
    if (fencingToken <= d.summary.fencingToken) throw new PlatformError('STALE_FENCING_TOKEN', 'harness: stale token');
    d.summary.state = 'queued'; d.summary.fencingToken = fencingToken;
    return { sessionId: ref.sessionId, state: 'queued', fencingToken };
  }
  async cancel(ref: HarnessRef, cause: string, actor: string) { this.rec('cancel', ref, cause, actor); this.find(ref).summary.state = 'cancelled'; }
  streamEvents(ref: HarnessRef, onEvent: (e: HarnessEvent) => void, onEnd: (err?: Error) => void) {
    this.calls.push({ method: 'streamEvents', ref, args: [] });
    try { this.find(ref); } catch (e) { queueMicrotask(() => onEnd(e as Error)); return () => undefined; }
    for (const e of this.history.get(ref.sessionId) ?? []) onEvent(e);
    const subs = this.streams.get(ref.sessionId) ?? [];
    const sub = { onEvent, onEnd };
    subs.push(sub);
    this.streams.set(ref.sessionId, subs);
    return () => { this.streams.set(ref.sessionId, (this.streams.get(ref.sessionId) ?? []).filter((x) => x !== sub)); };
  }
  /** Test helper: emit a live event (kept in history, replayed on the next subscription like the Go bus). */
  emit(sessionId: string, e: Omit<HarnessEvent, 'sessionId'>) {
    const ev = { ...e, sessionId };
    this.history.set(sessionId, [...(this.history.get(sessionId) ?? []), ev]);
    for (const s of this.streams.get(sessionId) ?? []) s.onEvent(ev);
  }
  /** Test helper: end the current run (subscriptions close, like bus.endRun). */
  endRun(sessionId: string) { for (const s of this.streams.get(sessionId) ?? []) s.onEnd(); this.streams.set(sessionId, []); }
  subscribers(sessionId: string) { return (this.streams.get(sessionId) ?? []).length; }
}
