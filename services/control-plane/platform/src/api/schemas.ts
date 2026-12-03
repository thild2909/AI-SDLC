/** Request schemas shared by REST (/v1) and tRPC (docs/08 §9; wire shapes follow aeip/packages/api-client). */
import { z } from 'zod';
import { AcceptanceCriterion, AutonomyLevel, Gate, InterventionReason, LifecycleMode, RiskTier, SpecBody, WorkItemKind, WorkItemStatus } from '../common/contracts.js';

export const Id = z.string().min(1).max(200);
export const PageQuery = { cursor: z.string().optional(), limit: z.coerce.number().int().positive().max(200).optional() };

export const UpdateProjectInput = z.object({
  name: z.string().trim().min(1).max(200).optional(), policyProfile: z.string().min(1).max(64).optional(), defaultRiskFloor: RiskTier.optional(),
}).strict();
export const CreateProjectInput = z.object({ name: z.string().min(1).max(200), projectId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional(), policyProfile: z.string().optional(), defaultRiskFloor: RiskTier.optional() });
export const AddRepositoryInput = z.object({ provider: z.enum(['github', 'gitlab', 'bitbucket', 'azure', 'local']), externalRef: z.string().min(1), defaultBranch: z.string().optional(), appInstallationRef: z.string().nullish() });

// ------------------------------------------------------------------ product backlog (0037)
export const BacklogLevel = z.enum(['epic', 'feature', 'story']);
export const MoscowPriority = z.enum(['must', 'should', 'could', 'wont']);
export const ValueScore = z.number().finite().min(0).max(1000);
export const SourceKind = z.enum(['document', 'email', 'meeting_notes', 'other']);
/** Requirement attachment (base64 content; ≤ 2 MiB raw — see backlog/extract.ts ATTACHMENT_LIMITS). */
export const AttachmentUploadInput = z.object({
  filename: z.string().trim().min(1).max(255), contentType: z.string().trim().max(200).optional(), contentBase64: z.string().min(1).max(2_900_000),
  sourceKind: SourceKind.optional(),
  /** Text extracted by the uploader (console server) — used only for types the platform cannot extract (PDF, Word). */
  extractedText: z.string().max(1_000_000).optional(),
}).strict();
const BoolQuery = z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]);

export const CreateWorkItemInput = z.object({
  projectId: z.string().min(1), kind: WorkItemKind, title: z.string().min(1).max(500), description: z.string().max(20_000).optional(),
  riskTier: RiskTier.optional(), autonomy: AutonomyLevel.optional(), touchedPaths: z.array(z.string()).max(500).optional(), repoRef: z.string().optional(), baseCommit: z.string().optional(),
  /** Autopilot (console Autonomous mode): the platform decides the work item's Inbox items after a grace period (inbox/autopilot.ts). */
  autopilot: z.boolean().optional(),
  /** Client idempotency key: a retried create with the same key returns the work item the first request created. */
  idempotencyKey: z.string().trim().min(1).max(200).regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces').optional(),
  /** Backlog level (default story). Epics / features are planning containers: they are not submitted to the orchestrator. */
  level: BacklogLevel.optional(),
  /** Parent in the backlog: feature → epic; story → epic | feature (same project). */
  parentWorkItemId: Id.optional(),
  priority: MoscowPriority.optional(), valueScore: ValueScore.optional(),
  /** Requirement dependencies (work items of the same project). */
  dependsOn: z.array(Id).max(50).optional(),
  /** Requirement sources attached before the story is submitted (their extracted text reaches Clarify / DraftSpec). */
  attachments: z.array(AttachmentUploadInput).max(5).optional(),
  /** false: create the story without submitting it (attach sources first, then `:start`). Default true. */
  start: z.boolean().optional(),
});
/** PATCH /v1/work-items/{id} · tRPC workItems.update — backlog placement, priority, dependencies, title / description. */
export const UpdateWorkItemInput = z.object({
  title: z.string().trim().min(1).max(500).optional(), description: z.string().max(20_000).optional(),
  parentWorkItemId: Id.nullable().optional(), priority: MoscowPriority.nullable().optional(), valueScore: ValueScore.nullable().optional(),
  dependsOn: z.array(Id).max(50).optional(),
}).strict().refine((v) => Object.values(v).some((x) => x !== undefined), 'nothing to update');
export const SetDependenciesInput = z.object({ dependsOn: z.array(Id).max(50) }).strict();
/** POST /v1/work-items/{id}:decompose · tRPC backlog.decompose — Product Agent proposal for an epic / feature. */
export const DecomposeInput = z.object({
  /** Upper bound on proposed children (default 12). */
  maxItems: z.number().int().min(1).max(30).optional(),
  /** Children of an epic: features (default) or stories directly. A feature always decomposes into stories. */
  childLevel: z.enum(['feature', 'story']).optional(),
}).strict();
const ProposalRef = z.string().trim().min(1).max(40);
/** POST /v1/work-items/{id}/decompositions/{pid}:accept — creates the selected proposal items (optionally edited). */
export const AcceptDecompositionInput = z.object({
  items: z.array(ProposalRef).min(1).max(30),
  edits: z.record(ProposalRef, z.object({
    title: z.string().trim().min(1).max(500).optional(), description: z.string().max(15_000).optional(),
    priority: MoscowPriority.optional(), valueScore: ValueScore.optional(),
  }).strict()).optional(),
  /** false: create stories without submitting them (default true: submitted per the usual rules, incl. dependency hold). */
  start: z.boolean().optional(),
}).strict();
/** GET /v1/backlog · tRPC backlog.tree — the project's backlog tree, or the subtree under rootId. */
export const BacklogTreeQuery = z.object({ projectId: z.string().min(1).optional(), rootId: Id.optional() }).refine((v) => !!v.projectId || !!v.rootId, 'projectId or rootId required');
/** POST /v1/work-items/{id}:autopilot · tRPC workItems.setAutopilot */
export const SetAutopilotInput = z.object({ enabled: z.boolean() });
export const ListWorkItemsQuery = z.object({ projectId: z.string().optional(), status: WorkItemStatus.optional(), riskTier: RiskTier.optional(),
  /** Backlog filters: level, direct children of a parent, or only items without a parent (rootsOnly). */
  level: BacklogLevel.optional(), parentWorkItemId: Id.optional(), rootsOnly: BoolQuery.optional(), ...PageQuery });
/** Cancelling a work item always needs a human-readable reason (the state machine's note-required guard). */
export const CancelReason = z.string().trim().min(1, 'a cancellation reason is required').max(2000);
export const CancelInput = z.object({ reason: CancelReason });
/** Rework of a work item left in_progress (release changes requested) or rolled_back: what must change. */
export const ReworkInput = z.object({ feedback: z.string().trim().min(1, 'rework needs feedback (what must change)').max(8000) });
export const Version = z.coerce.number().int().positive();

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

export const ListInboxQuery = z.object({ kind: z.enum(['question', 'approval', 'escalation']).optional(), status: z.enum(['open', 'decided', 'expired', 'cancelled']).optional(), ...PageQuery });
export const DecideInput = z.object({
  decision: z.enum(['approve', 'reject', 'answer', 'resolve']), optionId: z.string().optional(), answer: z.string().optional(),
  rationale: z.string().optional(), reasonCode: InterventionReason.optional(), packageHash: z.string().optional(),
});

export const EvaluateGatesInput = z.object({ gates: z.array(Gate).optional(), waivers: z.record(Gate, z.string()).optional() });
/** Findings lifecycle (0027). proofLevel / verificationStatus are computed by the platform and never accepted from callers. */
export const ReportFindingInput = z.object({
  taskId: z.string().min(1).optional(), source: z.enum(['security_scan', 'review', 'verifier', 'test', 'human']), category: z.string().min(1).max(100),
  severity: z.enum(['info', 'low', 'medium', 'high', 'critical']), title: z.string().min(1).max(500), fingerprint: z.string().min(1).max(200).optional(),
  evidenceIds: z.array(z.string().min(1)).min(1), acceptanceRefs: z.array(z.string().min(1)).optional(), publication: z.enum(['internal', 'reported']).optional(),
}).strict();
export const RecordRetestInput = z.object({ result: z.enum(['still_present', 'not_reproduced', 'inconclusive']), evidenceIds: z.array(z.string().min(1)).min(1), commitSha: z.string().min(1).max(100).optional(), runAt: z.string().datetime().optional() }).strict();
export const SetFindingDispositionInput = z.object({ disposition: z.enum(['open', 'accepted_risk', 'false_positive', 'wont_fix', 'fixed']), reason: z.string().max(5000).optional() }).strict();
export const PutPolicyInput = z.object({ settings: z.record(z.unknown()), expectedVersion: z.number().int().nonnegative().optional() });
export const KpiQuery = z.object({ scope: z.string().default('tenant'), from: z.string().datetime().optional(), to: z.string().datetime().optional() });
/** Admin: outbox dead letters (default: pending = not yet requeued). */
export const DeadLettersQuery = z.object({ status: z.enum(['pending', 'all']).default('pending'), limit: z.coerce.number().int().positive().max(500).optional() });
export const DeadLetterId = z.coerce.number().int().positive();
export const DecisionsQuery = z.object({ sessionId: z.string().optional(), verdict: z.enum(['allow', 'ask', 'deny', 'transform']).optional(), limit: z.coerce.number().int().positive().max(1000).optional() });
