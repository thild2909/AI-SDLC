/**
 * tRPC sub-router `projectRuns.*` (console /projects/{id}/run, requester entry page). Built from the root router's
 * procedure kit and the ProjectRunsApi bound to the facade at bootstrap. RBAC mirrors REST: viewers read; member+
 * starts / cancels runs; lead / admin change the project autonomy mode.
 */
import { z } from 'zod';
import { projectRunsApiOf } from '../project-runs/api.js';
import * as T from '../project-runs/types.js';
import type { authed as Authed, t as Tt, withRoles as WithRoles } from './router.js';

export interface ProjectRunsProcedureKit { t: typeof Tt; authed: typeof Authed; withRoles: typeof WithRoles }

export function projectRunsRouter({ t, authed, withRoles }: ProjectRunsProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const admin = withRoles('lead', 'admin');
  const api = (ctx: { facade: object }) => projectRunsApiOf(ctx.facade);
  const P = z.object({ projectId: T.IdParam });
  return t.router({
    start: writer.input(P.extend({ input: T.StartRunInput })).mutation(({ ctx, input }) => api(ctx).start(ctx.caller, input.projectId, input.input)),
    get: authed.input(P.extend({ runId: T.IdParam.optional() })).query(({ ctx, input }) => api(ctx).get(ctx.caller, input.projectId, input.runId)),
    list: authed.input(P).query(({ ctx, input }) => api(ctx).list(ctx.caller, input.projectId)),
    cancel: writer.input(P.extend({ reason: z.string().trim().min(1).max(1000).default('cancelled by the requester') })).mutation(({ ctx, input }) => api(ctx).cancel(ctx.caller, input.projectId, input.reason)),
    autonomy: authed.input(P).query(({ ctx, input }) => api(ctx).getAutonomy(ctx.caller, input.projectId)),
    setAutonomy: admin.input(P.extend({ mode: T.AutonomyModeInput })).mutation(({ ctx, input }) => api(ctx).setAutonomy(ctx.caller, input.projectId, input.mode)),
    decisions: authed.input(P.extend({ runId: T.IdParam.optional(), limit: z.number().int().positive().max(1000).optional() })).query(({ ctx, input }) =>
      api(ctx).decisions(ctx.caller, input.projectId, { ...(input.runId ? { runId: input.runId } : {}), ...(input.limit ? { limit: input.limit } : {}) })),
    policy: authed.query(({ ctx }) => api(ctx).policy()),
  });
}
