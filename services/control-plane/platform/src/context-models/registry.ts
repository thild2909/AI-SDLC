/**
 * Per-application lookup of the ContextModelsService for the tRPC sub-router (same pattern as architecture/registry.ts):
 * the module registers its service against the app's ApiFacade instance on init, so the shared tRPC context is unchanged
 * and several apps in one process (tests) never share state.
 */
import { PlatformError } from '../common/errors.js';
import type { ContextModelsService } from './context-models.service.js';

const registry = new WeakMap<object, ContextModelsService>();

export function registerContextModels(facade: object, service: ContextModelsService): void { registry.set(facade, service); }

export function contextModelsOf(facade: object): ContextModelsService {
  const s = registry.get(facade);
  if (!s) throw new PlatformError('UPSTREAM_BROKEN', 'context-models module is not initialised in this application', 'MODULE_MISSING');
  return s;
}
