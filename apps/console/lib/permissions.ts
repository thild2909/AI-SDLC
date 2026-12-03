/**
 * Console RBAC (pure; edge-, server- and client-safe). Single source for every "may this user see / do X" decision in
 * the UI. It mirrors the platform:
 *  - roles + implication rules = services/control-plane/platform/src/auth/authenticator.ts `hasRole`
 *    (platform-admin ⊃ everything; admin ⊃ lead, approver, member; lead ⊃ member)
 *  - permission ids + guards   = services/control-plane/platform/src/admin/permissions.ts `PERMISSIONS`
 *    (test/permissions.test.ts parses that file so the two tables cannot drift silently)
 *  - project-scoped roles      = `hasProjectRole`: tenant-wide roles OR roles bound on that project
 * The platform (and the AI / harness services) enforce every rule again; these helpers only decide what is shown.
 */

export const ROLES = ['viewer', 'member', 'lead', 'approver', 'admin', 'auditor'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_DESCRIPTIONS: Record<Role, string> = {
  viewer: 'Read-only access to projects, work, evidence, inbox and policies.',
  member: 'Creates and drives work items, drafts specs, answers questions, decides inbox items.',
  lead: 'Member + manages projects and repositories, approves specs and plans, reconstructs executions.',
  approver: 'Approves specs and plans; decides approval requests in the inbox.',
  admin: 'Tenant administrator: users, teams, roles, SSO, integrations, API tokens and policy settings (implies lead + approver).',
  auditor: 'Read-only + audit reconstruction and the admin audit trail.',
};

/** Roles a principal effectively holds after the platform's implication rules. */
export function expandRoles(roles: readonly string[]): Set<string> {
  const r = new Set(roles);
  if (r.has('platform-admin')) { for (const x of [...ROLES, 'platform-admin']) r.add(x); return r; }
  if (r.has('admin')) { r.add('lead'); r.add('approver'); r.add('member'); }
  if (r.has('lead')) r.add('member');
  return r;
}

/** Same semantics as the platform's `hasRole(ctx, required)`: true when any required role is (implicitly) held. */
export function rolesSatisfy(roles: readonly string[], required: readonly string[]): boolean {
  if (!required.length) return true;
  const r = expandRoles(roles);
  return required.some((x) => r.has(x));
}

const WRITE = ['member', 'lead', 'approver', 'admin'] as const;
const APPROVE = ['approver', 'lead', 'admin'] as const;
const LEAD = ['lead', 'admin'] as const;
const ADMIN = ['admin'] as const;

export interface Permission { id: string; area: string; label: string; roles: readonly string[] | 'any'; source: 'platform' | 'console' }

/**
 * `source: 'platform'` rows are copied from the platform table (checked by test); `console` rows cover guards owned by
 * other services (harness, releases, console settings) that the platform table does not list.
 */
export const PERMISSIONS = [
  { id: 'platform.read', area: 'General', label: 'Read projects, work items, evidence, inbox, policies, KPIs', roles: 'any', source: 'platform' },
  { id: 'projects.manage', area: 'Projects', label: 'Create projects and connect repositories', roles: LEAD, source: 'platform' },
  { id: 'projects.delete', area: 'Projects', label: 'Delete a project and everything it created', roles: ADMIN, source: 'platform' },
  { id: 'work.write', area: 'Work', label: 'Create, start and cancel work items; draft and edit specs; steer tasks; evaluate gates', roles: WRITE, source: 'platform' },
  { id: 'questions.answer', area: 'Work', label: 'Answer clarification questions', roles: WRITE, source: 'platform' },
  { id: 'inbox.decide', area: 'Inbox', label: 'Decide inbox items (approvals, escalations)', roles: WRITE, source: 'platform' },
  { id: 'specs.approve', area: 'Approvals', label: 'Approve and amend specs', roles: APPROVE, source: 'platform' },
  { id: 'plans.approve', area: 'Approvals', label: 'Approve sealed plans', roles: APPROVE, source: 'platform' },
  { id: 'policies.manage', area: 'Policies', label: 'Edit tenant policy settings', roles: ADMIN, source: 'platform' },
  { id: 'audit.reconstruct', area: 'Audit', label: 'Reconstruct executions (events, decisions, tool calls)', roles: ['lead', 'admin', 'auditor'], source: 'platform' },
  { id: 'admin.audit.read', area: 'Administration', label: 'Read the admin audit trail', roles: ['admin', 'auditor'], source: 'platform' },
  { id: 'audit.exports.verify', area: 'Audit', label: 'List and verify audit-log exports (WORM segments)', roles: ['admin', 'auditor'], source: 'platform' },
  { id: 'audit.exports.run', area: 'Audit', label: 'Export sealed audit-log segments now', roles: ['admin'], source: 'platform' },
  { id: 'admin.users.manage', area: 'Administration', label: 'Invite, activate, deactivate users; edit profiles; issue password reset links', roles: ADMIN, source: 'platform' },
  { id: 'admin.teams.manage', area: 'Administration', label: 'Manage teams and members', roles: ADMIN, source: 'platform' },
  { id: 'admin.roles.manage', area: 'Administration', label: 'Grant and revoke role bindings', roles: ADMIN, source: 'platform' },
  { id: 'admin.sso.manage', area: 'Administration', label: 'Configure SSO / OIDC, session policy and password sign-in policy', roles: ADMIN, source: 'platform' },
  { id: 'admin.integrations.manage', area: 'Administration', label: 'Manage integrations and their secrets; test connections', roles: ADMIN, source: 'platform' },
  { id: 'admin.tokens.manage', area: 'Administration', label: 'Create and revoke API tokens / service accounts', roles: ADMIN, source: 'platform' },
  // guards owned by other services / the console itself
  { id: 'harness.operate', area: 'Harness', label: 'Pause, resume, cancel and steer runs; change budgets', roles: LEAD, source: 'console' },
  { id: 'releases.write', area: 'Deployments', label: 'Create, submit and cancel releases', roles: WRITE, source: 'console' },
  { id: 'releases.approve', area: 'Deployments', label: 'Approve and roll back releases', roles: APPROVE, source: 'console' },
  { id: 'environments.manage', area: 'Deployments', label: 'Manage environments and protection rules', roles: LEAD, source: 'console' },
  { id: 'settings.manage', area: 'Settings', label: 'Change model providers and workspace assistant settings', roles: ADMIN, source: 'console' },
  { id: 'models.promptlogs.read', area: 'Context & Models', label: 'Read and configure the model gateway prompt/completion log', roles: ADMIN, source: 'console' },
  { id: 'loopc.manage', area: 'Learning', label: 'Review, approve, adopt and roll back Loop C candidates', roles: ADMIN, source: 'console' },
] as const satisfies readonly Permission[];

export type PermissionId = (typeof PERMISSIONS)[number]['id'];

const BY_ID = new Map<string, Permission>(PERMISSIONS.map((p) => [p.id, p]));
export const permission = (id: PermissionId): Permission => BY_ID.get(id)!;

/** Minimal principal shape: SessionInfo or anything carrying roles (+ optional project roles). */
export interface Principal { roles: readonly string[]; projectRoles?: Readonly<Record<string, readonly string[]>> | undefined }

/**
 * May `who` do `id`? With `projectId`, roles bound on that project count too (platform `hasProjectRole`).
 * null / undefined principal = signed out = nothing (not even reads: the middleware sends them to /login).
 */
export function can(who: Principal | null | undefined, id: PermissionId, projectId?: string | null): boolean {
  if (!who) return false;
  const p = permission(id);
  if (p.roles === 'any') return true;
  const roles = projectId ? [...who.roles, ...(who.projectRoles?.[projectId] ?? [])] : who.roles;
  return rolesSatisfy(roles, p.roles);
}

/** Permission ids granted to `who` (tenant-wide). */
export const grantedPermissions = (who: Principal | null | undefined): PermissionId[] => PERMISSIONS.filter((p) => can(who, p.id)).map((p) => p.id);

/** Holds `id` on at least one project (or tenant-wide): used to show entry points that are then scoped per project. */
export function canOnAnyProject(who: Principal | null | undefined, id: PermissionId): boolean {
  if (can(who, id)) return true;
  return !!who?.projectRoles && Object.keys(who.projectRoles).some((p) => can(who, id, p));
}

// ---------------------------------------------------------------- administration tabs
export const ADMIN_TAB_PERMISSION = {
  users: 'admin.users.manage', teams: 'admin.teams.manage', roles: 'admin.roles.manage', sso: 'admin.sso.manage',
  tokens: 'admin.tokens.manage', integrations: 'admin.integrations.manage', audit: 'admin.audit.read',
} as const satisfies Record<string, PermissionId>;
export type AdminTabId = keyof typeof ADMIN_TAB_PERMISSION;

export const allowedAdminTabs = (who: Principal | null | undefined): AdminTabId[] =>
  (Object.keys(ADMIN_TAB_PERMISSION) as AdminTabId[]).filter((t) => can(who, ADMIN_TAB_PERMISSION[t]));

// ---------------------------------------------------------------- navigation
/**
 * Pages whose whole purpose needs a permission: hidden from the menu and answered with a 403 screen. Every other page
 * is readable by any signed-in user (`platform.read`) and only hides the controls the user may not use.
 */
const ROUTE_ACCESS: ReadonlyArray<{ prefix: string; allowed: (who: Principal | null | undefined) => boolean; need: string }> = [
  { prefix: '/admin', allowed: (w) => allowedAdminTabs(w).length > 0, need: 'admin or auditor' },
  { prefix: '/audit', allowed: (w) => can(w, 'audit.reconstruct'), need: 'lead, admin or auditor' },
  { prefix: '/context-models/prompt-logs', allowed: (w) => can(w, 'models.promptlogs.read'), need: 'admin' },
  { prefix: '/learning/loop-c', allowed: (w) => can(w, 'loopc.manage'), need: 'admin' },
];

const matches = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** May `who` open `path`? (UI gate; the APIs behind the page enforce the same rule.) */
export const canAccessRoute = (who: Principal | null | undefined, path: string): boolean =>
  !!who && ROUTE_ACCESS.every((r) => !matches(path, r.prefix) || r.allowed(who));

/** Human-readable roles needed for `path` (403 screen). */
export const routeRequirement = (path: string): string | null => ROUTE_ACCESS.find((r) => matches(path, r.prefix))?.need ?? null;

/** Filter nav groups to what `who` may open; groups left empty disappear. */
export function visibleNav<G extends { links: ReadonlyArray<{ href: string }> }>(groups: readonly G[], who: Principal | null | undefined): G[] {
  return groups
    .map((g) => ({ ...g, links: g.links.filter((l) => canAccessRoute(who, l.href)) }))
    .filter((g) => g.links.length > 0);
}
