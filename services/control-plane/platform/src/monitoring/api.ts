/**
 * Caller-scoped API of the monitoring module, shared by REST (/v1) and tRPC (`monitoring.*`). RBAC is enforced by the
 * transports; tenancy always comes from the authenticated caller, never from the input.
 */
import type { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { principalRef } from '../inbox/inbox.service.js';
import type { MonitoringService } from './monitoring.service.js';
import type * as R from './remediation.js';
import type { AutoRemediationService } from './remediation.js';
import type * as T from './types.js';

export class MonitoringApi {
  constructor(readonly svc: MonitoringService, readonly remediation?: AutoRemediationService) {}
  private rem() { if (!this.remediation) throw new Error('auto-remediation is not wired'); return this.remediation; }
  summary(c: Caller, q: z.infer<typeof T.SummaryQuery>) { return this.svc.summary(c.tenantId, q.projectId); }
  listIncidents(c: Caller, q: z.infer<typeof T.ListIncidentsQuery>) { return this.svc.listIncidents(c.tenantId, q); }
  getIncident(c: Caller, id: string) { return this.svc.getIncident(c.tenantId, id); }
  listSignals(c: Caller, q: z.infer<typeof T.ListSignalsQuery>) { return this.svc.listSignals(c.tenantId, q); }
  acknowledge(c: Caller, input: z.infer<typeof T.IncidentActionInput>) { return this.svc.transition(c.tenantId, c.principal, input.id, 'acknowledged', input.note || undefined); }
  mitigate(c: Caller, input: z.infer<typeof T.IncidentActionInput>) { return this.svc.transition(c.tenantId, c.principal, input.id, 'mitigated', input.note || undefined); }
  resolve(c: Caller, input: z.infer<typeof T.ResolveIncidentInput>) { return this.svc.transition(c.tenantId, c.principal, input.id, 'resolved', input.resolution); }
  createBug(c: Caller, id: string) { return this.svc.createBug(c.tenantId, c.principal, id); }
  analyze(c: Caller, id: string) { return this.svc.analyze(c.tenantId, id, principalRef(c.principal)); }
  rollback(c: Caller, input: z.infer<typeof T.RollbackIncidentInput>) { return this.svc.rollback(c.tenantId, c.principal, input.id, input.reason); }
  probe(c: Caller, environmentId: string) { return this.svc.pollHealth(c.tenantId, environmentId); }
  listIngestTokens(c: Caller, projectId?: string) { return this.svc.listIngestTokens(c.tenantId, projectId); }
  createIngestToken(c: Caller, input: z.infer<typeof T.CreateIngestTokenInput>) { return this.svc.createIngestToken(c.tenantId, c.principal, input); }
  revokeIngestToken(c: Caller, id: string) { return this.svc.revokeIngestToken(c.tenantId, id); }
  // autonomous incident recovery (remediation.ts): per-environment opt-in settings + attempt history
  async remediationSettings(c: Caller, q: z.infer<typeof R.RemediationSettingsQuery>) { return { items: await this.rem().listSettings(c.tenantId, q.projectId), nextCursor: null as string | null }; }
  updateRemediationSettings(c: Caller, input: z.infer<typeof R.UpdateRemediationSettingsInput>) { return this.rem().updateSettings(c.tenantId, c.principal, input); }
  async listRemediations(c: Caller, q: z.infer<typeof R.ListRemediationsQuery>) { return { items: await this.rem().list(c.tenantId, q), nextCursor: null as string | null }; }
}

/** tRPC procedures reach the API through the request's ApiFacade (bound once at bootstrap; no shared context change). */
const registry = new WeakMap<object, MonitoringApi>();
export function bindMonitoringApi(facade: object, api: MonitoringApi) { registry.set(facade, api); }
export function monitoringApiOf(facade: object): MonitoringApi {
  const api = registry.get(facade);
  if (!api) throw new Error('monitoring module is not wired (MonitoringModule missing)');
  return api;
}
