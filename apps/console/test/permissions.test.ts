import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canApprove, canAudit, canManageProjects, canWrite, hasRole, isAdmin } from '../lib/auth';
import { canApproveRelease, canManageEnvironments, canWriteRelease } from '../lib/deployments';
import { canOperate } from '../lib/harness';
import { NAV } from '../lib/nav';
import {
  PERMISSIONS, ROLES, allowedAdminTabs, can, canAccessRoute, canOnAnyProject, expandRoles, grantedPermissions, routeRequirement,
  visibleNav,
} from '../lib/permissions';

const who = (...roles: string[]) => ({ roles });

describe('role implication (mirrors platform hasRole)', () => {
  it('admin ⊃ lead, approver, member; lead ⊃ member; platform-admin ⊃ all', () => {
    expect([...expandRoles(['admin'])].sort()).toEqual(['admin', 'approver', 'lead', 'member']);
    expect([...expandRoles(['lead'])].sort()).toEqual(['lead', 'member']);
    expect(expandRoles(['platform-admin'])).toEqual(new Set([...ROLES, 'platform-admin']));
    expect([...expandRoles(['approver'])]).toEqual(['approver']); // approver does NOT imply member
    expect([...expandRoles(['auditor'])]).toEqual(['auditor']);
  });
  it('hasRole applies implication (platform-admin used to be read-only in the UI)', () => {
    expect(hasRole(who('platform-admin'), 'member')).toBe(true);
    expect(hasRole(who('lead'), 'member')).toBe(true);
    expect(hasRole(who('viewer'), 'member')).toBe(false);
    expect(hasRole(null, 'viewer')).toBe(false);
    expect(isAdmin(who('platform-admin'))).toBe(true);
    expect(isAdmin(who('lead'))).toBe(false);
  });
});

describe('permission helpers', () => {
  it.each([
    ['viewer', { write: false, approve: false, projects: false, audit: false, admin: false }],
    ['member', { write: true, approve: false, projects: false, audit: false, admin: false }],
    ['approver', { write: true, approve: true, projects: false, audit: false, admin: false }],
    ['lead', { write: true, approve: true, projects: true, audit: true, admin: false }],
    ['auditor', { write: false, approve: false, projects: false, audit: true, admin: false }],
    ['admin', { write: true, approve: true, projects: true, audit: true, admin: true }],
    ['platform-admin', { write: true, approve: true, projects: true, audit: true, admin: true }],
  ])('%s', (role, exp) => {
    const s = who(role);
    expect({ write: canWrite(s), approve: canApprove(s), projects: canManageProjects(s), audit: canAudit(s), admin: isAdmin(s) }).toEqual(exp);
  });
  it('project-scoped roles count only on their project', () => {
    const s = { roles: ['viewer'], projectRoles: { p1: ['member'], p2: ['lead'] } };
    expect(canWrite(s)).toBe(false);
    expect(canWrite(s, 'p1')).toBe(true);
    expect(canWrite(s, 'p3')).toBe(false);
    expect(canManageProjects(s, 'p1')).toBe(false);
    expect(canManageProjects(s, 'p2')).toBe(true);
    expect(canOnAnyProject(s, 'work.write')).toBe(true);
    expect(canOnAnyProject(s, 'policies.manage')).toBe(false);
  });
  it('signed out = nothing, not even reads', () => {
    expect(can(null, 'platform.read')).toBe(false);
    expect(grantedPermissions(undefined)).toEqual([]);
  });
  it('deployments and harness helpers use the same rules', () => {
    expect(canWriteRelease(['lead'])).toBe(true);
    expect(canWriteRelease(['viewer'])).toBe(false);
    expect(canApproveRelease(['admin'])).toBe(true);
    expect(canApproveRelease(['member'])).toBe(false);
    expect(canManageEnvironments(['platform-admin'])).toBe(true);
    expect(canOperate(who('lead'))).toBe(true);
    expect(canOperate(who('approver'))).toBe(false);
  });
});

describe('administration + navigation gates', () => {
  it('admins get every admin tab, auditors only the audit log, others none', () => {
    expect(allowedAdminTabs(who('admin'))).toEqual(['users', 'teams', 'roles', 'sso', 'tokens', 'integrations', 'audit']);
    expect(allowedAdminTabs(who('auditor'))).toEqual(['audit']);
    expect(allowedAdminTabs(who('lead'))).toEqual([]);
  });
  it('route access and the 403 requirement text', () => {
    expect(canAccessRoute(who('viewer'), '/projects')).toBe(true);
    expect(canAccessRoute(who('viewer'), '/admin')).toBe(false);
    expect(canAccessRoute(who('viewer'), '/audit')).toBe(false);
    expect(canAccessRoute(who('auditor'), '/admin')).toBe(true);
    expect(canAccessRoute(who('lead'), '/audit')).toBe(true);
    expect(canAccessRoute(who('admin'), '/administrator-lookalike')).toBe(true); // prefix match is per path segment
    expect(canAccessRoute(null, '/projects')).toBe(false);
    expect(routeRequirement('/audit')).toBe('lead, admin or auditor');
    expect(routeRequirement('/projects')).toBeNull();
  });
  it('nav hides Administration and Audit from a viewer, keeps them for an admin', () => {
    const hrefs = (roles: string[]) => visibleNav(NAV, { roles }).flatMap((g) => g.links.map((l) => l.href));
    expect(hrefs(['viewer'])).not.toContain('/admin');
    expect(hrefs(['viewer'])).not.toContain('/audit');
    expect(hrefs(['viewer'])).toContain('/projects');
    expect(hrefs(['admin'])).toEqual(expect.arrayContaining(['/admin', '/audit']));
    expect(hrefs(['auditor'])).toEqual(expect.arrayContaining(['/admin', '/audit']));
  });
});

describe('parity with the platform permission table', () => {
  // services/control-plane/platform/src/admin/permissions.ts is the server's source of truth.
  const src = readFileSync(resolve(__dirname, '../../../services/control-plane/platform/src/admin/permissions.ts'), 'utf8');
  const consts: Record<string, string[]> = {};
  for (const m of src.matchAll(/const (\w+) = \[([^\]]*)\] as const;/g)) consts[m[1]!] = [...m[2]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
  const platform = new Map<string, string[] | 'any'>();
  for (const m of src.matchAll(/\{ id: '([^']+)', area: '[^']*', label: '[^']*', roles: ('any'|\w+|\[[^\]]*\]) \}/g)) {
    const raw = m[2]!;
    platform.set(m[1]!, raw === "'any'" ? 'any' : raw.startsWith('[') ? [...raw.matchAll(/'([^']+)'/g)].map((x) => x[1]!) : consts[raw]!);
  }

  it('parses the platform table', () => { expect(platform.size).toBeGreaterThanOrEqual(15); });
  it('every platform permission exists in the console with the same guard roles', () => {
    for (const [id, roles] of platform) {
      const mine = PERMISSIONS.find((p) => p.id === id);
      expect(mine, `console lacks ${id}`).toBeDefined();
      expect(mine!.roles === 'any' ? 'any' : [...mine!.roles].sort(), id).toEqual(roles === 'any' ? 'any' : [...roles].sort());
    }
  });
  it('console-only rows are not claimed to come from the platform', () => {
    for (const p of PERMISSIONS.filter((x) => x.source === 'platform')) expect(platform.has(p.id), p.id).toBe(true);
  });
  it('same role catalogue', () => {
    expect(src).toContain(`export const ROLES = [${ROLES.map((r) => `'${r}'`).join(', ')}] as const;`);
  });
});
