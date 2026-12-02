/**
 * Caller-scoped API of artifact versions (REST /v1 + tRPC `versions.*`): design version chains of a work item and
 * release baselines. Reads are viewer+; capturing a baseline on demand is approver/lead/admin (it is otherwise taken
 * automatically when a release is released). Tenancy always comes from the authenticated caller.
 */
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { principalRef } from '../inbox/inbox.service.js';
import type { ArtifactVersionService } from './versions.service.js';

export const VersionId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

export class VersionsApi {
  constructor(readonly svc: ArtifactVersionService) {}
  designVersions(c: Caller, workItemId: string) { return this.svc.designVersions(c.tenantId, workItemId); }
  baselines(c: Caller, releaseId: string) { return this.svc.baselines(c.tenantId, releaseId); }
  captureBaseline(c: Caller, releaseId: string) { return this.svc.captureBaseline(c.tenantId, releaseId, { actor: principalRef(c.principal) }); }
  syncDesigns(c: Caller) { return this.svc.syncDesigns(c.tenantId); }
}

const registry = new WeakMap<object, VersionsApi>();
export function bindVersionsApi(facade: object, api: VersionsApi) { registry.set(facade, api); }
export function versionsApiOf(facade: object): VersionsApi {
  const api = registry.get(facade);
  if (!api) throw new Error('versions module is not wired (VersionsModule missing)');
  return api;
}
