import { describe, expect, it } from 'vitest';
import { isProjectScopedRoute } from '../lib/project-scope';

describe('isProjectScopedRoute', () => {
  it('covers the Engineering pages that follow the shared project', () => {
    for (const p of ['/engineering', '/engineering/planning', '/backlog', '/deployments', '/deployments/environments', '/monitoring']) expect(isProjectScopedRoute(p)).toBe(true);
  });
  it('leaves other pages alone (no prefix false positives)', () => {
    for (const p of ['/', '/work', '/engineeringx', '/backlogs', '/analytics', '/request']) expect(isProjectScopedRoute(p)).toBe(false);
  });
});
