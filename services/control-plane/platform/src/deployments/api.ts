/**
 * Caller-scoped API of the deployments module, shared by REST (/v1) and tRPC (`deployments.*`). RBAC is enforced by the
 * transports (REST @Roles, tRPC withRoles); tenancy always comes from the authenticated caller, never from the input.
 */
import type { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { principalRef } from '../inbox/inbox.service.js';
import type { DeploymentService } from './deployments.service.js';
import type * as T from './types.js';

export class DeploymentsApi {
  constructor(readonly svc: DeploymentService) {}
  targetSchemas(c: Caller) { return this.svc.targetSchemas(c.tenantId); }
  board(c: Caller, q: z.infer<typeof T.ProjectQuery>) { return this.svc.board(c.tenantId, q.projectId); }
  candidates(c: Caller, projectId: string) { return this.svc.candidates(c.tenantId, projectId); }
  getCostPolicy(c: Caller, projectId: string) { return this.svc.getCostPolicy(c.tenantId, projectId); }
  setCostPolicy(c: Caller, input: z.infer<typeof T.SetCostPolicyInput>) { return this.svc.setCostPolicy(c.tenantId, principalRef(c.principal), input); }

  async listEnvironments(c: Caller, q: z.infer<typeof T.ProjectQuery>) { return { items: await this.svc.listEnvironments(c.tenantId, q.projectId), nextCursor: null as string | null }; }
  getEnvironment(c: Caller, id: string) { return this.svc.getEnvironment(c.tenantId, id); }
  createEnvironment(c: Caller, input: z.infer<typeof T.CreateEnvironmentInput>) { return this.svc.createEnvironment(c.tenantId, principalRef(c.principal), input); }
  updateEnvironment(c: Caller, input: z.infer<typeof T.UpdateEnvironmentInput>) { return this.svc.updateEnvironment(c.tenantId, principalRef(c.principal), input); }
  archiveEnvironment(c: Caller, id: string) { return this.svc.archiveEnvironment(c.tenantId, principalRef(c.principal), id); }

  listReleases(c: Caller, q: z.infer<typeof T.ListReleasesQuery>) { return this.svc.listReleases(c.tenantId, q); }
  getRelease(c: Caller, id: string) { return this.svc.getRelease(c.tenantId, id); }
  createRelease(c: Caller, input: z.infer<typeof T.CreateReleaseInput>) { return this.svc.createRelease(c.tenantId, principalRef(c.principal), input); }
  updateRelease(c: Caller, input: z.infer<typeof T.UpdateReleaseInput>) { return this.svc.updateRelease(c.tenantId, principalRef(c.principal), input); }
  submitRelease(c: Caller, input: z.infer<typeof T.SubmitReleaseInput>) { return this.svc.submitRelease(c.tenantId, c.principal, input); }
  cancelRelease(c: Caller, input: z.infer<typeof T.CancelReleaseInput>) { return this.svc.cancelRelease(c.tenantId, c.principal, input.id, input.reason || undefined); }
  decideRelease(c: Caller, input: z.infer<typeof T.DecideReleaseInput>) { return this.svc.decideRelease(c.tenantId, c.principal, input); }
  rollbackRelease(c: Caller, input: z.infer<typeof T.RollbackReleaseInput>) { return this.svc.requestRollback(c.tenantId, c.principal, input); }

  listDeployments(c: Caller, q: z.infer<typeof T.ListDeploymentsQuery>) { return this.svc.listDeployments(c.tenantId, q); }
  getDeployment(c: Caller, id: string) { return this.svc.getDeployment(c.tenantId, id); }
  logs(c: Caller, id: string, q: z.infer<typeof T.LogsQuery>) { return this.svc.logs(c.tenantId, id, q.after ?? -1, q.limit ?? 1000); }
}

/** tRPC procedures reach the API through the request's ApiFacade (bound once at bootstrap; no shared context change). */
const registry = new WeakMap<object, DeploymentsApi>();
export function bindDeploymentsApi(facade: object, api: DeploymentsApi) { registry.set(facade, api); }
export function deploymentsApiOf(facade: object): DeploymentsApi {
  const api = registry.get(facade);
  if (!api) throw new Error('deployments module is not wired (DeploymentsModule missing)');
  return api;
}
