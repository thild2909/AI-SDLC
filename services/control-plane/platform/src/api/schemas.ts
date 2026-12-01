/** Request schemas shared by REST (/v1) and tRPC (docs/08 §9; wire shapes follow aeip/packages/api-client). */
import { z } from 'zod';
import { AcceptanceCriterion, AutonomyLevel, Gate, InterventionReason, LifecycleMode, RiskTier, SpecBody, WorkItemKind, WorkItemStatus } from '../common/contracts.js';

export const Id = z.string().min(1).max(200);
export const PageQuery = { cursor: z.string().optional(), limit: z.coerce.number().int().positive().max(200).optional() };

export const CreateProjectInput = z.object({ name: z.string().min(1).max(200), projectId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional(), policyProfile: z.string().optional(), defaultRiskFloor: RiskTier.optional() });
export const AddRepositoryInput = z.object({ provider: z.enum(['github', 'gitlab', 'bitbucket', 'azure', 'local']), externalRef: z.string().min(1), defaultBranch: z.string().optional(), appInstallationRef: z.string().nullish() });

export const CreateWorkItemInput = z.object({
  projectId: z.string().min(1), kind: WorkItemKind, title: z.string().min(1).max(500), description: z.string().max(20_000).optional(),
  riskTier: RiskTier.optional(), autonomy: AutonomyLevel.optional(), touchedPaths: z.array(z.string()).max(500).optional(), repoRef: z.string().optional(), baseCommit: z.string().optional(),
});
export const ListWorkItemsQuery = z.object({ projectId: z.string().optional(), status: WorkItemStatus.optional(), riskTier: RiskTier.optional(), ...PageQuery });
export const CancelInput = z.object({ reason: z.string().min(1).max(2000).optional() });

export const AnswerInput = z.object({ optionId: z.string().optional(), answer: z.string().optional() }).refine((v) => !!v.optionId || !!v.answer, 'optionId or answer required');

export const DraftSpecInput = z.object({ lifecycleMode: LifecycleMode.default('spec_anchored'), body: SpecBody });
export const UpdateSpecInput = z.object({ body: SpecBody });
export const AmendmentInput = z.object({
  acId: z.string().min(1), fromVersion: z.number().int().positive(), reason: z.string().min(1),
  afterText: z.string().min(1).optional(), after: AcceptanceCriterion.optional(), remove: z.boolean().optional(),
}).refine((v) => v.remove || v.afterText || v.after, 'afterText, after or remove required');
export const ApprovePlanInput = z.object({ profileHash: z.string().optional() });

export const SteerInput = z.object({ message: z.string().min(1).max(10_000), reason: InterventionReason.optional() });
export const TaskEventsQuery = z.object({ after: z.coerce.number().int().nonnegative().optional(), follow: z.enum(['true', 'false']).optional() });

export const ListInboxQuery = z.object({ kind: z.enum(['question', 'approval', 'escalation']).optional(), status: z.enum(['open', 'decided', 'expired']).optional(), ...PageQuery });
export const DecideInput = z.object({
  decision: z.enum(['approve', 'reject', 'answer', 'resolve']), optionId: z.string().optional(), answer: z.string().optional(),
  rationale: z.string().optional(), reasonCode: InterventionReason.optional(), packageHash: z.string().optional(),
});

export const EvaluateGatesInput = z.object({ gates: z.array(Gate).optional(), waivers: z.record(Gate, z.string()).optional() });
export const PutPolicyInput = z.object({ settings: z.record(z.unknown()), expectedVersion: z.number().int().nonnegative().optional() });
export const KpiQuery = z.object({ scope: z.string().default('tenant'), from: z.string().datetime().optional(), to: z.string().datetime().optional() });
export const DecisionsQuery = z.object({ sessionId: z.string().optional(), verdict: z.enum(['allow', 'ask', 'deny', 'transform']).optional(), limit: z.coerce.number().int().positive().max(1000).optional() });
