/**
 * Caller-scoped API of traceability, shared by REST (/v1) and tRPC (`traceability.*`). Read-only (viewer+); tenancy
 * always comes from the authenticated caller.
 */
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { PlatformError } from '../common/errors.js';
import type { ImpactService } from '../impact/impact.service.js';
import type { TraceabilityProjector, TraceabilityService } from './traceability.service.js';

export const TraceId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
export const RequirementsQuery = z.object({ allVersions: z.union([z.boolean(), z.enum(['true', 'false'])]).optional().transform((v) => v === true || v === 'true') });

export class TraceabilityApi {
  constructor(readonly svc: TraceabilityService, readonly projector?: TraceabilityProjector, readonly impactSvc?: ImpactService) {}
  trace(c: Caller, id: string) { return this.svc.trace(c.tenantId, id); }
  async requirements(c: Caller, workItemId: string, allVersions = false) {
    return { workItemId, items: await this.svc.requirements(c.tenantId, workItemId, allVersions) };
  }
  /** Change impact of a work item: Knowledge Graph dependents (basis `graph`) or `heuristic` when the graph has no data. */
  async impact(c: Caller, workItemId: string) {
    if (!this.impactSvc) throw new PlatformError('PLATFORM_BLOCKED', 'impact analysis is not wired (ImpactModule missing)', 'IMPACT_UNAVAILABLE');
    const r = await this.impactSvc.analyzeWorkItem(c.tenantId, workItemId);
    if (!r) throw new PlatformError('NOT_FOUND', `work item ${workItemId} not found`, 'NOT_FOUND');
    return r;
  }
  /** Direct design → code_change links and code_change → module / component links of a work item. */
  designCode(c: Caller, workItemId: string) {
    if (!this.impactSvc) throw new PlatformError('PLATFORM_BLOCKED', 'impact analysis is not wired (ImpactModule missing)', 'IMPACT_UNAVAILABLE');
    return this.impactSvc.designCode(c.tenantId, workItemId);
  }
  /** Lead/admin: project the caller tenant's pending events now (instead of waiting for the loop). */
  async sync(c: Caller) {
    if (!this.projector) return { tenantId: c.tenantId, events: 0, projected: 0, skipped: 0, requirements: 0, lastSeq: 0, stopped: 'projector disabled' };
    return this.projector.projectTenant(c.tenantId);
  }
}

const registry = new WeakMap<object, TraceabilityApi>();
export function bindTraceabilityApi(facade: object, api: TraceabilityApi) { registry.set(facade, api); }
export function traceabilityApiOf(facade: object): TraceabilityApi {
  const api = registry.get(facade);
  if (!api) throw new Error('traceability module is not wired (TraceabilityModule missing)');
  return api;
}
