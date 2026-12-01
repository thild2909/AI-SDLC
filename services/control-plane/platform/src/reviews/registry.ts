/**
 * Per-application lookup of the ReviewService for the tRPC sub-router (same pattern as architecture/registry.ts): the
 * reviews module registers its service against the app's ApiFacade instance on init, so no shared context type changes.
 */
import { PlatformError } from '../common/errors.js';
import type { ReviewService } from './reviews.service.js';

const registry = new WeakMap<object, ReviewService>();

export function registerReviews(facade: object, service: ReviewService): void { registry.set(facade, service); }

export function reviewsOf(facade: object): ReviewService {
  const s = registry.get(facade);
  if (!s) throw new PlatformError('UPSTREAM_BROKEN', 'reviews module is not initialised in this application', 'MODULE_MISSING');
  return s;
}
