/**
 * Caller-scoped API of the project-runs module, shared by REST (/v1) and tRPC (`projectRuns.*`). RBAC is enforced by the
 * transports; tenancy always comes from the authenticated caller.
 */
import type { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { principalRef } from '../inbox/inbox.service.js';
import { AUTONOMY_TABLE } from './autonomy.js';
import type { AutonomyService } from './autonomy.service.js';
import type { ProjectRunService } from './project-runs.service.js';
import type * as T from './types.js';

export class ProjectRunsApi {
  constructor(readonly runs: ProjectRunService, readonly autonomy: AutonomyService) {}
  start(c: Caller, projectId: string, input: z.infer<typeof T.StartRunInput>) { return this.runs.start(c, projectId, input); }
  get(c: Caller, projectId: string, runId?: string) { return this.runs.view(c, projectId, runId); }
  list(c: Caller, projectId: string) { return this.runs.listRuns(c, projectId); }
  cancel(c: Caller, projectId: string, reason: string) { return this.runs.cancel(c, projectId, reason); }
  getAutonomy(c: Caller, projectId: string) { return this.autonomy.getMode(c.tenantId, projectId); }
  setAutonomy(c: Caller, projectId: string, mode: z.infer<typeof T.AutonomyModeInput>) { return this.autonomy.setMode(c.tenantId, projectId, mode, principalRef(c.principal)); }
  async decisions(c: Caller, projectId: string, q: z.infer<typeof T.DecisionsQuery>) {
    await this.autonomy.getMode(c.tenantId, projectId); // NOT_FOUND for an unknown project
    return { items: await this.autonomy.list(c.tenantId, { projectId, ...(q.runId ? { runId: q.runId } : {}), ...(q.limit ? { limit: q.limit } : {}) }), nextCursor: null as string | null };
  }
  policy() { return { modes: ['supervised', 'requester'], table: AUTONOMY_TABLE }; }
}

/** tRPC procedures reach the API through the request's ApiFacade (bound once at bootstrap). */
const registry = new WeakMap<object, ProjectRunsApi>();
export function bindProjectRunsApi(facade: object, api: ProjectRunsApi) { registry.set(facade, api); }
export function projectRunsApiOf(facade: object): ProjectRunsApi {
  const api = registry.get(facade);
  if (!api) throw new Error('project-runs module is not wired (ProjectRunsModule missing)');
  return api;
}
