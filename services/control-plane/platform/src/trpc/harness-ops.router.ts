/**
 * tRPC sub-router `harness.*` (console /harness). Built from the root router's procedure kit (passed in: no runtime
 * import cycle with router.ts) and the per-app HarnessOpsService registered against the facade (harness-ops/registry).
 * Same RBAC as REST: every authenticated user reads; operator actions and budget changes need lead|admin.
 */
import { z } from 'zod';
import * as M from '../harness-ops/model.js';
import { harnessOpsOf } from '../harness-ops/registry.js';
import type { authed as Authed, t as T, withRoles as WithRoles } from './router.js';

export interface HarnessProcedureKit { t: typeof T; authed: typeof Authed; withRoles: typeof WithRoles }

export function harnessOpsRouter({ t, authed, withRoles }: HarnessProcedureKit) {
  const operator = withRoles('lead', 'admin');
  const svc = (ctx: { facade: object }) => harnessOpsOf(ctx.facade);
  const sid = z.object({ sessionId: M.SessionId });
  return t.router({
    sessions: t.router({
      list: authed.input(M.ListSessionsQuery).query(({ ctx, input }) => svc(ctx).listSessions(ctx.caller, input)),
      get: authed.input(sid).query(({ ctx, input }) => svc(ctx).session(ctx.caller, input.sessionId)),
      checkpoints: authed.input(sid).query(({ ctx, input }) => svc(ctx).checkpoints(ctx.caller, input.sessionId)),
      /** Live updates bridged from StreamEvents; poll with `after` = last cursor (like tasks.events). */
      events: authed.input(sid.extend({ after: z.number().int().nonnegative().default(0) })).query(({ ctx, input }) => svc(ctx).events(ctx.caller, input.sessionId, input.after)),
    }),
    actions: t.router({
      steer: operator.input(sid.merge(M.SteerInput)).mutation(({ ctx, input }) => svc(ctx).steer(ctx.caller, input.sessionId, input)),
      pause: operator.input(sid.merge(M.PauseInput)).mutation(({ ctx, input }) => svc(ctx).pause(ctx.caller, input.sessionId, input)),
      resume: operator.input(sid.merge(M.ResumeInput)).mutation(({ ctx, input }) => svc(ctx).resume(ctx.caller, input.sessionId, { reason: input.reason, reasonCode: input.reasonCode, ...(input.checkpointId ? { checkpointId: input.checkpointId } : {}) })),
      cancel: operator.input(sid.merge(M.CancelInput)).mutation(({ ctx, input }) => svc(ctx).cancel(ctx.caller, input.sessionId, input)),
      resumeFromCheckpoint: operator.input(sid.merge(M.ResumeFromCheckpointInput)).mutation(({ ctx, input }) => svc(ctx).resumeFromCheckpoint(ctx.caller, input.sessionId, input)),
    }),
    runner: authed.query(({ ctx }) => svc(ctx).runnerHealth(ctx.caller)),
    policyMatrix: authed.query(({ ctx }) => svc(ctx).policyMatrix(ctx.caller)),
    approvalPoints: authed.query(({ ctx }) => svc(ctx).approvalPoints(ctx.caller)),
    budgets: t.router({
      list: authed.query(({ ctx }) => svc(ctx).budgets(ctx.caller)),
      get: authed.input(M.BudgetScopeQuery).query(({ ctx, input }) => svc(ctx).budget(ctx.caller, input)),
      set: operator.input(M.SetBudgetInput).mutation(({ ctx, input }) => svc(ctx).setBudget(ctx.caller, input)),
    }),
  });
}
