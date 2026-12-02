/**
 * tRPC sub-router `backlog.*` (console /backlog, PRD view, requirement attachments). Built from the root router's
 * procedure kit (no runtime import cycle with router.ts). Same RBAC as REST: viewers read; member+ write.
 * Work item create / update / list with backlog fields live on `workItems.*`.
 */
import { z } from 'zod';
import * as S from '../api/schemas.js';
import type { authed as Authed, t as T, withRoles as WithRoles } from './router.js';

export interface ProcedureKit { t: typeof T; authed: typeof Authed; withRoles: typeof WithRoles }

export function backlogRouter({ t, authed, withRoles }: ProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const id = z.object({ id: S.Id });
  return t.router({
    tree: authed.input(S.BacklogTreeQuery).query(({ ctx, input }) => ctx.facade.backlogTree(ctx.caller, input)),
    dependencies: authed.input(id).query(({ ctx, input }) => ctx.facade.dependencies(ctx.caller, input.id)),
    setDependencies: writer.input(z.object({ id: S.Id }).merge(S.SetDependenciesInput)).mutation(({ ctx, input }) => ctx.facade.setDependencies(ctx.caller, input.id, input.dependsOn)),
    /** Product Agent decomposition (epic → features, feature → stories): propose, review, accept selected / dismiss. */
    decompose: writer.input(z.object({ id: S.Id }).merge(S.DecomposeInput)).mutation(({ ctx, input: { id: wid, ...rest } }) => ctx.facade.decomposeWorkItem(ctx.caller, wid, rest)),
    decompositions: authed.input(id).query(({ ctx, input }) => ctx.facade.listDecompositions(ctx.caller, input.id)),
    acceptDecomposition: writer.input(z.object({ id: S.Id, proposalId: S.Id }).merge(S.AcceptDecompositionInput)).mutation(({ ctx, input: { id: wid, proposalId, ...rest } }) => ctx.facade.acceptDecomposition(ctx.caller, wid, proposalId, rest)),
    dismissDecomposition: writer.input(z.object({ id: S.Id, proposalId: S.Id })).mutation(({ ctx, input }) => ctx.facade.dismissDecomposition(ctx.caller, input.id, input.proposalId)),
    attachments: t.router({
      list: authed.input(z.object({ workItemId: S.Id })).query(({ ctx, input }) => ctx.facade.listAttachments(ctx.caller, input.workItemId)),
      upload: writer.input(z.object({ workItemId: S.Id, attachment: S.AttachmentUploadInput })).mutation(({ ctx, input }) => ctx.facade.uploadAttachment(ctx.caller, input.workItemId, input.attachment)),
      get: authed.input(id).query(({ ctx, input }) => ctx.facade.attachment(ctx.caller, input.id)),
      content: authed.input(id).query(({ ctx, input }) => ctx.facade.attachmentContent(ctx.caller, input.id)),
      remove: writer.input(id).mutation(({ ctx, input }) => ctx.facade.removeAttachment(ctx.caller, input.id)),
    }),
  });
}
