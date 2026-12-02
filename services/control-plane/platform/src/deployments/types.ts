/**
 * Deployments domain vocabulary (release management): environments with an ordered promotion path and protection
 * rules, releases (versioned sets of work items + artifact digests), deployments (one run of a release on one
 * environment) and rollbacks. Decorator-free (consumed by the tRPC type graph / console).
 */
import { z } from 'zod';
import { RiskTier } from '../common/contracts.js';

export const EnvironmentKind = z.enum(['development', 'staging', 'production', 'custom']);
export type EnvironmentKind = z.infer<typeof EnvironmentKind>;
export const HealthStatus = z.enum(['unknown', 'healthy', 'degraded', 'down']);
export type HealthStatus = z.infer<typeof HealthStatus>;

export const ReleaseStatus = z.enum(['draft', 'pending_approval', 'approved', 'rejected', 'deploying', 'verifying', 'released', 'failed', 'rolled_back', 'cancelled']);
export type ReleaseStatus = z.infer<typeof ReleaseStatus>;
export const DeploymentStatus = z.enum(['pending', 'awaiting_approval', 'running', 'verifying', 'succeeded', 'failed', 'rolled_back', 'cancelled']);
export type DeploymentStatus = z.infer<typeof DeploymentStatus>;
export const ReleaseItemState = z.enum(['included', 'releasing', 'released', 'rolled_back']);
export type ReleaseItemState = z.infer<typeof ReleaseItemState>;
export const RollbackStrategy = z.enum(['redeploy_previous', 'undeploy', 'none']);
export type RollbackStrategy = z.infer<typeof RollbackStrategy>;
export const ProductionEvidenceKind = z.enum(['smoke', 'canary', 'telemetry']);
export type ProductionEvidenceKind = z.infer<typeof ProductionEvidenceKind>;

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM (UTC)');
/** Freeze windows: absolute (`once`) or recurring every week (`weekly`, UTC, days 0=Sunday … 6=Saturday; end < start spans midnight). */
export const FreezeWindow = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), start: z.string().datetime(), end: z.string().datetime(), reason: z.string().trim().min(1).max(200) }),
  z.object({ kind: z.literal('weekly'), days: z.array(z.number().int().min(0).max(6)).min(1).max(7), startTime: HHMM, endTime: HHMM, reason: z.string().trim().min(1).max(200) }),
]).superRefine((w, ctx) => {
  if (w.kind === 'once' && new Date(w.end).getTime() <= new Date(w.start).getTime()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['end'], message: 'end must be after start' });
  if (w.kind === 'weekly' && w.startTime === w.endTime) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endTime'], message: 'startTime and endTime must differ' });
});
export type FreezeWindow = z.infer<typeof FreezeWindow>;

/** Protection rules of an environment. `requiredApprovers` is a floor: production and T3+ always need 2 (2-person rule). */
export const Protection = z.object({
  requiredApprovers: z.number().int().min(0).max(2).default(0),
  maxTier: RiskTier.default('T4'),
  freezeWindows: z.array(FreezeWindow).max(50).default([]),
});
export type Protection = z.infer<typeof Protection>;

/**
 * Cloud cost guardrails of an environment (all optional; empty ⇒ no cost guardrail beyond the new-production rule).
 * `estimatedMonthlyCost` is the human/FinOps estimate of what the environment costs per month once deployed with the
 * current target configuration; `maxReplicas` caps scale-ups (kubernetes `replicas`, aws-ecs `desiredCount`).
 */
export const InstanceSize = z.enum(['xs', 's', 'm', 'l', 'xl', '2xl']);
export type InstanceSize = z.infer<typeof InstanceSize>;
export const Currency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code (e.g. USD)');
export const CostConfig = z.object({
  estimatedMonthlyCost: z.number().min(0).max(10_000_000).optional(),
  currency: Currency.optional(),
  maxReplicas: z.number().int().min(0).max(1000).optional(),
  instanceSize: InstanceSize.optional(),
}).strict();
export type CostConfig = z.infer<typeof CostConfig>;

const Id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/, 'invalid id');
export const EnvName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'lower-case letters, digits and dashes, starting with a letter (max 40)');
export const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'expected sha256:<64 lower-case hex>');
export const Artifact = z.object({ name: z.string().trim().min(1).max(200), digest: Digest });
export type Artifact = z.infer<typeof Artifact>;
export const Version = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/, 'version: letters, digits and . + _ - (max 64)');

export const CreateEnvironmentInput = z.object({
  projectId: Id, name: EnvName, kind: EnvironmentKind, position: z.number().int().min(0).max(1000).optional(),
  description: z.string().max(2000).default(''), protection: Protection.default({}),
  driver: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/), targetConfig: z.record(z.unknown()).default({}), cost: CostConfig.default({}),
});
export type CreateEnvironmentInput = z.infer<typeof CreateEnvironmentInput>;
export const UpdateEnvironmentInput = z.object({
  id: Id, expectedRevision: z.number().int().positive(),
  kind: EnvironmentKind.optional(), position: z.number().int().min(0).max(1000).optional(), description: z.string().max(2000).optional(),
  protection: Protection.optional(), driver: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/).optional(), targetConfig: z.record(z.unknown()).optional(), cost: CostConfig.optional(),
});
export type UpdateEnvironmentInput = z.infer<typeof UpdateEnvironmentInput>;

export const CreateReleaseInput = z.object({
  projectId: Id, version: Version, title: z.string().trim().min(1).max(200), notes: z.string().max(10_000).default(''),
  workItemIds: z.array(Id).min(1).max(200), artifacts: z.array(Artifact).max(100).default([]),
});
export type CreateReleaseInput = z.infer<typeof CreateReleaseInput>;
export const UpdateReleaseInput = z.object({
  id: Id, title: z.string().trim().min(1).max(200).optional(), notes: z.string().max(10_000).optional(),
  workItemIds: z.array(Id).min(1).max(200).optional(), artifacts: z.array(Artifact).max(100).optional(),
});
export type UpdateReleaseInput = z.infer<typeof UpdateReleaseInput>;
export const SubmitReleaseInput = z.object({ id: Id, environmentId: Id });
export const DecideReleaseInput = z.object({ id: Id, decision: z.enum(['approve', 'reject']), rationale: z.string().trim().min(1).max(2000) });
export const RollbackReleaseInput = z.object({ id: Id, environmentId: Id.optional(), reason: z.string().trim().min(1).max(2000) });
export const CancelReleaseInput = z.object({ id: Id, reason: z.string().trim().max(2000).optional() });
export const ListReleasesQuery = z.object({ projectId: Id.optional(), status: ReleaseStatus.optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });
export const ListDeploymentsQuery = z.object({ projectId: Id.optional(), releaseId: Id.optional(), environmentId: Id.optional(), cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });
export const LogsQuery = z.object({ after: z.coerce.number().int().min(-1).optional(), limit: z.coerce.number().int().min(1).max(5000).optional() });
export const ProjectQuery = z.object({ projectId: Id.optional() });
/** Per-project cost policy: deployments whose estimated monthly cost delta exceeds the threshold need a human approval. */
export const SetCostPolicyInput = z.object({ projectId: Id, autoApproveMonthlyDelta: z.number().min(0).max(10_000_000), currency: Currency.default('USD'), expectedRevision: z.number().int().min(0).optional() });
export type SetCostPolicyInput = z.infer<typeof SetCostPolicyInput>;
export interface CostPolicyRecord { projectId: string; autoApproveMonthlyDelta: number; currency: string; revision: number; updatedBy: string | null; updatedAt: string | null; isDefault: boolean }
/** What a deployment costs as configured (recorded on the deployment: the baseline of the next delta). */
export interface CostSnapshot { estimatedMonthlyCost: number | null; currency: string; replicas: number | null; maxReplicas: number | null; instanceSize: InstanceSize | null }
/** Outcome of the cost guardrail for one deployment run (shown in the approval). */
export interface CostGuardrail {
  requiresApproval: boolean; reasons: string[]; notes: string[]; snapshot: CostSnapshot; previous: CostSnapshot | null; delta: number | null;
  threshold: number; currency: string; newProduction: boolean; summary: string;
}

export interface RollbackPlan { strategy: RollbackStrategy; toReleaseId?: string; toVersion?: string; artifacts: Artifact[]; steps: string[]; previousDeploymentId?: string }

export interface EnvironmentRecord {
  environmentId: string; tenantId: string; projectId: string; name: string; kind: EnvironmentKind; position: number; description: string;
  protection: Protection; driver: string; targetConfig: Record<string, unknown>; cost: CostConfig; currentReleaseId: string | null; currentDeploymentId: string | null;
  healthStatus: HealthStatus; healthDetail: Record<string, unknown>; healthCheckedAt: string | null; revision: number;
  createdBy: string; createdAt: string; updatedAt: string; archivedAt: string | null;
}
export interface ReleaseRecord {
  releaseId: string; tenantId: string; projectId: string; version: string; title: string; notes: string; status: ReleaseStatus;
  artifacts: Artifact[]; maxTier: z.infer<typeof RiskTier>; targetEnvironmentId: string | null; currentDeploymentId: string | null; statusReason: string | null;
  revision: number; createdBy: string; createdAt: string; updatedAt: string; releasedAt: string | null;
}
export interface ReleaseItemRecord { releaseId: string; workItemId: string; title: string; riskTier: z.infer<typeof RiskTier>; state: ReleaseItemState; updatedAt: string }
export interface DeploymentRecord {
  deploymentId: string; tenantId: string; releaseId: string; environmentId: string; kind: 'deploy' | 'rollback'; status: DeploymentStatus; driver: string; version: string;
  previousReleaseId: string | null; rollbackPlan: RollbackPlan | null; approvalId: string | null; inboxItemId: string | null; requiredApprovals: number;
  workflowId: string | null; runId: string | null; requestedBy: string; error: string | null; verification: Record<string, { passed: boolean; evidenceId: string; method: string; summary: string }>;
  /** cost guardrail evaluated for this run (null: run created before cost guardrails / rollback runs) */
  cost: CostGuardrail | null;
  createdAt: string; startedAt: string | null; finishedAt: string | null; updatedAt: string;
}
export interface RollbackRecord {
  rollbackId: string; tenantId: string; releaseId: string; environmentId: string; deploymentId: string; rollbackDeploymentId: string | null; toReleaseId: string | null;
  trigger: 'automatic' | 'manual'; reason: string; plan: RollbackPlan; status: 'running' | 'succeeded' | 'failed'; error: string | null; requestedBy: string; createdAt: string; finishedAt: string | null;
}
export interface LogLine { seq: number; at: string; stream: 'stdout' | 'stderr' | 'system'; line: string }
