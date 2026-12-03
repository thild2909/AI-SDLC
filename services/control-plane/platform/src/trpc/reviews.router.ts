/**
 * tRPC sub-router `reviews.*` (console /reviews). Built from the root router's procedure kit (no runtime import cycle)
 * and the per-app ReviewService registered against the facade. RBAC: viewer reads; member+ ingests, comments, requests
 * changes, runs the Code Review Agent and applies/rejects findings; approving additionally goes through the risk-tier
 * approval rules in the service (approver role for T2+, 2 distinct approvers for T3+, never the author).
 */
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { reviewsOf } from '../reviews/registry.js';
import type { ReviewActor } from '../reviews/reviews.service.js';
import * as S from '../reviews/schemas.js';
import type { authed as Authed, t as T, withRoles as WithRoles } from './router.js';

export interface ReviewsProcedureKit { t: typeof T; authed: typeof Authed; withRoles: typeof WithRoles }

/** Console callers are humans (service credentials are refused by `authed`). */
export const humanActor = (c: Caller): ReviewActor => ({ id: c.principal.id, kind: 'human', roles: c.roles });

export function reviewsRouter({ t, authed, withRoles }: ReviewsProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const svc = (ctx: { facade: object }) => reviewsOf(ctx.facade);
  return t.router({
    list: authed.input(S.ListChangeSetsInput).query(({ ctx, input }) => svc(ctx).list(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    get: authed.input(S.GetChangeSetInput).query(({ ctx, input }) => svc(ctx).get(ctx.caller.tenantId, humanActor(ctx.caller), input.id, input.revision)),
    diff: authed.input(S.GetChangeSetInput).query(({ ctx, input }) => svc(ctx).diff(ctx.caller.tenantId, input.id, input.revision)),
    traceability: authed.input(S.GetChangeSetInput.pick({ id: true })).query(({ ctx, input }) => svc(ctx).traceability(ctx.caller.tenantId, input.id)),
    security: authed.input(S.GetChangeSetInput.pick({ id: true })).query(({ ctx, input }) => svc(ctx).security(ctx.caller.tenantId, input.id)),
    codeTree: authed.input(S.CodeTreeInput).query(({ ctx, input }) => svc(ctx).codeTree(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    codeFile: authed.input(S.CodeFileInput).query(({ ctx, input }) => svc(ctx).codeFile(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    preview: authed.input(S.GetChangeSetInput.pick({ id: true })).query(({ ctx, input }) => svc(ctx).previewState(ctx.caller.tenantId, humanActor(ctx.caller), input.id)),
    // the work item's result (change set harness / wi:<id>): the deliverables pane's Preview button (SDLC step 5)
    workItemPreview: authed.input(z.object({ workItemId: z.string().min(1).max(128) })).query(({ ctx, input }) => svc(ctx).workItemPreviewState(ctx.caller.tenantId, humanActor(ctx.caller), input.workItemId)),
    previewLogs: authed.input(S.GetChangeSetInput.pick({ id: true })).query(({ ctx, input }) => svc(ctx).previewLogs(ctx.caller.tenantId, humanActor(ctx.caller), input.id)),
    startPreview: writer.input(S.GetChangeSetInput.pick({ id: true })).mutation(({ ctx, input }) => svc(ctx).startPreview(ctx.caller.tenantId, humanActor(ctx.caller), input.id)),
    stopPreview: writer.input(S.GetChangeSetInput.pick({ id: true })).mutation(({ ctx, input }) => svc(ctx).stopPreview(ctx.caller.tenantId, humanActor(ctx.caller), input.id)),
    createManual: writer.input(S.CreateManualInput).mutation(({ ctx, input }) => svc(ctx).createManual(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    ingestHarness: writer.input(S.IngestHarnessInput).mutation(({ ctx, input }) => svc(ctx).ingestHarnessDiff(ctx.caller.tenantId, `human:${ctx.caller.principal.id}`, input)),
    ingestPullRequest: writer.input(S.IngestPullRequestInput).mutation(({ ctx, input }) => svc(ctx).ingestPullRequest(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    openThread: writer.input(S.OpenThreadInput).mutation(({ ctx, input }) => svc(ctx).openThread(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    reply: writer.input(S.ReplyInput).mutation(({ ctx, input }) => svc(ctx).reply(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    setThreadStatus: writer.input(S.ThreadStatusInput).mutation(({ ctx, input }) => svc(ctx).setThreadStatus(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    decide: writer.input(S.DecideInput).mutation(({ ctx, input }) => svc(ctx).decide(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    close: writer.input(S.CloseInput).mutation(({ ctx, input }) => svc(ctx).close(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    runAnalysis: writer.input(S.RunAnalysisInput).mutation(({ ctx, input }) => svc(ctx).runAnalysis(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    applyFinding: writer.input(S.ApplyFindingInput).mutation(({ ctx, input }) => svc(ctx).applyFinding(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    confirmProposal: writer.input(S.ProposalInput).mutation(({ ctx, input }) => svc(ctx).confirmProposal(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    discardProposal: writer.input(S.ProposalInput).mutation(({ ctx, input }) => svc(ctx).discardProposal(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    rejectFinding: writer.input(S.RejectFindingInput).mutation(({ ctx, input }) => svc(ctx).rejectFinding(ctx.caller.tenantId, humanActor(ctx.caller), input)),
    evaluateGates: writer.input(S.EvaluateGatesInput).mutation(({ ctx, input }) => svc(ctx).evaluateGates(ctx.caller.tenantId, input.changeSetId, input.gates)),
  });
}
