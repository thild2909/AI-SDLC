/**
 * tRPC sub-router `knowledge.*` (console /knowledge). Mount with `knowledge: knowledgeRouter({ t, authed, withRoles })`.
 * RBAC: viewer+ reads; member+ writes project knowledge / relations / uploads (tenant-wide KBs: lead|admin, checked in
 * the service); approve = HUMAN lead|approver|admin (service check); retire lead|admin; access matrix edit admin.
 */
import { z } from 'zod';
import { knowledgeApiOf } from '../knowledge/api.js';
import * as M from '../knowledge/model.js';
import type { authed as Authed, t as Tt, withRoles as WithRoles } from './router.js';

export interface KnowledgeProcedureKit { t: typeof Tt; authed: typeof Authed; withRoles: typeof WithRoles }

export function knowledgeRouter({ t, authed, withRoles }: KnowledgeProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const approver = withRoles('lead', 'approver', 'admin');
  const lead = withRoles('lead', 'admin');
  const admin = withRoles('admin');
  const svc = (ctx: { facade: object }) => knowledgeApiOf(ctx.facade).svc;
  return t.router({
    /** The 12 SDLC knowledge domains (grouped by stage in the console). */
    domains: authed.query(({ ctx }) => svc(ctx).domains(ctx.caller)),
    /** One view over the 5 knowledge bases + counts per kb × domain. */
    catalog: authed.input(M.CatalogInput).query(({ ctx, input }) => svc(ctx).catalog(ctx.caller, input)),
    items: t.router({
      list: authed.input(M.ListItemsInput).query(({ ctx, input }) => svc(ctx).listItems(ctx.caller, input)),
      get: authed.input(z.object({ id: M.ItemId })).query(({ ctx, input }) => svc(ctx).getItem(ctx.caller, input.id)),
      create: writer.input(M.CreateItemInput).mutation(({ ctx, input }) => svc(ctx).createItem(ctx.caller, input)),
      addVersion: writer.input(z.object({ id: M.ItemId, version: M.AddVersionInput })).mutation(({ ctx, input }) => svc(ctx).addVersion(ctx.caller, input.id, input.version)),
      approve: approver.input(M.ApproveInput).mutation(({ ctx, input }) => svc(ctx).approve(ctx.caller, input.id, input.version)),
      retire: lead.input(M.RetireInput).mutation(({ ctx, input }) => svc(ctx).retire(ctx.caller, input.id, input.reason)),
    }),
    relations: t.router({
      list: authed.input(M.ListRelationsInput).query(({ ctx, input }) => svc(ctx).relations(ctx.caller, input)),
      add: writer.input(M.AddRelationInput).mutation(({ ctx, input }) => svc(ctx).addRelation(ctx.caller, input)),
      traverse: authed.input(M.TraverseInput).query(({ ctx, input }) => svc(ctx).traverse(ctx.caller, input)),
    }),
    accessMatrix: t.router({
      get: authed.input(z.object({ role: M.RoleId.optional() }).default({})).query(({ ctx, input }) => svc(ctx).accessMatrix(ctx.caller, input.role)),
      set: admin.input(M.SetAccessInput).mutation(({ ctx, input }) => svc(ctx).setAccess(ctx.caller, input)),
    }),
    sources: t.router({
      list: authed.input(M.ListSourcesInput).query(({ ctx, input }) => svc(ctx).listSources(ctx.caller, input)),
      upload: writer.input(M.UploadSourceInput).mutation(({ ctx, input }) => svc(ctx).uploadSource(ctx.caller, input)),
    }),
    /** Run the stage-gate projector for the caller tenant now. */
    syncStageGate: lead.mutation(({ ctx }) => knowledgeApiOf(ctx.facade).syncStageGate(ctx.caller)),
  });
}
