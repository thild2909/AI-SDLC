/**
 * Server permission table (docs/modules/admin.md §RBAC). Single source for the console's "Roles & permissions" matrix:
 * each permission lists the roles the platform's guards accept (`@Roles(...)` on REST, `withRoles(...)` on tRPC), and the
 * matrix applies the same implication rules as `hasRole` (admin ⊃ lead ⊃ member, admin ⊃ approver; platform-admin ⊃ all).
 * test/admin.unit.test.ts checks this table against the REST controllers' metadata so it cannot drift silently.
 */
import { hasRole } from '../auth/authenticator.js';

export const ROLES = ['viewer', 'member', 'lead', 'approver', 'admin', 'auditor'] as const;
export type Role = (typeof ROLES)[number];
export const isRole = (r: string): r is Role => (ROLES as readonly string[]).includes(r);

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  viewer: 'Read-only access to projects, work, evidence, inbox and policies.',
  member: 'Creates and drives work items, drafts specs, answers questions, decides inbox items.',
  lead: 'Member + manages projects and repositories, approves specs and plans, reconstructs executions.',
  approver: 'Approves specs and plans; decides approval requests in the inbox.',
  admin: 'Tenant administrator: users, teams, roles, SSO, integrations, API tokens and policy settings (implies lead + approver).',
  auditor: 'Read-only + audit reconstruction and the admin audit trail.',
};

export interface Permission { id: string; area: string; label: string; roles: readonly string[] | 'any' }

const WRITE = ['member', 'lead', 'approver', 'admin'] as const;
const APPROVE = ['approver', 'lead', 'admin'] as const;
const ADMIN = ['admin'] as const;

export const PERMISSIONS: readonly Permission[] = [
  { id: 'platform.read', area: 'General', label: 'Read projects, work items, evidence, inbox, policies, KPIs', roles: 'any' },
  { id: 'projects.manage', area: 'Projects', label: 'Create projects and connect repositories', roles: ['lead', 'admin'] },
  { id: 'projects.delete', area: 'Projects', label: 'Delete a project and everything it created', roles: ['admin'] },
  { id: 'work.write', area: 'Work', label: 'Create, start and cancel work items; draft and edit specs; steer tasks; evaluate gates', roles: WRITE },
  { id: 'questions.answer', area: 'Work', label: 'Answer clarification questions', roles: WRITE },
  { id: 'inbox.decide', area: 'Inbox', label: 'Decide inbox items (approvals, escalations)', roles: WRITE },
  { id: 'specs.approve', area: 'Approvals', label: 'Approve and amend specs', roles: APPROVE },
  { id: 'plans.approve', area: 'Approvals', label: 'Approve sealed plans', roles: APPROVE },
  { id: 'policies.manage', area: 'Policies', label: 'Edit tenant policy settings', roles: ADMIN },
  { id: 'audit.reconstruct', area: 'Audit', label: 'Reconstruct executions (events, decisions, tool calls)', roles: ['lead', 'admin', 'auditor'] },
  { id: 'admin.audit.read', area: 'Administration', label: 'Read the admin audit trail', roles: ['admin', 'auditor'] },
  { id: 'audit.exports.verify', area: 'Audit', label: 'List and verify audit-log exports (WORM segments)', roles: ['admin', 'auditor'] },
  { id: 'audit.exports.run', area: 'Audit', label: 'Export sealed audit-log segments now', roles: ADMIN },
  { id: 'admin.users.manage', area: 'Administration', label: 'Invite, activate, deactivate users; edit profiles; issue password reset links', roles: ADMIN },
  { id: 'admin.teams.manage', area: 'Administration', label: 'Manage teams and members', roles: ADMIN },
  { id: 'admin.roles.manage', area: 'Administration', label: 'Grant and revoke role bindings', roles: ADMIN },
  { id: 'admin.sso.manage', area: 'Administration', label: 'Configure SSO / OIDC, session policy and password sign-in policy', roles: ADMIN },
  { id: 'admin.integrations.manage', area: 'Administration', label: 'Manage integrations and their secrets; test connections', roles: ADMIN },
  { id: 'admin.tokens.manage', area: 'Administration', label: 'Create and revoke API tokens / service accounts', roles: ADMIN },
];

export const permission = (id: string): Permission => {
  const p = PERMISSIONS.find((x) => x.id === id);
  if (!p) throw new Error(`unknown permission ${id}`);
  return p;
};
/** Roles accepted for a permission (as passed to the RBAC guard). */
export const rolesFor = (id: string): string[] => { const p = permission(id); return p.roles === 'any' ? [] : [...p.roles]; };

export const roleAllows = (role: string, p: Permission) => p.roles === 'any' || hasRole({ roles: [role] }, p.roles);
export const can = (roles: readonly string[], id: string) => { const p = permission(id); return p.roles === 'any' || hasRole({ roles: [...roles] }, p.roles); };

/** Matrix for the console: rows = permissions, columns = roles. */
export function permissionMatrix() {
  return {
    roles: ROLES.map((r) => ({ role: r, description: ROLE_DESCRIPTIONS[r] })),
    permissions: PERMISSIONS.map((p) => ({ id: p.id, area: p.area, label: p.label, guard: p.roles === 'any' ? ['any authenticated'] : [...p.roles], grants: Object.fromEntries(ROLES.map((r) => [r, roleAllows(r, p)])) as Record<Role, boolean> })),
  };
}

/**
 * Elevation check: may `actorRoles` grant `role`? Admins may grant every role; nobody else may grant anything
 * (role administration is admin-only). Self-elevation is refused separately (the actor cannot bind roles to themself
 * or to a team they belong to).
 */
export const canGrant = (actorRoles: readonly string[], _role: Role) => hasRole({ roles: [...actorRoles] }, ['admin']);

/** Project-scoped check: tenant-wide roles OR roles bound on that project. */
export function hasProjectRole(ctx: { roles: string[]; projectRoles?: Record<string, string[]> }, projectId: string, required: readonly string[]): boolean {
  return hasRole({ roles: [...ctx.roles, ...(ctx.projectRoles?.[projectId] ?? [])] }, required);
}
