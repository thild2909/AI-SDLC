/**
 * tRPC sub-router `monitoring.*` (console /monitoring). Built from the root router's procedure kit (no runtime import
 * cycle with router.ts) and the MonitoringApi bound to the facade at bootstrap. RBAC mirrors REST: viewer reads;
 * member+ acknowledges / mitigates / resolves / files bugs / re-analyzes; approver/lead/admin request rollbacks;
 * lead/admin manage ingest tokens and the per-environment auto-remediation opt-in. Mount with `monitoring: monitoringRouter({ t, authed, withRoles })` in router.ts.
 */
import { z } from 'zod';
import { monitoringApiOf } from '../monitoring/api.js';
import * as R from '../monitoring/remediation.js';
import * as T from '../monitoring/types.js';
import type { authed as Authed, t as Tt, withRoles as WithRoles } from './router.js';

export interface MonitoringProcedureKit { t: typeof Tt; authed: typeof Authed; withRoles: typeof WithRoles }

const Id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

export function monitoringRouter({ t, authed, withRoles }: MonitoringProcedureKit) {
  const writer = withRoles('member', 'lead', 'approver', 'admin');
  const approver = withRoles('approver', 'lead', 'admin');
  const admin = withRoles('lead', 'admin');
  const api = (ctx: { facade: object }) => monitoringApiOf(ctx.facade);
  return t.router({
    summary: authed.input(T.SummaryQuery).query(({ ctx, input }) => api(ctx).summary(ctx.caller, input)),
    signals: authed.input(T.ListSignalsQuery).query(({ ctx, input }) => api(ctx).listSignals(ctx.caller, input)),
    incidents: t.router({
      list: authed.input(T.ListIncidentsQuery).query(({ ctx, input }) => api(ctx).listIncidents(ctx.caller, input)),
      get: authed.input(z.object({ id: Id })).query(({ ctx, input }) => api(ctx).getIncident(ctx.caller, input.id)),
      acknowledge: writer.input(T.IncidentActionInput).mutation(({ ctx, input }) => api(ctx).acknowledge(ctx.caller, input)),
      mitigate: writer.input(T.IncidentActionInput).mutation(({ ctx, input }) => api(ctx).mitigate(ctx.caller, input)),
      resolve: writer.input(T.ResolveIncidentInput).mutation(({ ctx, input }) => api(ctx).resolve(ctx.caller, input)),
      createBug: writer.input(z.object({ id: Id })).mutation(({ ctx, input }) => api(ctx).createBug(ctx.caller, input.id)),
      analyze: writer.input(z.object({ id: Id })).mutation(({ ctx, input }) => api(ctx).analyze(ctx.caller, input.id)),
      rollback: approver.input(T.RollbackIncidentInput).mutation(({ ctx, input }) => api(ctx).rollback(ctx.caller, input)),
    }),
    probe: writer.input(z.object({ environmentId: Id })).mutation(({ ctx, input }) => api(ctx).probe(ctx.caller, input.environmentId)),
    ingestTokens: t.router({
      list: admin.input(T.SummaryQuery).query(({ ctx, input }) => api(ctx).listIngestTokens(ctx.caller, input.projectId)),
      create: admin.input(T.CreateIngestTokenInput).mutation(({ ctx, input }) => api(ctx).createIngestToken(ctx.caller, input)),
      revoke: admin.input(z.object({ id: Id })).mutation(({ ctx, input }) => api(ctx).revokeIngestToken(ctx.caller, input.id)),
    }),
    // autonomous incident recovery: viewers read; lead/admin opt an environment in (default off) and tune its gates
    remediation: t.router({
      settings: authed.input(R.RemediationSettingsQuery).query(({ ctx, input }) => api(ctx).remediationSettings(ctx.caller, input)),
      updateSettings: admin.input(R.UpdateRemediationSettingsInput).mutation(({ ctx, input }) => api(ctx).updateRemediationSettings(ctx.caller, input)),
      list: authed.input(R.ListRemediationsQuery).query(({ ctx, input }) => api(ctx).listRemediations(ctx.caller, input)),
    }),
  });
}
