/**
 * Harness operations (console "Harness"): view types returned by REST /v1/harness/* and tRPC `harness.*`, and the zod
 * inputs of every operation. Decorator-free so the tRPC router type graph stays consumable by the console.
 */
import { z } from 'zod';
import { InterventionReason, RiskTier } from '../common/contracts.js';

// ---------------------------------------------------------------- views
export interface BudgetAmountsView { tokens: number; usd: number; wallClockSec: number; toolCalls: number; repairLoops: number }
export interface SessionSummary {
  sessionId: string; taskId: string; workItemId: string; projectId: string; state: string; adapter: string; sandboxProfile: string; agentRole: string; riskTier: string;
  fencingToken: number; turn: number; repairLoops: number; lastCheckpointId: string | null; outcome: string | null; outcomeReason: string | null; runnerId: string | null;
  live: boolean; loopPhase: string; spent: BudgetAmountsView | null; limit: BudgetAmountsView | null; createdAt: string; updatedAt: string | null; agentRunId: string | null; goal: string;
}
export interface SessionPage { items: SessionSummary[]; nextCursor: string | null }
export interface ContractSummary {
  taskId: string; workItemId: string; projectId: string; agentRole: string; goal: string; riskTier: string; autonomy: string; contractHash: string; specId: string | null; specVersion: number;
  acceptanceIds: string[]; requiredChecks: string[]; ownershipPaths: string[]; protectedPaths: string[]; allowedCapabilities: string[]; forbiddenActions: string[];
  memoryProfile: string | null; contextProfile: string | null; repoRef: string | null; baseCommit: string | null; escalationSlaMinutes: number; budget: BudgetAmountsView | null; nonGoals: string[];
}
export interface ToolCallStep {
  callId: string; capability: string; toolId: string | null; sideEffectClass: string | null; status: string; errorCode: string | null; message: string | null; durationMs: number; latencyMs: number;
  policyDecisionId: string | null; verdict: string | null; policyReason: string | null; decidingPolicies: string[]; guardVerdict: string | null; hookReasons: string[];
  args: Record<string, unknown> | null; result: Record<string, unknown> | null; native: boolean; sideEffect: boolean; idempotencyKey: string | null; backend: string | null;
  requestedAt: string | null; completedAt: string | null;
}
export interface StepEvent { seq: number; kind: string; phase: string; at: string; summary: string; data: Record<string, unknown> | null }
export interface LoopStep {
  turn: number; startedAt: string | null; endedAt: string | null; durationMs: number; toolCalls: ToolCallStep[]; events: StepEvent[]; tokensIn: number; tokensOut: number; usd: number;
  workspaceFingerprint: string | null; text: string | null;
}
export interface CheckpointInfo {
  checkpointId: string; kind: string; sequence: number; journalSeq: number; workspaceFingerprint: string; fencingToken: number; agentRunId: string; createdAt: string;
  latest: boolean; resumable: boolean; notResumableReason: string | null;
}
export interface BudgetDimension { name: string; used: number; limit: number; pct: number; status: 'ok' | 'ask' | 'exhausted' | 'unlimited' }
export interface AttestationInfo {
  attestationId: string | null; digest: string; signed: boolean; signatureKeyId: string | null; issuedAt: string | null; expiresAt: string | null; policyBundleHash: string | null;
  kernel: string | null; verified: boolean; problems: string[]; profileHash: string | null;
}
export interface SandboxInfo {
  sandboxId: string | null; driver: string | null; imageRef: string | null; imageDigest: string | null; profileId: string; isolation: string | null; minIsolation: string | null;
  networkMode: string | null; egressAllow: string[]; credentialProxy: 'configured' | 'not_required' | 'missing'; attestation: AttestationInfo | null; live: boolean; status: string;
  cpus: number; memoryMb: number; ttlSec: number; readOnlyWorkspace: boolean; sideEffects: string[]; source: string;
}
export interface FailureAttributionView {
  attributionId: string | null; failureClass: string; confidence: number; rootCause: string; rootCauseKey: string | null; recoveryKind: string | null; recoveryPlanned: string | null;
  escalated: boolean; at: string; seq: number; error: string | null;
}
export interface EntropyAuditView { evidenceId: string | null; score: number; blocking: number; warnings: number; withinThresholds: boolean; at: string; seq: number }
export interface ResumeRequestView {
  requestId: string; sessionId: string; taskId: string; checkpointId: string; requestedBy: string; reason: string; status: 'pending' | 'honoured' | 'superseded' | 'cancelled';
  honouredFencingToken: number | null; createdAt: string; resolvedAt: string | null; note: string | null;
}
export interface TaskOutcomeView {
  outcome: string; reason: string; evidenceIds: string[]; checkpointId: string | null; inboxItemId: string | null; attestationDigest: string | null; headCommit: string | null;
  errorCode: string | null; usage: BudgetAmountsView | null;
}
export interface SessionDetail {
  summary: SessionSummary; contract: ContractSummary | null; loopPhase: string; steps: LoopStep[]; checkpoints: CheckpointInfo[]; budget: BudgetDimension[]; sandbox: SandboxInfo | null;
  attributions: FailureAttributionView[]; entropy: EntropyAuditView[]; resumeRequests: ResumeRequestView[];
  journal: { entries: number; chainValid: boolean; brokenAtSeq: number | null; headHash: string | null }; decisionTrace: string[]; outcome: TaskOutcomeView | null;
  interventions: Array<{ type: string; actor: string; reasonCode: string; at: string; seq: number }>; lifecycle: StepEvent[];
}
export interface RunnerHealth {
  runnerId: string; harnessVersion: string; draining: boolean; maxSessions: number; activeSessions: number; freeSlots: number; backlog: number; tenantSessionsByState: Record<string, number>;
  drivers: Array<{ name: string; isolation: string; kernel: string | null; allowedIsolation: string[]; healthy: boolean; detail: string | null }>;
  profiles: Array<{ profileId: string; imagePinned: boolean; imageDigest: string | null; minIsolation: string; networkMode: string; attestable: boolean; detail: string | null }>;
  hooksManifestDigest: string | null; hookProfile: string | null;
  hooks: Array<{ id: string; version: string; events: string[]; failMode: string; profile: string; protected: boolean; owner: string; disabled: boolean }>;
  defaultAdapter: string; adapters: string[]; policyBundleHash: string | null; startedAt: string | null; uptimeSec: number; store: string;
}
export interface HarnessEvent { seq: number; sessionId: string; type: string; data: Record<string, unknown>; at: string }
/** Bridged event as served to the console (cursor = bridge position, monotonic per session). */
export interface BridgedEvent extends HarnessEvent { cursor: number }

// ---------------------------------------------------------------- inputs
export const SESSION_STATES = ['queued', 'provisioning', 'running', 'pausing', 'paused', 'ready_for_verification', 'escalated', 'refused', 'failed', 'cancelled'] as const;
export const SessionId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'invalid session id');
const AgentRoleName = z.enum(['product', 'ba', 'architect', 'planner', 'developer', 'qa', 'security', 'devops', 'reviewer', 'verifier', 'docs', 'release', 'orchestrator', 'designer', 'database', 'frontend', 'backend', 'monitoring', 'ai_engineer', 'integration', 'compliance', 'test_planner', 'estimator', 'supervisor']);

export const ListSessionsQuery = z.object({
  states: z.preprocess((v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v), z.array(z.enum(SESSION_STATES)).max(10)).optional(),
  taskId: z.string().min(1).max(128).optional(), workItemId: z.string().min(1).max(128).optional(), agentRole: AgentRoleName.optional(),
  adapter: z.enum(['claude-code', 'codex', 'mock']).optional(), cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListSessionsQuery = z.infer<typeof ListSessionsQuery>;

export const EventsQuery = z.object({ after: z.coerce.number().int().nonnegative().default(0) });

const Reason = z.string().trim().min(3, 'a reason is required').max(2000);
export const SteerInput = z.object({ message: z.string().trim().min(1).max(10_000), reasonCode: InterventionReason.default('AGENT_WRONG_APPROACH') });
export const PauseInput = z.object({ reason: Reason, reasonCode: InterventionReason.default('OTHER') });
export const CancelInput = z.object({ reason: Reason, reasonCode: InterventionReason.default('OTHER') });
/** Resume under the task's CURRENT live lease (the platform looks the token up; the operator never supplies one). */
export const ResumeInput = z.object({ reason: Reason, reasonCode: InterventionReason.default('OTHER'), checkpointId: z.string().min(1).max(128).optional() });
export const ResumeFromCheckpointInput = z.object({ checkpointId: z.string().min(1).max(128), reason: Reason, reasonCode: InterventionReason.default('OTHER') });

export const BudgetScopeKind = z.enum(['task', 'agent_run']);
export const BudgetLimitsInput = z.object({
  tokens: z.number().int().nonnegative().max(1e10).optional(), usd: z.number().nonnegative().max(1e6).optional(),
  wallClockSec: z.number().int().nonnegative().max(30 * 24 * 3600).optional(), toolCalls: z.number().int().nonnegative().max(1e6).optional(),
}).strict().refine((l) => Object.values(l).some((v) => v !== undefined), 'at least one limit is required');
export const SetBudgetInput = z.object({
  scope: z.object({ kind: BudgetScopeKind, id: z.string().min(1).max(128) }),
  limits: BudgetLimitsInput, reservePct: z.number().min(0).max(99).optional(), reason: Reason,
});
export type SetBudgetInput = z.infer<typeof SetBudgetInput>;
export const BudgetScopeQuery = z.object({ kind: BudgetScopeKind, id: z.string().min(1).max(128) });
export const TierQuery = z.object({ tier: RiskTier.optional() });
