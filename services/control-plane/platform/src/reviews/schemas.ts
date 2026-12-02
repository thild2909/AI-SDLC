/** Zod input schemas of the reviews API (shared by the tRPC sub-router and the REST controller). */
import { z } from 'zod';

export const Id = z.string().min(1).max(200);
export const ChangeSetStatus = z.enum(['open', 'changes_requested', 'approved', 'merged', 'closed']);
export const ListChangeSetsInput = z.object({
  status: z.union([ChangeSetStatus, z.literal('active')]).optional(), projectId: Id.optional(), taskId: Id.optional(), workItemId: Id.optional(),
  needsMyReview: z.boolean().optional(), limit: z.number().int().min(1).max(500).optional(),
});
export const GetChangeSetInput = z.object({ id: Id, revision: z.number().int().positive().optional() });
export const CodeTreeInput = z.object({ id: Id, path: z.string().max(1000).optional(), ref: z.string().max(250).optional(), revision: z.number().int().positive().optional() });
export const CodeFileInput = z.object({ id: Id, path: z.string().min(1).max(1000), ref: z.string().max(250).optional(), revision: z.number().int().positive().optional() });
export const CreateManualInput = z.object({
  projectId: Id.optional(), taskId: Id.optional(), title: z.string().trim().min(1).max(300), unifiedDiff: z.string().min(1).max(8 * 1024 * 1024),
  baseCommit: z.string().max(64).optional(), headCommit: z.string().max(64).optional(),
}).refine((v) => v.projectId || v.taskId, { message: 'projectId or taskId is required' });
export const IngestHarnessInput = z.object({ taskId: Id, evidenceId: Id.optional() });
export const IngestPullRequestInput = z.object({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'repo must be owner/name'), number: z.number().int().positive(), projectId: Id.optional(), taskId: Id.optional(),
}).refine((v) => v.projectId || v.taskId, { message: 'projectId or taskId is required' });
export const OpenThreadInput = z.object({
  changeSetId: Id, revision: z.number().int().positive().optional(), filePath: z.string().min(1).max(1000), line: z.number().int().positive(), side: z.enum(['old', 'new']),
  body: z.string().trim().min(1).max(20_000), findingId: Id.optional(),
});
export const ReplyInput = z.object({ threadId: Id, body: z.string().trim().min(1).max(20_000) });
export const ThreadStatusInput = z.object({ threadId: Id, status: z.enum(['open', 'resolved']) });
export const DecideInput = z.object({ changeSetId: Id, decision: z.enum(['approve', 'request_changes', 'comment']), body: z.string().max(20_000).optional() });
export const CloseInput = z.object({ changeSetId: Id, status: z.enum(['merged', 'closed']), reason: z.string().max(2000).optional() });
export const RunAnalysisInput = z.object({ changeSetId: Id, skipLlm: z.boolean().optional() });
export const ApplyFindingInput = z.object({ findingId: Id, mode: z.enum(['supervised', 'autonomous']).default('supervised'), confirm: z.boolean().optional() });
export const ProposalInput = z.object({ changeSetId: Id, revision: z.number().int().positive() });
export const RejectFindingInput = z.object({ findingId: Id, reason: z.string().trim().min(3).max(2000) });
export const EvaluateGatesInput = z.object({ changeSetId: Id, gates: z.array(z.enum(['G4', 'GD'])).min(1).optional() });
/** REST (service token) agent identity: the agent role acting (agents may comment / request changes, never approve). */
export const AgentActorInput = z.object({ agent: z.string().regex(/^[a-z][a-z0-9_-]{1,40}$/).default('reviewer') });
