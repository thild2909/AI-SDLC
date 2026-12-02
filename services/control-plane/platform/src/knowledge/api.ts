/**
 * Per-application binding of the knowledge service + stage-gate projector for the tRPC sub-router (`knowledge.*`).
 * The tRPC context carries the ApiFacade (one per Nest app); the knowledge module registers against it on init.
 */
import type { Caller } from '../api/facade.js';
import { PlatformError } from '../common/errors.js';
import type { KnowledgeService } from './knowledge.service.js';
import type { StageGateProjector } from './stage-gate.js';

export class KnowledgeApi {
  constructor(readonly svc: KnowledgeService, readonly stageGate: StageGateProjector | null) {}
  /** Lead/admin: run the stage-gate projector for the caller tenant now (instead of waiting for the loop). */
  async syncStageGate(c: Caller) {
    if (!this.stageGate) return { tenantId: c.tenantId, events: 0, projected: 0, versions: 0, created: 0, lastSeq: 0, stopped: 'stage-gate projector disabled (MSN_KNOWLEDGE_STAGE_GATE)' };
    return this.stageGate.projectTenant(c.tenantId);
  }
}

const registry = new WeakMap<object, KnowledgeApi>();
export function bindKnowledgeApi(facade: object, api: KnowledgeApi) { registry.set(facade, api); }
export function knowledgeApiOf(facade: object): KnowledgeApi {
  const api = registry.get(facade);
  if (!api) throw new PlatformError('UPSTREAM_BROKEN', 'knowledge module is not initialised in this application', 'MODULE_MISSING');
  return api;
}
