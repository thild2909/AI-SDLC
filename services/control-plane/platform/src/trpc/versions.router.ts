/**
 * tRPC sub-router `versions.*` (console release detail / work item). RBAC mirrors REST: viewer reads; approver/lead/admin
 * capture a release baseline on demand. Mount with `versions: versionsRouter({ t, authed, withRoles })` in router.ts.
 */
import { z } from 'zod';
import { VersionId, versionsApiOf } from '../versions/api.js';
import type { authed as Authed, t as Tt, withRoles as WithRoles } from './router.js';

export interface VersionsProcedureKit { t: typeof Tt; authed: typeof Authed; withRoles: typeof WithRoles }

export function versionsRouter({ t, authed, withRoles }: VersionsProcedureKit) {
  const api = (ctx: { facade: object }) => versionsApiOf(ctx.facade);
  return t.router({
    designs: authed.input(z.object({ workItemId: VersionId })).query(({ ctx, input }) => api(ctx).designVersions(ctx.caller, input.workItemId)),
    baselines: authed.input(z.object({ releaseId: VersionId })).query(({ ctx, input }) => api(ctx).baselines(ctx.caller, input.releaseId)),
    captureBaseline: withRoles('approver', 'lead', 'admin').input(z.object({ releaseId: VersionId })).mutation(({ ctx, input }) => api(ctx).captureBaseline(ctx.caller, input.releaseId)),
    syncDesigns: withRoles('lead', 'admin').mutation(({ ctx }) => api(ctx).syncDesigns(ctx.caller)),
  });
}
