/**
 * Caller-scoped API of SDLC deliverables (REST /v1 + tRPC `deliverables.*`): viewer+ reads, tenancy always from the
 * authenticated caller (a work item of another tenant is NOT_FOUND under RLS).
 */
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import type { DeliverablesService } from './service.js';

export const DeliverableWorkItemId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
export const SummaryInput = z.object({ workItemIds: z.array(DeliverableWorkItemId).min(1).max(20) });

export class DeliverablesApi {
  constructor(readonly svc: DeliverablesService) {}
  forWorkItem(c: Caller, workItemId: string) { return this.svc.forWorkItem(c.tenantId, workItemId); }
  summary(c: Caller, workItemIds: string[]) { return this.svc.summary(c.tenantId, workItemIds); }
}

const registry = new WeakMap<object, DeliverablesApi>();
export function bindDeliverablesApi(facade: object, api: DeliverablesApi) { registry.set(facade, api); }
export function deliverablesApiOf(facade: object): DeliverablesApi {
  const api = registry.get(facade);
  if (!api) throw new Error('deliverables module is not wired (DeliverablesModule missing)');
  return api;
}
