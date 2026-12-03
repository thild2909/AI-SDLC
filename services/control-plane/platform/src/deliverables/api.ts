/**
 * Caller-scoped API of SDLC deliverables (REST /v1 + tRPC `deliverables.*`): viewer+ reads, tenancy always from the
 * authenticated caller (a work item of another tenant is NOT_FOUND under RLS).
 */
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { PlatformError } from '../common/errors.js';
import { DELIVERABLE_KINDS } from './catalog.js';
import type { DeliverablesService } from './service.js';

export const DeliverableWorkItemId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
export const SummaryInput = z.object({ workItemIds: z.array(DeliverableWorkItemId).min(1).max(20) });
export const SaveDocumentInput = z.object({
  workItemId: DeliverableWorkItemId,
  step: z.number().int().min(1).max(7),
  /** The catalog deliverable this document is (e.g. technical_design_document); omit for an extra document of the step. */
  target: z.enum(DELIVERABLE_KINDS).nullish(),
  /** File-like name, unique within the work item (a new save with the same name is a new version). */
  name: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'name: letters, digits, . _ - (e.g. running-cost.md)'),
  title: z.string().trim().min(1).max(200),
  markdown: z.string().min(1).max(400_000),
});
/** Roles that may write deliverable documents (same as work item writers). */
const WRITERS = ['member', 'lead', 'approver', 'admin'];

export class DeliverablesApi {
  constructor(readonly svc: DeliverablesService) {}
  forWorkItem(c: Caller, workItemId: string) { return this.svc.forWorkItem(c.tenantId, workItemId); }
  summary(c: Caller, workItemIds: string[]) { return this.svc.summary(c.tenantId, workItemIds); }
  saveDocument(c: Caller, input: z.infer<typeof SaveDocumentInput>) {
    if (!c.roles.some((r) => WRITERS.includes(r))) throw new PlatformError('PERMISSION_DENIED', 'saving a deliverable document requires the member, lead, approver or admin role');
    return this.svc.saveDocument(c.tenantId, `${c.principal.kind === 'human' ? 'user' : c.principal.kind}:${c.principal.id}`, { ...input, step: input.step as 1 });
  }
}

const registry = new WeakMap<object, DeliverablesApi>();
export function bindDeliverablesApi(facade: object, api: DeliverablesApi) { registry.set(facade, api); }
export function deliverablesApiOf(facade: object): DeliverablesApi {
  const api = registry.get(facade);
  if (!api) throw new Error('deliverables module is not wired (DeliverablesModule missing)');
  return api;
}
