/**
 * tRPC sub-router `contextModels.*` (console /context-models). Built from the root router's procedure kit (no runtime
 * import cycle with router.ts) and the per-app ContextModelsService registered against the facade.
 * RBAC (same as REST): every member of the tenant reads; lead/admin write templates; member+ preview; admin changes
 * routing (production changes wait for an Inbox approval by a different approver).
 */
import { z } from 'zod';
import * as M from '../context-models/model.js';
import { contextModelsOf } from '../context-models/registry.js';
import type { authed as Authed, t as T, withRoles as WithRoles } from './router.js';

export interface ProcedureKit { t: typeof T; authed: typeof Authed; withRoles: typeof WithRoles }
const Id = z.string().min(1).max(200);

export function contextModelsRouter({ t, authed, withRoles }: ProcedureKit) {
  const lead = withRoles('lead', 'admin');
  const member = withRoles('member', 'lead', 'approver', 'admin');
  const admin = withRoles('admin');
  const svc = (ctx: { facade: object }) => contextModelsOf(ctx.facade);
  return t.router({
    templates: t.router({
      list: authed.input(M.ListTemplatesInput).query(({ ctx, input }) => svc(ctx).listTemplates(ctx.caller, input)),
      get: authed.input(z.object({ templateId: M.TemplateId, version: z.number().int().min(1).optional() })).query(({ ctx, input }) => svc(ctx).getTemplate(ctx.caller, input.templateId, input.version)),
      createVersion: lead.input(M.CreateTemplateVersionInput).mutation(({ ctx, input }) => svc(ctx).createVersion(ctx.caller, input)),
      activate: lead.input(M.ActivateTemplateInput).mutation(({ ctx, input }) => svc(ctx).activate(ctx.caller, input)),
      diff: authed.input(M.DiffTemplatesInput).query(({ ctx, input }) => svc(ctx).diff(ctx.caller, input.templateId, input.from, input.to)),
    }),
    manifests: t.router({
      list: authed.input(M.ListManifestsInput).query(({ ctx, input }) => svc(ctx).listManifests(ctx.caller, input)),
      get: authed.input(z.object({ id: Id })).query(({ ctx, input }) => svc(ctx).getManifest(ctx.caller, input.id)),
      tasks: authed.query(({ ctx }) => svc(ctx).inspectableTasks(ctx.caller)),
      preview: member.input(M.PreviewInput).mutation(({ ctx, input }) => svc(ctx).preview(ctx.caller, input)),
    }),
    models: t.router({
      registry: authed.query(({ ctx }) => svc(ctx).registry(ctx.caller)),
      changes: authed.query(({ ctx }) => svc(ctx).listRoutingChanges(ctx.caller)),
      validate: admin.input(z.object({ override: z.record(z.unknown()) })).mutation(({ ctx, input }) => svc(ctx).validateRouting(ctx.caller, input.override)),
      requestChange: admin.input(M.RoutingChangeInput).mutation(({ ctx, input }) => svc(ctx).requestRoutingChange(ctx.caller, input)),
      applyChange: admin.input(z.object({ changeId: Id })).mutation(({ ctx, input }) => svc(ctx).apply(ctx.caller, input.changeId)),
      cancelChange: admin.input(z.object({ changeId: Id })).mutation(({ ctx, input }) => svc(ctx).cancel(ctx.caller, input.changeId)),
    }),
    /** Binding contract (Settings UI): write-only provider credentials; prod changes wait for an Inbox approval. */
    providers: t.router({
      list: member.query(({ ctx }) => svc(ctx).listProviders(ctx.caller)),
      setCredential: admin.input(M.SetCredentialInput).mutation(({ ctx, input }) => svc(ctx).setCredential(ctx.caller, input)),
      clearCredential: admin.input(M.ProviderRef).mutation(({ ctx, input }) => svc(ctx).clearCredential(ctx.caller, input)),
      test: admin.input(M.ProviderRef).mutation(({ ctx, input }) => svc(ctx).testProvider(ctx.caller, input)),
    }),
    tools: authed.query(({ ctx }) => svc(ctx).tools(ctx.caller)),
    usage: authed.input(M.UsageQuery).query(({ ctx, input }) => svc(ctx).usage(ctx.caller, input)),
  });
}
