/**
 * Shared vocabulary (docs/03 §3) and domain schemas used across platform modules.
 * Ported from the v2 reference (`aeip/packages/contracts`); proto enums (RISK_TIER_T2 …) are mapped in grpc/codec.ts.
 * This file is decorator-free so the tRPC router type graph can be consumed by the console.
 */
import { z } from 'zod';

export const RiskTier = z.enum(['T0', 'T1', 'T2', 'T3', 'T4']);
export type RiskTier = z.infer<typeof RiskTier>;
export const AutonomyLevel = z.enum(['L0', 'L1', 'L2', 'L3', 'L4']);
export type AutonomyLevel = z.infer<typeof AutonomyLevel>;
export const SideEffectClass = z.enum(['SE0', 'SE1', 'SE2', 'SE3', 'SE4']);
export type SideEffectClass = z.infer<typeof SideEffectClass>;
export const ProofLevel = z.enum(['P0', 'P1', 'P2', 'P3', 'P4']);
export type ProofLevel = z.infer<typeof ProofLevel>;
export const TrustLevel = z.enum(['system', 'approved', 'internal', 'untrusted']);
export type TrustLevel = z.infer<typeof TrustLevel>;
export const DecidedBy = z.enum(['rule', 'model', 'human', 'system']);
export type DecidedBy = z.infer<typeof DecidedBy>;
export const AgentRole = z.enum([
  'product', 'ba', 'architect', 'planner', 'developer', 'qa', 'security', 'devops', 'reviewer', 'verifier', 'docs', 'release', 'orchestrator', 'designer',
  'database', 'frontend', 'backend', 'monitoring', 'ai_engineer', 'integration', 'compliance', 'test_planner', 'estimator', 'supervisor',
]);
export type AgentRole = z.infer<typeof AgentRole>;
/** GQ: work-item QA sign-off (evidence/qa-report.ts) — evaluated at `verifying`, never part of a tier's task gates. */
export const Gate = z.enum(['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD', 'GQ']);
export type Gate = z.infer<typeof Gate>;

const ORDER = <T extends string>(values: readonly T[]) => (a: T, b: T) => values.indexOf(a) - values.indexOf(b);
export const compareRisk = ORDER(RiskTier.options);
export const compareAutonomy = ORDER(AutonomyLevel.options);
export const compareSideEffect = ORDER(SideEffectClass.options);
export const compareProof = ORDER(ProofLevel.options);
export const atLeast = {
  risk: (a: RiskTier, min: RiskTier) => compareRisk(a, min) >= 0,
  autonomy: (a: AutonomyLevel, min: AutonomyLevel) => compareAutonomy(a, min) >= 0,
  sideEffect: (a: SideEffectClass, min: SideEffectClass) => compareSideEffect(a, min) >= 0,
  proof: (a: ProofLevel, min: ProofLevel) => compareProof(a, min) >= 0,
};

/** Risk tier → process profile (docs/03 §3.1). */
export interface TierProfile {
  requiredGates: Gate[]; minReviewers: number; maxAutonomy: AutonomyLevel; minProofLevel: ProofLevel; repairLoops: number;
  crossVendorVerifier: boolean; requiresThreatModel: boolean; planningConsensus: boolean; ambiguityThreshold: number;
}
export const TIER_PROFILES: Record<RiskTier, TierProfile> = {
  T0: { requiredGates: ['G2'], minReviewers: 0, maxAutonomy: 'L3', minProofLevel: 'P1', repairLoops: 3, crossVendorVerifier: false, requiresThreatModel: false, planningConsensus: false, ambiguityThreshold: 0.6 },
  T1: { requiredGates: ['G1', 'G2', 'G3'], minReviewers: 1, maxAutonomy: 'L2', minProofLevel: 'P2', repairLoops: 3, crossVendorVerifier: false, requiresThreatModel: false, planningConsensus: false, ambiguityThreshold: 0.4 },
  T2: { requiredGates: ['G1', 'G2', 'G3', 'G4', 'G5', 'GD'], minReviewers: 2, maxAutonomy: 'L2', minProofLevel: 'P3', repairLoops: 4, crossVendorVerifier: true, requiresThreatModel: false, planningConsensus: false, ambiguityThreshold: 0.25 },
  T3: { requiredGates: ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD'], minReviewers: 3, maxAutonomy: 'L2', minProofLevel: 'P3', repairLoops: 2, crossVendorVerifier: true, requiresThreatModel: true, planningConsensus: true, ambiguityThreshold: 0.15 },
  T4: { requiredGates: ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD'], minReviewers: 3, maxAutonomy: 'L1', minProofLevel: 'P3', repairLoops: 2, crossVendorVerifier: true, requiresThreatModel: true, planningConsensus: true, ambiguityThreshold: 0.1 },
};

/** Default policy verdict by side-effect class and (tier-capped) autonomy (docs/03 §3.3). */
export function defaultSideEffectVerdict(se: SideEffectClass, autonomy: AutonomyLevel): 'allow' | 'ask' | 'deny' {
  switch (se) {
    case 'SE0': return 'allow';
    case 'SE1': return atLeast.autonomy(autonomy, 'L1') ? 'allow' : 'deny';
    case 'SE2': return atLeast.autonomy(autonomy, 'L2') ? 'allow' : 'deny';
    case 'SE3': return atLeast.autonomy(autonomy, 'L2') ? 'ask' : 'deny';
    case 'SE4': return atLeast.autonomy(autonomy, 'L3') ? 'ask' : 'deny';
  }
}

// ---------------------------------------------------------------- errors
export const ErrorCode = z.enum([
  'TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN',
  'PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'BAD_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'PLATFORM_BLOCKED', 'BUSY', 'CONFLICT',
  'CONSENT_REQUIRED', 'APPROVAL_REQUIRED',
  'BUDGET_EXHAUSTED', 'SANDBOX_NOT_ATTESTED', 'STALE_FENCING_TOKEN', 'BLOCKED_SPEC', 'INTERNAL',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

// ---------------------------------------------------------------- policy
export const PolicyPhase = z.enum(['REQUEST', 'AGENT_START', 'LLM_REQUEST', 'LLM_RESPONSE', 'TOOL_CALL', 'TOOL_RESULT', 'RESPONSE', 'MEMORY_WRITE', 'EGRESS']);
export type PolicyPhase = z.infer<typeof PolicyPhase>;
export const FAIL_CLOSED_PHASES: ReadonlySet<PolicyPhase> = new Set(['REQUEST', 'AGENT_START', 'TOOL_CALL', 'MEMORY_WRITE', 'EGRESS']);
export const PolicyVerdict = z.enum(['allow', 'ask', 'deny', 'transform']);
export type PolicyVerdict = z.infer<typeof PolicyVerdict>;
export const PolicyScope = z.enum(['platform', 'tenant', 'project', 'role', 'session']);
export type PolicyScope = z.infer<typeof PolicyScope>;
export const Effect = z.enum([
  'mutates_session', 'mutates_target', 'writes_fs', 'launches_process', 'network', 'may_discard',
  'executes_foreign_code', 'mutates_device', 'idempotent', 'carries_target_content',
]);
export type Effect = z.infer<typeof Effect>;

export interface PolicyDecision {
  decisionId: string; tenantId: string; sessionId?: string; phase: PolicyPhase; actor: string; resource: string; action: string;
  verdict: PolicyVerdict; decidedBy: DecidedBy; decidingPolicies: string[]; policyBundleVersion: string;
  reason: string; labels: string[]; riskScore: number; transformed?: unknown; createdAt: string;
}

// ---------------------------------------------------------------- work
export const WorkItemKind = z.enum(['feature', 'bug', 'refactor', 'chore', 'spike', 'incident']);
export type WorkItemKind = z.infer<typeof WorkItemKind>;
export const WorkItemStatus = z.enum([
  'intake', 'discovery', 'clarifying', 'specified', 'planned', 'in_progress', 'verifying',
  'awaiting_approval', 'releasing', 'done', 'rolled_back', 'rejected', 'cancelled',
]);
export type WorkItemStatus = z.infer<typeof WorkItemStatus>;
export const TaskStatus = z.enum([
  'pending', 'ready', 'leased', 'running', 'paused', 'checkpointed', 'verifying', 'needs_fix',
  'recovering', 'escalated', 'completed', 'failed', 'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatus>;
export const VerificationStatus = z.enum(['unverified', 'verifying', 'verified', 'failed', 'stale']);
export type VerificationStatus = z.infer<typeof VerificationStatus>;

export const WorkItem = z.object({
  workItemId: z.string(), tenantId: z.string(), projectId: z.string(),
  kind: WorkItemKind, title: z.string().min(1), description: z.string().default(''),
  riskTier: RiskTier, riskDecidedBy: DecidedBy, autonomy: AutonomyLevel,
  status: WorkItemStatus, ambiguityScore: z.number().min(0).max(1).optional(),
  createdBy: z.string(), createdAt: z.string(),
});
export type WorkItem = z.infer<typeof WorkItem>;

export const VerificationMethod = z.enum([
  'unit_test', 'integration_test', 'api_test', 'e2e', 'visual', 'a11y', 'static_analysis', 'typecheck', 'lint',
  'security_scan', 'manual_review', 'telemetry',
]);
export type VerificationMethod = z.infer<typeof VerificationMethod>;

export const AcceptanceCriterion = z.object({
  acId: z.string().min(1), statement: z.string().min(1),
  given: z.string().optional(), when: z.string().optional(), then: z.string().optional(),
  verificationMethods: z.array(VerificationMethod).min(1),
  minProofLevel: ProofLevel,
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterion>;

export const OpenQuestion = z.object({ id: z.string(), question: z.string(), owner: z.string().optional(), blocking: z.boolean() });
export const SpecBody = z.object({
  goal: z.string().min(1),
  nonGoals: z.array(z.string()).default([]),
  behaviors: z.array(z.object({ id: z.string(), ears: z.string() })).default([]),
  rules: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(AcceptanceCriterion).min(1),
  openQuestions: z.array(OpenQuestion).default([]),
  constraints: z.array(z.string()).default([]),
});
export type SpecBody = z.infer<typeof SpecBody>;
export type SpecBodyInput = z.input<typeof SpecBody>;
export const LifecycleMode = z.enum(['spec_first', 'spec_anchored', 'spec_as_source']);
export type LifecycleMode = z.infer<typeof LifecycleMode>;
export const SpecVersionStatus = z.enum(['draft', 'in_review', 'approved', 'superseded']);
export type SpecVersionStatus = z.infer<typeof SpecVersionStatus>;

export const EffectPolicy = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('side_effect_free') }),
  z.object({ kind: z.literal('idempotent'), keyTemplate: z.string() }),
  z.object({ kind: z.literal('reconcile'), reconcilerId: z.string() }),
]);
export type EffectPolicy = z.infer<typeof EffectPolicy>;
export const Budget = z.object({
  tokens: z.number().int().nonnegative(), usd: z.number().nonnegative(),
  wallClockSec: z.number().int().nonnegative(), toolCalls: z.number().int().nonnegative(),
});
export type Budget = z.infer<typeof Budget>;
export const NodeKind = z.enum(['agent', 'command', 'human_approval', 'join', 'verification']);
export type NodeKind = z.infer<typeof NodeKind>;
export const TaskNode = z.object({
  id: z.string().min(1), kind: NodeKind, role: AgentRole.optional(), title: z.string(),
  dependsOn: z.array(z.string()).default([]),
  sideEffectClass: SideEffectClass, effectPolicy: EffectPolicy,
  acceptanceRefs: z.array(z.string()).default([]),
  budget: Budget, maxAttempts: z.number().int().positive().default(3),
  ownershipPaths: z.array(z.string()).default([]),
  outputContract: z.string().optional(),
  command: z.string().optional(),
  /** For humans: what the task does, why (which acceptance criteria), done when. Not part of the profile hash. */
  description: z.string().max(4000).optional(),
});
export type TaskNode = z.infer<typeof TaskNode>;
export const EdgeKind = z.enum(['fixed', 'conditional', 'fan_out']);
export const WorkflowDescriptor = z.object({
  workflowId: z.string().min(1), tenantId: z.string(), workItemId: z.string(),
  specId: z.string(), specVersion: z.number().int(),
  nodes: z.array(TaskNode).min(1),
  edges: z.array(z.object({ from: z.string(), to: z.string(), kind: EdgeKind, condition: z.string().optional() })).default([]),
  profileHash: z.string().optional(),
});
export type WorkflowDescriptor = z.infer<typeof WorkflowDescriptor>;

// ---------------------------------------------------------------- evidence
export const EvidenceResult = z.enum(['passed', 'failed', 'skipped', 'not_run', 'blocked', 'waived']);
export type EvidenceResult = z.infer<typeof EvidenceResult>;
export const Confidence = z.enum(['observed', 'derived', 'inferred']);
export const Authority = z.enum(['repo', 'ci', 'our_run', 'telemetry', 'human_review', 'outside_service', 'model_reasoning']);
export type Authority = z.infer<typeof Authority>;
export const ArtifactRole = z.enum(['baseline', 'proof', 'verification', 'supporting', 'counterevidence']);
export type ArtifactRole = z.infer<typeof ArtifactRole>;

export const EvidenceInput = z.object({
  tenantId: z.string().min(1), projectId: z.string().min(1),
  subject: z.object({ kind: z.string().min(1), id: z.string().min(1) }),
  operation: z.string().min(1), params: z.record(z.unknown()).default({}),
  result: EvidenceResult, confidence: Confidence, authority: Authority,
  method: z.string().min(1),
  environment: z.object({ sandboxAttestation: z.string().optional(), commit: z.string().optional(), runner: z.string().optional() }).default({}),
  coverage: z.object({ status: z.enum(['complete', 'partial', 'unknown']), examined: z.number().optional(), total: z.number().optional() }).optional(),
  limitations: z.array(z.object({ code: z.string(), message: z.string() })).default([]),
  artifacts: z.array(z.object({ role: ArtifactRole, sha256: z.string(), contentType: z.string().optional() })).default([]),
  links: z.array(z.string()).default([]),
  carriesUntrustedContent: z.boolean().default(false),
  producer: z.object({ agentRunId: z.string().optional(), toolCallId: z.string().optional(), principal: z.string() }),
  summary: z.string().default(''),
});
export type EvidenceInput = z.infer<typeof EvidenceInput>;
export type EvidenceInputLike = z.input<typeof EvidenceInput>;
export type Evidence = EvidenceInput & { evidenceId: string; evidenceVersion: number; createdAt: string };

export const UnknownSeverity = z.enum(['low', 'medium', 'high']);
export const UnknownStatus = z.enum(['open', 'investigating', 'blocked', 'contradicted', 'resolved']);
export const Unknown = z.object({
  unknownId: z.string(), tenantId: z.string(), taskId: z.string().optional(), workItemId: z.string().optional(),
  question: z.string(), severity: UnknownSeverity, status: UnknownStatus,
  probes: z.array(z.string()).default([]),
  evidenceFor: z.array(z.string()).default([]), evidenceAgainst: z.array(z.string()).default([]),
  resolution: z.object({ text: z.string(), evidenceIds: z.array(z.string()).min(1) }).optional(),
  revision: z.number().int().default(1),
});
export type Unknown = z.infer<typeof Unknown>;

export const GateStatus = z.enum(['passed', 'failed', 'waived', 'blocked', 'stale']);
export type GateStatus = z.infer<typeof GateStatus>;
export interface GateResult {
  gateResultId: string; tenantId: string; taskId?: string; workItemId?: string;
  gate: Gate; status: GateStatus; proofLevel?: ProofLevel;
  evidenceIds: string[]; evidenceVersions: Record<string, number>;
  reasons: string[]; waiverApprovalId?: string; evaluatedAt: string;
}

export const Approval = z.object({
  approvalId: z.string(), tenantId: z.string(), taskId: z.string().optional(), workItemId: z.string().optional(),
  action: z.string(), sideEffectClass: SideEffectClass, packageHash: z.string(),
  requestedBy: z.string(), approver: z.string().optional(), secondApprover: z.string().optional(),
  decision: z.enum(['approved', 'rejected', 'expired']).optional(), rationale: z.string().optional(),
  requestedAt: z.string(), decidedAt: z.string().optional(), expiresAt: z.string(),
});
export type Approval = z.infer<typeof Approval>;

// ---------------------------------------------------------------- interventions
export const InterventionType = z.enum(['clarification', 'approval', 'rejection', 'steering', 'manual_edit', 'takeover', 'policy_override', 'waiver', 'cancel', 'memory_correction']);
export type InterventionType = z.infer<typeof InterventionType>;
export const InterventionReason = z.enum(['SPEC_GAP', 'AGENT_WRONG_APPROACH', 'ENV_ISSUE', 'POLICY_REQUIRED', 'QUALITY_CONCERN', 'SECURITY_CONCERN', 'SPEED', 'OTHER']);
export type InterventionReason = z.infer<typeof InterventionReason>;
export interface Intervention {
  interventionId: string; tenantId: string; taskId?: string; workItemId?: string;
  type: InterventionType; actor: string; reasonCode: InterventionReason;
  linkedAttribution?: string; durationMin?: number; payloadRef?: string; createdAt: string;
}

// ---------------------------------------------------------------- events
export interface EventEnvelope<P = unknown> {
  eventId: string; eventType: string; eventVersion: number; tenantId: string;
  projectId?: string; workItemId?: string; taskId?: string; executionId?: string;
  actor: string; occurredAt: string; correlationId: string; causationId?: string; idempotencyKey?: string;
  payload: P; schemaRef: string; prevHash?: string; entryHash?: string;
}
