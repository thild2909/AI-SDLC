/**
 * tRPC sub-router `architecture.*` (console /architecture). Built from the root router's procedure kit (passed in, so
 * there is no runtime import cycle with router.ts) and the per-app ArchitectureService registered against the facade.
 * Same RBAC as REST: viewer reads; member+ edits; lead/approver/admin request ADR acceptance / deprecate.
 */
import { z } from 'zod';
import * as M from '../architecture/model.js';
import { architectureOf } from '../architecture/registry.js';
import type { authed as Authed, t as T, withRoles as WithRoles } from './router.js';

export interface ProcedureKit { t: typeof T; authed: typeof Authed; withRoles: typeof WithRoles }

const Id = z.string().min(1).max(200);

export function architectureRouter({ t, authed, withRoles }: ProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const approver = withRoles('lead', 'approver', 'admin');
  const svc = (ctx: { facade: object }) => architectureOf(ctx.facade);
  return t.router({
    documents: t.router({
      list: authed.input(M.ListDocumentsInput).query(({ ctx, input }) => svc(ctx).listDocuments(ctx.caller, input)),
      get: authed.input(z.object({ id: Id, version: z.number().int().positive().optional() })).query(({ ctx, input }) => svc(ctx).getDocument(ctx.caller, input.id, input.version)),
      create: writer.input(M.CreateDocumentInput).mutation(({ ctx, input }) => svc(ctx).createDocument(ctx.caller, input)),
      update: writer.input(z.object({ id: Id, patch: M.UpdateDocumentInput })).mutation(({ ctx, input }) => svc(ctx).updateDocument(ctx.caller, input.id, input.patch)),
      saveVersion: writer.input(z.object({ id: Id, version: M.SaveVersionInput })).mutation(({ ctx, input }) => svc(ctx).saveVersion(ctx.caller, input.id, input.version)),
      diff: authed.input(z.object({ id: Id, from: z.number().int().positive(), to: z.number().int().positive() })).query(({ ctx, input }) => svc(ctx).diff(ctx.caller, input.id, input.from, input.to)),
    }),
    adrs: t.router({
      list: authed.input(M.ListAdrsInput).query(({ ctx, input }) => svc(ctx).listAdrs(ctx.caller, input)),
      get: authed.input(z.object({ id: Id })).query(({ ctx, input }) => svc(ctx).getAdr(ctx.caller, input.id)),
      create: writer.input(M.CreateAdrInput).mutation(({ ctx, input }) => svc(ctx).createAdr(ctx.caller, input)),
      update: writer.input(z.object({ id: Id, patch: M.UpdateAdrInput })).mutation(({ ctx, input }) => svc(ctx).updateAdr(ctx.caller, input.id, input.patch)),
      transition: approver.input(z.object({ id: Id, transition: M.AdrTransitionInput })).mutation(({ ctx, input }) => svc(ctx).transitionAdr(ctx.caller, input.id, input.transition)),
      linkWorkItem: writer.input(z.object({ id: Id, workItemId: Id, link: z.boolean().default(true) })).mutation(({ ctx, input }) => svc(ctx).linkAdrWorkItem(ctx.caller, input.id, input.workItemId, input.link)),
    }),
    links: t.router({
      list: authed.input(M.ListLinksInput).query(({ ctx, input }) => svc(ctx).listLinks(ctx.caller, input)),
      upsert: writer.input(M.ComponentLinkInput).mutation(({ ctx, input }) => svc(ctx).upsertLink(ctx.caller, input)),
      delete: writer.input(z.object({ id: Id })).mutation(({ ctx, input }) => svc(ctx).deleteLink(ctx.caller, input.id)),
    }),
    generateFromRepo: writer.input(M.GenerateFromRepoInput).mutation(({ ctx, input }) => svc(ctx).generateFromRepo(ctx.caller, input)),
    draftFromWorkItem: writer.input(M.DraftFromWorkItemInput).mutation(({ ctx, input }) => svc(ctx).draftFromWorkItem(ctx.caller, input)),
    forWorkItem: authed.input(z.object({ workItemId: Id })).query(({ ctx, input }) => svc(ctx).forWorkItem(ctx.caller, input.workItemId)),
  });
}
