/**
 * Per-application lookup of the ArchitectureService for the tRPC sub-router. The tRPC context carries the ApiFacade
 * (one per Nest app); the architecture module registers its service against that facade instance on init, so several
 * apps in one process (tests) never share state and no shared context type has to change.
 */
import { PlatformError } from '../common/errors.js';
import type { ArchitectureService } from './architecture.service.js';

const registry = new WeakMap<object, ArchitectureService>();

export function registerArchitecture(facade: object, service: ArchitectureService): void { registry.set(facade, service); }

export function architectureOf(facade: object): ArchitectureService {
  const s = registry.get(facade);
  if (!s) throw new PlatformError('UPSTREAM_BROKEN', 'architecture module is not initialised in this application', 'MODULE_MISSING');
  return s;
}
