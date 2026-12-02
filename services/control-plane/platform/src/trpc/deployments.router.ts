/**
 * tRPC sub-router `deployments.*` (console /deployments). Built from the root router's procedure kit (no runtime import
 * cycle with router.ts) and the DeploymentsApi bound to the facade at bootstrap. RBAC mirrors REST:
 * viewer reads; member+ creates/edits/submits/cancels releases; lead/admin manage environments;
 * approver/lead/admin approve (via the Inbox) and request rollbacks.
 */
import { z } from 'zod';
import { deploymentsApiOf } from '../deployments/api.js';
import * as T from '../deployments/types.js';
import type { authed as Authed, t as Tt, withRoles as WithRoles } from './router.js';

export interface DeploymentsProcedureKit { t: typeof Tt; authed: typeof Authed; withRoles: typeof WithRoles }

const Id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

export function deploymentsRouter({ t, authed, withRoles }: DeploymentsProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const admin = withRoles('lead', 'admin');
  const approver = withRoles('approver', 'lead', 'admin');
  const api = (ctx: { facade: object }) => deploymentsApiOf(ctx.facade);
  return t.router({
    targetSchemas: authed.query(({ ctx }) => api(ctx).targetSchemas(ctx.caller)),
    board: authed.input(T.ProjectQuery).query(({ ctx, input }) => api(ctx).board(ctx.caller, input)),
    candidates: authed.input(z.object({ projectId: Id })).query(({ ctx, input }) => api(ctx).candidates(ctx.caller, input.projectId)),
    costPolicy: t.router({
      get: authed.input(z.object({ projectId: Id })).query(({ ctx, input }) => api(ctx).getCostPolicy(ctx.caller, input.projectId)),
      set: admin.input(T.SetCostPolicyInput).mutation(({ ctx, input }) => api(ctx).setCostPolicy(ctx.caller, input)),
    }),
    environments: t.router({
      list: authed.input(T.ProjectQuery).query(({ ctx, input }) => api(ctx).listEnvironments(ctx.caller, input)),
      get: authed.input(z.object({ id: Id })).query(({ ctx, input }) => api(ctx).getEnvironment(ctx.caller, input.id)),
      create: admin.input(T.CreateEnvironmentInput).mutation(({ ctx, input }) => api(ctx).createEnvironment(ctx.caller, input)),
      update: admin.input(T.UpdateEnvironmentInput).mutation(({ ctx, input }) => api(ctx).updateEnvironment(ctx.caller, input)),
      archive: admin.input(z.object({ id: Id })).mutation(({ ctx, input }) => api(ctx).archiveEnvironment(ctx.caller, input.id)),
    }),
    releases: t.router({
      list: authed.input(T.ListReleasesQuery).query(({ ctx, input }) => api(ctx).listReleases(ctx.caller, input)),
      get: authed.input(z.object({ id: Id })).query(({ ctx, input }) => api(ctx).getRelease(ctx.caller, input.id)),
      create: writer.input(T.CreateReleaseInput).mutation(({ ctx, input }) => api(ctx).createRelease(ctx.caller, input)),
      update: writer.input(T.UpdateReleaseInput).mutation(({ ctx, input }) => api(ctx).updateRelease(ctx.caller, input)),
      submit: writer.input(T.SubmitReleaseInput).mutation(({ ctx, input }) => api(ctx).submitRelease(ctx.caller, input)),
      cancel: writer.input(T.CancelReleaseInput).mutation(({ ctx, input }) => api(ctx).cancelRelease(ctx.caller, input)),
      decide: approver.input(T.DecideReleaseInput).mutation(({ ctx, input }) => api(ctx).decideRelease(ctx.caller, input)),
      rollback: approver.input(T.RollbackReleaseInput).mutation(({ ctx, input }) => api(ctx).rollbackRelease(ctx.caller, input)),
    }),
    deployments: t.router({
      list: authed.input(T.ListDeploymentsQuery).query(({ ctx, input }) => api(ctx).listDeployments(ctx.caller, input)),
      get: authed.input(z.object({ id: Id })).query(({ ctx, input }) => api(ctx).getDeployment(ctx.caller, input.id)),
      logs: authed.input(z.object({ id: Id, after: z.number().int().min(-1).optional(), limit: z.number().int().min(1).max(5000).optional() }))
        .query(({ ctx, input }) => api(ctx).logs(ctx.caller, input.id, { ...(input.after !== undefined ? { after: input.after } : {}), ...(input.limit ? { limit: input.limit } : {}) })),
    }),
  });
}
