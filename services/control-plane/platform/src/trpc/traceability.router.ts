/**
 * tRPC sub-router `traceability.*` (console /traceability/[id]). RBAC mirrors REST: viewer reads; lead/admin trigger a
 * projection sync. Mount with `traceability: traceabilityRouter({ t, authed, withRoles })` in router.ts.
 */
import { z } from 'zod';
import { TraceId, traceabilityApiOf } from '../traceability/api.js';
import type { authed as Authed, t as Tt, withRoles as WithRoles } from './router.js';

export interface TraceabilityProcedureKit { t: typeof Tt; authed: typeof Authed; withRoles: typeof WithRoles }

export function traceabilityRouter({ t, authed, withRoles }: TraceabilityProcedureKit) {
  const api = (ctx: { facade: object }) => traceabilityApiOf(ctx.facade);
  return t.router({
    /** End-to-end chain of a project / epic / feature / story with gaps. */
    get: authed.input(z.object({ id: TraceId })).query(({ ctx, input }) => api(ctx).trace(ctx.caller, input.id)),
    /** Typed BR / FR / NFR requirements persisted from the spec approval package. */
    requirements: authed.input(z.object({ workItemId: TraceId, allVersions: z.boolean().default(false) })).query(({ ctx, input }) => api(ctx).requirements(ctx.caller, input.workItemId, input.allVersions)),
    /** Change impact of a work item (Knowledge Graph; `basis` says graph or heuristic). */
    impact: authed.input(z.object({ workItemId: TraceId })).query(({ ctx, input }) => api(ctx).impact(ctx.caller, input.workItemId)),
    /** Design → code_change → module / component links of a work item. */
    designCode: authed.input(z.object({ workItemId: TraceId })).query(({ ctx, input }) => api(ctx).designCode(ctx.caller, input.workItemId)),
    sync: withRoles('lead', 'admin').mutation(({ ctx }) => api(ctx).sync(ctx.caller)),
  });
}
