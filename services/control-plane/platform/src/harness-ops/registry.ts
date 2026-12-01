/**
 * Per-application lookup of the HarnessOpsService for the tRPC sub-router (same pattern as architecture/registry.ts):
 * the module registers its service against the app's ApiFacade instance, so no shared context type changes and several
 * apps in one process (tests) never share state.
 */
import { PlatformError } from '../common/errors.js';
import type { HarnessOpsService } from './harness-ops.service.js';

const registry = new WeakMap<object, HarnessOpsService>();

export function registerHarnessOps(facade: object, service: HarnessOpsService): void { registry.set(facade, service); }

export function harnessOpsOf(facade: object): HarnessOpsService {
  const s = registry.get(facade);
  if (!s) throw new PlatformError('UPSTREAM_BROKEN', 'harness operations module is not initialised in this application', 'MODULE_MISSING');
  return s;
}
