/**
 * Users, invitations, teams and role bindings of a tenant (admin.users / invitations / teams / team_members /
 * role_bindings). Guardrails enforced here, under a per-tenant advisory lock:
 *  - the last active tenant admin (tenant-wide `admin` binding, direct or via a team) cannot be removed, deactivated,
 *    unbound or dropped from its team;
 *  - no self-elevation: an actor cannot bind roles to themself or to a team they belong to, nor add themself to a team;
 *  - every change = event + audit entry (audit.ts); deactivation revokes sessions, API tokens and pending invitations
 *    in the same transaction.
 */
import type { z } from 'zod';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';
import { adminId, lockTenantAdmin, recordChange, type AdminActor } from './audit.js';
import { hashMatches, mintCredential, parseCredential } from './crypto.js';
import { canGrant, isRole, ROLES, type Role } from './permissions.js';
import type { BindingInput, CreateTeamInput, InviteUserInput, ProfileInput } from './schemas.js';

type Row = Record<string, unknown>;
export type UserStatus = 'invited' | 'active' | 'deactivated';

export interface BindingView { bindingId: string; subjectKind: 'user' | 'team'; subjectId: string; role: Role; projectId: string | null; source: string; createdBy: string; createdAt: string }
export interface UserView {
  userId: string; kind: 'human' | 'service_account'; email: string | null; displayName: string; status: UserStatus; subject: string | null; idp: string | null;
  profile: { title?: string; timezone?: string }; createdAt: string; activatedAt: string | null; deactivatedAt: string | null; lastLoginAt: string | null;
  bindings: BindingView[]; teams: Array<{ teamId: string; name: string; source: string }>; effectiveRoles: string[];
}
export interface TeamView { teamId: string; name: string; description: string; createdAt: string; members: Array<{ userId: string; displayName: string; email: string | null; status: string; source: string }>; bindings: BindingView[] }
export interface EffectiveRoles { tenantRoles: string[]; projectRoles: Record<string, string[]> }

const optIso = (v: unknown) => (v ? iso(v) : null);
export const toBinding = (r: Row): BindingView => ({
  bindingId: String(r.binding_id), subjectKind: r.subject_kind as 'user' | 'team', subjectId: String(r.subject_id), role: r.role as Role, projectId: r.project_id ? String(r.project_id) : null,
  source: String(r.source), createdBy: String(r.created_by), createdAt: iso(r.created_at),
});
const userBase = (r: Row) => ({
  userId: String(r.user_id), kind: r.kind as UserView['kind'], email: r.email ? String(r.email) : null, displayName: String(r.display_name), status: r.status as UserStatus,
  subject: r.subject ? String(r.subject) : null, idp: r.idp ? String(r.idp) : null, profile: (r.profile as UserView['profile']) ?? {},
  createdAt: iso(r.created_at), activatedAt: optIso(r.activated_at), deactivatedAt: optIso(r.deactivated_at), lastLoginAt: optIso(r.last_login_at),
});

const ADMIN_COUNT_SQL = `
  SELECT count(*)::int AS n FROM admin.users u WHERE u.status = 'active' AND u.kind = 'human' AND (
    EXISTS (SELECT 1 FROM admin.role_bindings b WHERE b.subject_kind = 'user' AND b.subject_id = u.user_id AND b.role = 'admin' AND b.project_id IS NULL)
    OR EXISTS (SELECT 1 FROM admin.team_members m JOIN admin.role_bindings b ON b.subject_kind = 'team' AND b.subject_id = m.team_id
               WHERE m.user_id = u.user_id AND b.role = 'admin' AND b.project_id IS NULL))`;

export async function countTenantAdmins(tx: SqlExecutor): Promise<number> { return Number((await tx.query<{ n: number }>(ADMIN_COUNT_SQL)).rows[0]?.n ?? 0); }

/** Effective roles of a user: direct bindings + bindings of the teams it belongs to. */
export async function effectiveRoles(tx: SqlExecutor, userId: string): Promise<EffectiveRoles> {
  const r = await tx.query<{ role: string; project_id: string | null }>(`
    SELECT b.role, b.project_id FROM admin.role_bindings b WHERE b.subject_kind = 'user' AND b.subject_id = $1
    UNION SELECT b.role, b.project_id FROM admin.role_bindings b JOIN admin.team_members m ON b.subject_kind = 'team' AND b.subject_id = m.team_id WHERE m.user_id = $1`, [userId]);
  const tenantRoles = new Set<string>(); const projectRoles: Record<string, Set<string>> = {};
  for (const x of r.rows) {
    if (x.project_id) (projectRoles[x.project_id] ??= new Set()).add(x.role); else tenantRoles.add(x.role);
  }
  return { tenantRoles: ROLES.filter((x) => tenantRoles.has(x)), projectRoles: Object.fromEntries(Object.entries(projectRoles).map(([k, v]) => [k, ROLES.filter((x) => v.has(x))])) };
}

/** Run `fn`; refuse (rollback) if it took the tenant from ≥1 admin to 0. */
async function guardLastAdmin<T>(tx: SqlExecutor, fn: () => Promise<T>): Promise<T> {
  const before = await countTenantAdmins(tx);
  const out = await fn();
  if (before > 0 && (await countTenantAdmins(tx)) === 0) throw new PlatformError('CONFLICT', 'the last tenant admin cannot be removed; grant admin to another active user first', 'LAST_ADMIN');
  return out;
}

export interface DirectoryDeps { db: Db; events: EventSink; now?: () => Date; inviteTtlSec?: number; onChange?: (tenantId: string) => void }

export class DirectoryService {
  private readonly now: () => Date;
  private readonly inviteTtlSec: number;
  constructor(private readonly d: DirectoryDeps) { this.now = d.now ?? (() => new Date()); this.inviteTtlSec = d.inviteTtlSec ?? 7 * 86_400; }

  private async mutate<T>(a: AdminActor, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const out = await this.d.db.withTenant(a.tenantId, async (tx) => { await lockTenantAdmin(tx, a.tenantId); return fn(tx); });
    this.d.onChange?.(a.tenantId);
    return out;
  }
  private requireAdmin(a: AdminActor) { if (!canGrant(a.roles, 'admin')) throw new PlatformError('PERMISSION_DENIED', 'requires role admin', 'RBAC'); }

  // ---------------------------------------------------------------- reads
  async listUsers(tenantId: string): Promise<UserView[]> {
    return this.d.db.withTenant(tenantId, async (tx) => {
      const users = (await tx.query<Row>('SELECT * FROM admin.users ORDER BY status, lower(display_name), user_id')).rows;
      const bindings = (await tx.query<Row>(`SELECT * FROM admin.role_bindings ORDER BY created_at`)).rows.map(toBinding);
      const members = (await tx.query<Row>('SELECT m.user_id, m.team_id, m.source, t.name FROM admin.team_members m JOIN admin.teams t USING (team_id) ORDER BY t.name')).rows;
      return users.map((u) => {
        const id = String(u.user_id);
        const teams = members.filter((m) => m.user_id === id).map((m) => ({ teamId: String(m.team_id), name: String(m.name), source: String(m.source) }));
        const teamIds = new Set(teams.map((t) => t.teamId));
        const direct = bindings.filter((b) => b.subjectKind === 'user' && b.subjectId === id);
        const eff = new Set([...direct, ...bindings.filter((b) => b.subjectKind === 'team' && teamIds.has(b.subjectId))].filter((b) => !b.projectId).map((b) => b.role));
        return { ...userBase(u), bindings: direct, teams, effectiveRoles: ROLES.filter((r) => eff.has(r)) };
      });
    });
  }
  async getUser(tenantId: string, userId: string): Promise<UserView> {
    const u = (await this.listUsers(tenantId)).find((x) => x.userId === userId);
    if (!u) throw new PlatformError('NOT_FOUND', `user ${userId} not found`);
    return u;
  }
  async listTeams(tenantId: string): Promise<TeamView[]> {
    return this.d.db.withTenant(tenantId, async (tx) => {
      const teams = (await tx.query<Row>('SELECT * FROM admin.teams ORDER BY lower(name)')).rows;
      const members = (await tx.query<Row>('SELECT m.team_id, m.user_id, m.source, u.display_name, u.email, u.status FROM admin.team_members m JOIN admin.users u USING (user_id) ORDER BY lower(u.display_name)')).rows;
      const bindings = (await tx.query<Row>(`SELECT * FROM admin.role_bindings WHERE subject_kind = 'team' ORDER BY created_at`)).rows.map(toBinding);
      return teams.map((t) => ({
        teamId: String(t.team_id), name: String(t.name), description: String(t.description), createdAt: iso(t.created_at),
        members: members.filter((m) => m.team_id === t.team_id).map((m) => ({ userId: String(m.user_id), displayName: String(m.display_name), email: m.email ? String(m.email) : null, status: String(m.status), source: String(m.source) })),
        bindings: bindings.filter((b) => b.subjectId === t.team_id),
      }));
    });
  }
  async adminCount(tenantId: string) { return this.d.db.withTenant(tenantId, countTenantAdmins); }

  // ---------------------------------------------------------------- actor provisioning
  /**
   * Make sure the calling principal has a user row (dev-token / JWT principals are provisioned on first admin use).
   * Bootstrap: if the tenant has no admin in the directory yet and the credential carries `admin`, that binding is
   * recorded (source = bootstrap) so the last-admin guard has a baseline.
   */
  async ensureUser(tenantId: string, p: { subject: string; idp: 'dev' | 'oidc'; email?: string | undefined; displayName?: string | undefined; claimRoles: string[] }): Promise<string> {
    const existing = await this.d.db.withTenant(tenantId, (tx) => tx.query<Row>('SELECT user_id FROM admin.users WHERE subject = $1 OR user_id = $1 LIMIT 1', [p.subject]));
    if (existing.rows[0]) return String(existing.rows[0].user_id);
    const actor: AdminActor = { tenantId, actor: `human:${p.subject}`, roles: p.claimRoles };
    return this.mutate(actor, async (tx) => {
      const again = await tx.query<Row>('SELECT user_id FROM admin.users WHERE subject = $1 LIMIT 1', [p.subject]);
      if (again.rows[0]) return String(again.rows[0].user_id);
      const userId = adminId('usr');
      let email = (p.email ?? '').toLowerCase();
      if (!email || (await tx.query('SELECT 1 FROM admin.users WHERE email = $1', [email])).rows.length) email = `${p.subject.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}.${userId.slice(-6)}@${p.idp}.invalid`;
      await tx.query(`INSERT INTO admin.users (user_id, tenant_id, kind, email, display_name, status, subject, idp, created_by, activated_at) VALUES ($1,$2,'human',$3,$4,'active',$5,$6,$7,now())`,
        [userId, tenantId, email, p.displayName ?? p.subject, p.subject, p.idp, actor.actor]);
      const bootstrap = p.claimRoles.includes('admin') && (await countTenantAdmins(tx)) === 0;
      if (bootstrap) await tx.query(`INSERT INTO admin.role_bindings (binding_id, tenant_id, subject_kind, subject_id, role, source, created_by) VALUES ($1,$2,'user',$3,'admin','bootstrap',$4)`, [adminId('rb'), tenantId, userId, actor.actor]);
      await recordChange(tx, this.d.events, { ...actor, userId }, { action: 'user_provisioned', targetKind: 'user', targetId: userId, detail: { subject: p.subject, idp: p.idp, bootstrapAdmin: bootstrap } });
      return userId;
    });
  }

  // ---------------------------------------------------------------- invitations
  async invite(a: AdminActor, input: z.infer<typeof InviteUserInput>): Promise<{ user: UserView; invitationId: string; invitationToken: string; expiresAt: string }> {
    this.requireAdmin(a);
    const res = await this.mutate(a, async (tx) => {
      if ((await tx.query('SELECT 1 FROM admin.users WHERE email = $1', [input.email])).rows.length) throw new PlatformError('BUSY', `a user with e-mail ${input.email} already exists`, 'DUPLICATE');
      const userId = adminId('usr');
      await tx.query(`INSERT INTO admin.users (user_id, tenant_id, kind, email, display_name, status, idp, created_by) VALUES ($1,$2,'human',$3,$4,'invited','invite',$5)`, [userId, a.tenantId, input.email, input.displayName, a.actor]);
      for (const g of input.roles) await this.insertBinding(tx, a, { subjectKind: 'user', subjectId: userId, role: g.role, ...(g.projectId ? { projectId: g.projectId } : {}) }, 'manual');
      for (const teamId of input.teamIds) {
        if (!(await tx.query('SELECT 1 FROM admin.teams WHERE team_id = $1', [teamId])).rows.length) throw new PlatformError('NOT_FOUND', `team ${teamId} not found`);
        await tx.query(`INSERT INTO admin.team_members (tenant_id, team_id, user_id, source, added_by) VALUES ($1,$2,$3,'manual',$4)`, [a.tenantId, teamId, userId, a.actor]);
      }
      const inv = await this.issueInvitation(tx, a, userId);
      await recordChange(tx, this.d.events, a, { action: 'user_invited', targetKind: 'user', targetId: userId, detail: { email: input.email, roles: input.roles, teamIds: input.teamIds, invitationId: inv.invitationId, expiresAt: inv.expiresAt } });
      return { userId, ...inv };
    });
    return { user: await this.getUser(a.tenantId, res.userId), invitationId: res.invitationId, invitationToken: res.invitationToken, expiresAt: res.expiresAt };
  }

  private async issueInvitation(tx: SqlExecutor, a: AdminActor, userId: string) {
    const invitationId = adminId('inv');
    const { token, hash } = mintCredential('msninv', a.tenantId, invitationId);
    const expiresAt = new Date(this.now().getTime() + this.inviteTtlSec * 1000).toISOString();
    await tx.query('UPDATE admin.invitations SET revoked_at = now() WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL', [userId]);
    await tx.query('INSERT INTO admin.invitations (invitation_id, tenant_id, user_id, token_hash, expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6)', [invitationId, a.tenantId, userId, hash, expiresAt, a.actor]);
    return { invitationId, invitationToken: token, expiresAt };
  }

  async resendInvitation(a: AdminActor, userId: string) {
    this.requireAdmin(a);
    return this.mutate(a, async (tx) => {
      const u = (await tx.query<Row>('SELECT status FROM admin.users WHERE user_id = $1', [userId])).rows[0];
      if (!u) throw new PlatformError('NOT_FOUND', `user ${userId} not found`);
      if (u.status !== 'invited') throw new PlatformError('CONFLICT', `user ${userId} is ${String(u.status)}, not invited`);
      const inv = await this.issueInvitation(tx, a, userId);
      await recordChange(tx, this.d.events, a, { action: 'invitation_reissued', targetKind: 'user', targetId: userId, detail: { invitationId: inv.invitationId, expiresAt: inv.expiresAt } });
      return inv;
    });
  }

  /** Validates an invitation token WITHOUT consuming it (used before redirecting to SSO). */
  async peekInvitation(token: string): Promise<{ tenantId: string; invitationId: string; userId: string; email: string | null }> {
    const c = parseCredential(token);
    if (!c || c.kind !== 'msninv') throw new PlatformError('NEED_LOGIN', 'invalid invitation');
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const r = (await tx.query<Row>(`SELECT i.*, u.email, u.status FROM admin.invitations i JOIN admin.users u USING (user_id) WHERE i.invitation_id = $1`, [c.id])).rows[0];
      if (!r || !hashMatches(c.secret, String(r.token_hash))) throw new PlatformError('NEED_LOGIN', 'invalid invitation');
      if (r.consumed_at || r.revoked_at || new Date(String(r.expires_at)).getTime() <= this.now().getTime() || r.status !== 'invited') throw new PlatformError('NEED_LOGIN', 'invitation expired or already used');
      return { tenantId: c.tenantId, invitationId: c.id, userId: String(r.user_id), email: r.email ? String(r.email) : null };
    });
  }

  /**
   * Consume an invitation (single use, atomic) and activate the user. `link` binds an IdP subject (SSO acceptance).
   * Runs inside the caller's transaction when `tx` is given.
   */
  async consumeInvitation(tx: SqlExecutor, tenantId: string, invitationId: string, secret: string | null, link?: { subject: string; idp: 'oidc' | 'invite' }): Promise<string> {
    const r = (await tx.query<Row>('SELECT * FROM admin.invitations WHERE invitation_id = $1', [invitationId])).rows[0];
    if (!r || (secret !== null && !hashMatches(secret, String(r.token_hash)))) throw new PlatformError('NEED_LOGIN', 'invalid invitation');
    const upd = await tx.query<Row>(`UPDATE admin.invitations SET consumed_at = $2 WHERE invitation_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $2 RETURNING user_id`, [invitationId, this.now().toISOString()]);
    if (!upd.rows[0]) throw new PlatformError('NEED_LOGIN', 'invitation expired or already used');
    const userId = String(upd.rows[0].user_id);
    const act = await tx.query<Row>(`UPDATE admin.users SET status = 'active', activated_at = now(), updated_at = now(), subject = coalesce($2, subject), idp = coalesce($3, idp) WHERE user_id = $1 AND status = 'invited' RETURNING user_id`,
      [userId, link?.subject ?? null, link?.idp ?? null]);
    if (!act.rows[0]) throw new PlatformError('NEED_LOGIN', 'user is not awaiting activation');
    await recordChange(tx, this.d.events, { tenantId, actor: `user:${userId}`, userId, roles: [] }, { action: 'user_activated', targetKind: 'user', targetId: userId, detail: { invitationId, via: link?.idp ?? 'invite' } });
    this.d.onChange?.(tenantId);
    return userId;
  }

  async acceptInvitation(token: string): Promise<{ tenantId: string; userId: string }> {
    const c = parseCredential(token);
    if (!c || c.kind !== 'msninv') throw new PlatformError('NEED_LOGIN', 'invalid invitation');
    const userId = await this.d.db.withTenant(c.tenantId, async (tx) => { await lockTenantAdmin(tx, c.tenantId); return this.consumeInvitation(tx, c.tenantId, c.id, c.secret, { subject: `invite:${c.id}`, idp: 'invite' }); });
    return { tenantId: c.tenantId, userId };
  }

  // ---------------------------------------------------------------- lifecycle
  async deactivate(a: AdminActor, userId: string, reason = 'deactivated by admin') {
    this.requireAdmin(a);
    if (a.userId === userId) throw new PlatformError('PERMISSION_DENIED', 'you cannot deactivate yourself', 'SELF');
    await this.mutate(a, (tx) => guardLastAdmin(tx, async () => {
      const u = await tx.query<Row>(`UPDATE admin.users SET status = 'deactivated', deactivated_at = now(), updated_at = now() WHERE user_id = $1 AND status <> 'deactivated' RETURNING user_id`, [userId]);
      if (!u.rows[0]) throw new PlatformError('NOT_FOUND', `user ${userId} not found or already deactivated`);
      const s = await tx.query(`UPDATE admin.sessions SET revoked_at = now(), revoked_reason = 'user_deactivated' WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
      const t = await tx.query(`UPDATE admin.api_tokens SET revoked_at = now(), revoked_by = $2 WHERE owner_user_id = $1 AND revoked_at IS NULL`, [userId, a.actor]);
      const i = await tx.query(`UPDATE admin.invitations SET revoked_at = now() WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`, [userId]);
      await recordChange(tx, this.d.events, a, { action: 'user_deactivated', targetKind: 'user', targetId: userId, detail: { reason, sessionsRevoked: s.rowCount ?? 0, tokensRevoked: t.rowCount ?? 0, invitationsRevoked: i.rowCount ?? 0 } });
    }));
    return this.getUser(a.tenantId, userId);
  }

  async reactivate(a: AdminActor, userId: string) {
    this.requireAdmin(a);
    await this.mutate(a, async (tx) => {
      const u = await tx.query<Row>(`UPDATE admin.users SET status = 'active', deactivated_at = NULL, updated_at = now() WHERE user_id = $1 AND status = 'deactivated' RETURNING user_id`, [userId]);
      if (!u.rows[0]) throw new PlatformError('CONFLICT', `user ${userId} is not deactivated`);
      await recordChange(tx, this.d.events, a, { action: 'user_reactivated', targetKind: 'user', targetId: userId });
    });
    return this.getUser(a.tenantId, userId);
  }

  async updateProfile(a: AdminActor, userId: string, input: z.infer<typeof ProfileInput>, self = false) {
    if (!self) this.requireAdmin(a);
    else if (a.userId !== userId) throw new PlatformError('PERMISSION_DENIED', 'you can only edit your own profile');
    await this.mutate(a, async (tx) => {
      const cur = (await tx.query<Row>('SELECT profile FROM admin.users WHERE user_id = $1', [userId])).rows[0];
      if (!cur) throw new PlatformError('NOT_FOUND', `user ${userId} not found`);
      const profile = { ...(cur.profile as object), ...(input.title !== undefined ? { title: input.title } : {}), ...(input.timezone !== undefined ? { timezone: input.timezone } : {}) };
      await tx.query('UPDATE admin.users SET profile = $2, display_name = coalesce($3, display_name), updated_at = now() WHERE user_id = $1', [userId, JSON.stringify(profile), input.displayName ?? null]);
      await recordChange(tx, this.d.events, a, { action: 'user_profile_updated', targetKind: 'user', targetId: userId, detail: { fields: Object.keys(input) } });
    });
    return this.getUser(a.tenantId, userId);
  }

  // ---------------------------------------------------------------- teams
  async createTeam(a: AdminActor, input: z.infer<typeof CreateTeamInput>) {
    this.requireAdmin(a);
    const teamId = await this.mutate(a, async (tx) => {
      if ((await tx.query('SELECT 1 FROM admin.teams WHERE lower(name) = lower($1)', [input.name])).rows.length) throw new PlatformError('BUSY', `team ${input.name} already exists`, 'DUPLICATE');
      const id = adminId('team');
      await tx.query('INSERT INTO admin.teams (team_id, tenant_id, name, description, created_by) VALUES ($1,$2,$3,$4,$5)', [id, a.tenantId, input.name, input.description, a.actor]);
      await recordChange(tx, this.d.events, a, { action: 'team_created', targetKind: 'team', targetId: id, detail: { name: input.name } });
      return id;
    });
    return (await this.listTeams(a.tenantId)).find((t) => t.teamId === teamId)!;
  }
  async deleteTeam(a: AdminActor, teamId: string) {
    this.requireAdmin(a);
    await this.mutate(a, (tx) => guardLastAdmin(tx, async () => {
      await tx.query(`DELETE FROM admin.role_bindings WHERE subject_kind = 'team' AND subject_id = $1`, [teamId]);
      const r = await tx.query('DELETE FROM admin.teams WHERE team_id = $1 RETURNING name', [teamId]);
      if (!r.rowCount) throw new PlatformError('NOT_FOUND', `team ${teamId} not found`);
      await recordChange(tx, this.d.events, a, { action: 'team_deleted', targetKind: 'team', targetId: teamId });
    }));
  }
  async addMember(a: AdminActor, teamId: string, userId: string) {
    this.requireAdmin(a);
    if (a.userId === userId) throw new PlatformError('PERMISSION_DENIED', 'self-elevation: you cannot add yourself to a team', 'SELF_ELEVATION');
    await this.mutate(a, async (tx) => {
      if (!(await tx.query('SELECT 1 FROM admin.teams WHERE team_id = $1', [teamId])).rows.length) throw new PlatformError('NOT_FOUND', `team ${teamId} not found`);
      const u = (await tx.query<Row>('SELECT status FROM admin.users WHERE user_id = $1', [userId])).rows[0];
      if (!u) throw new PlatformError('NOT_FOUND', `user ${userId} not found`);
      const r = await tx.query(`INSERT INTO admin.team_members (tenant_id, team_id, user_id, source, added_by) VALUES ($1,$2,$3,'manual',$4) ON CONFLICT DO NOTHING`, [a.tenantId, teamId, userId, a.actor]);
      if (!r.rowCount) throw new PlatformError('BUSY', 'already a member', 'DUPLICATE');
      await recordChange(tx, this.d.events, a, { action: 'team_member_added', targetKind: 'team', targetId: teamId, detail: { userId } });
    });
  }
  async removeMember(a: AdminActor, teamId: string, userId: string) {
    this.requireAdmin(a);
    await this.mutate(a, (tx) => guardLastAdmin(tx, async () => {
      const r = await tx.query('DELETE FROM admin.team_members WHERE team_id = $1 AND user_id = $2', [teamId, userId]);
      if (!r.rowCount) throw new PlatformError('NOT_FOUND', 'membership not found');
      await recordChange(tx, this.d.events, a, { action: 'team_member_removed', targetKind: 'team', targetId: teamId, detail: { userId } });
    }));
  }

  // ---------------------------------------------------------------- role bindings
  private async insertBinding(tx: SqlExecutor, a: AdminActor, b: z.infer<typeof BindingInput>, source: 'manual' | 'sso' | 'bootstrap'): Promise<string> {
    if (!isRole(b.role)) throw new PlatformError('BAD_INPUT', `unknown role ${b.role}`);
    if (b.projectId && !(await tx.query('SELECT 1 FROM core.projects WHERE project_id = $1', [b.projectId])).rows.length) throw new PlatformError('NOT_FOUND', `project ${b.projectId} not found`);
    const id = adminId('rb');
    const r = await tx.query(`INSERT INTO admin.role_bindings (binding_id, tenant_id, subject_kind, subject_id, role, project_id, source, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [id, a.tenantId, b.subjectKind, b.subjectId, b.role, b.projectId ?? null, source, a.actor]);
    if (!r.rowCount) throw new PlatformError('BUSY', `${b.subjectKind} ${b.subjectId} already has role ${b.role}${b.projectId ? ` on ${b.projectId}` : ''}`, 'DUPLICATE');
    return id;
  }

  async grant(a: AdminActor, b: z.infer<typeof BindingInput>): Promise<BindingView> {
    if (!canGrant(a.roles, b.role)) throw new PlatformError('PERMISSION_DENIED', `requires role admin to grant ${b.role}`, 'RBAC');
    const id = await this.mutate(a, async (tx) => {
      if (b.subjectKind === 'user') {
        if (a.userId && b.subjectId === a.userId) throw new PlatformError('PERMISSION_DENIED', 'self-elevation: you cannot grant roles to yourself', 'SELF_ELEVATION');
        const u = (await tx.query<Row>('SELECT status FROM admin.users WHERE user_id = $1', [b.subjectId])).rows[0];
        if (!u) throw new PlatformError('NOT_FOUND', `user ${b.subjectId} not found`);
        if (u.status === 'deactivated') throw new PlatformError('CONFLICT', 'cannot grant roles to a deactivated user');
      } else {
        if (!(await tx.query('SELECT 1 FROM admin.teams WHERE team_id = $1', [b.subjectId])).rows.length) throw new PlatformError('NOT_FOUND', `team ${b.subjectId} not found`);
        if (a.userId && (await tx.query('SELECT 1 FROM admin.team_members WHERE team_id = $1 AND user_id = $2', [b.subjectId, a.userId])).rows.length) {
          throw new PlatformError('PERMISSION_DENIED', 'self-elevation: you cannot grant roles to a team you belong to', 'SELF_ELEVATION');
        }
      }
      const bid = await this.insertBinding(tx, a, b, 'manual');
      await recordChange(tx, this.d.events, a, { action: 'role_granted', targetKind: b.subjectKind, targetId: b.subjectId, detail: { bindingId: bid, role: b.role, projectId: b.projectId ?? null }, ...(b.projectId ? { projectId: b.projectId } : {}) });
      return bid;
    });
    const r = await this.d.db.withTenant(a.tenantId, (tx) => tx.query<Row>('SELECT * FROM admin.role_bindings WHERE binding_id = $1', [id]));
    return toBinding(r.rows[0]!);
  }

  async revoke(a: AdminActor, bindingId: string) {
    this.requireAdmin(a);
    await this.mutate(a, (tx) => guardLastAdmin(tx, async () => {
      const r = await tx.query<Row>('DELETE FROM admin.role_bindings WHERE binding_id = $1 RETURNING *', [bindingId]);
      const b = r.rows[0];
      if (!b) throw new PlatformError('NOT_FOUND', `binding ${bindingId} not found`);
      await recordChange(tx, this.d.events, a, { action: 'role_revoked', targetKind: String(b.subject_kind), targetId: String(b.subject_id), detail: { bindingId, role: b.role, projectId: b.project_id ?? null } });
    }));
  }

  /**
   * SSO claims sync (source = sso): set team memberships and role bindings of `userId` to exactly `desired`. Manual
   * memberships/bindings are never touched. An sso admin binding is kept if removing it would leave no tenant admin.
   */
  async syncSso(tx: SqlExecutor, tenantId: string, userId: string, desired: { teams: string[]; roles: Array<{ role: Role; projectId?: string | undefined }> }) {
    const a: AdminActor = { tenantId, actor: 'system:sso', roles: ['admin'] };
    const changes: Record<string, unknown> = {};
    // teams by name (created on first use)
    const teamIds: string[] = [];
    for (const name of [...new Set(desired.teams)]) {
      let t = (await tx.query<Row>('SELECT team_id FROM admin.teams WHERE lower(name) = lower($1)', [name])).rows[0];
      if (!t) { const id = adminId('team'); await tx.query('INSERT INTO admin.teams (team_id, tenant_id, name, description, created_by) VALUES ($1,$2,$3,$4,$5)', [id, tenantId, name, 'Created from SSO group mapping', a.actor]); t = { team_id: id }; changes.teamsCreated = [...((changes.teamsCreated as string[]) ?? []), name]; }
      teamIds.push(String(t.team_id));
    }
    const curTeams = (await tx.query<Row>(`SELECT team_id FROM admin.team_members WHERE user_id = $1 AND source = 'sso'`, [userId])).rows.map((r) => String(r.team_id));
    const addTeams = teamIds.filter((t) => !curTeams.includes(t)); const dropTeams = curTeams.filter((t) => !teamIds.includes(t));
    for (const t of addTeams) await tx.query(`INSERT INTO admin.team_members (tenant_id, team_id, user_id, source, added_by) VALUES ($1,$2,$3,'sso',$4) ON CONFLICT DO NOTHING`, [tenantId, t, userId, a.actor]);
    const key = (r: { role: string; projectId?: string | null | undefined }) => `${r.role}@${r.projectId ?? '*'}`;
    const want = new Map(desired.roles.map((r) => [key(r), r]));
    const cur = (await tx.query<Row>(`SELECT * FROM admin.role_bindings WHERE subject_kind = 'user' AND subject_id = $1 AND source = 'sso'`, [userId])).rows.map(toBinding);
    const curKeys = new Set(cur.map((b) => key(b)));
    const added: string[] = []; const removed: string[] = []; const kept: string[] = [];
    for (const [k, r] of want) if (!curKeys.has(k)) {
      if (r.projectId && !(await tx.query('SELECT 1 FROM core.projects WHERE project_id = $1', [r.projectId])).rows.length) continue;
      await tx.query(`INSERT INTO admin.role_bindings (binding_id, tenant_id, subject_kind, subject_id, role, project_id, source, created_by) VALUES ($1,$2,'user',$3,$4,$5,'sso',$6) ON CONFLICT DO NOTHING`, [adminId('rb'), tenantId, userId, r.role, r.projectId ?? null, a.actor]);
      added.push(k);
    }
    const before = await countTenantAdmins(tx);
    for (const t of dropTeams) await tx.query('DELETE FROM admin.team_members WHERE team_id = $1 AND user_id = $2', [t, userId]);
    for (const b of cur) if (!want.has(key(b))) { await tx.query('DELETE FROM admin.role_bindings WHERE binding_id = $1', [b.bindingId]); removed.push(key(b)); }
    if (before > 0 && (await countTenantAdmins(tx)) === 0) {
      // keep the last admin: restore the dropped admin binding / memberships
      for (const b of cur.filter((x) => x.role === 'admin' && !x.projectId && !want.has(key(x)))) {
        await tx.query(`INSERT INTO admin.role_bindings (binding_id, tenant_id, subject_kind, subject_id, role, project_id, source, created_by) VALUES ($1,$2,'user',$3,'admin',NULL,'sso',$4) ON CONFLICT DO NOTHING`, [b.bindingId, tenantId, userId, b.createdBy]);
        kept.push(key(b)); removed.splice(removed.indexOf(key(b)), 1);
      }
      for (const t of dropTeams) await tx.query(`INSERT INTO admin.team_members (tenant_id, team_id, user_id, source, added_by) VALUES ($1,$2,$3,'sso',$4) ON CONFLICT DO NOTHING`, [tenantId, t, userId, a.actor]);
      if ((await countTenantAdmins(tx)) === 0) throw new PlatformError('CONFLICT', 'SSO sync would remove the last tenant admin', 'LAST_ADMIN');
      dropTeams.length = 0;
    }
    if (addTeams.length || dropTeams.length || added.length || removed.length || kept.length) {
      await recordChange(tx, this.d.events, { ...a, userId }, { action: 'sso_claims_synced', targetKind: 'user', targetId: userId, detail: { ...changes, teamsAdded: addTeams, teamsRemoved: dropTeams, rolesAdded: added, rolesRemoved: removed, keptLastAdmin: kept } });
    }
    this.d.onChange?.(tenantId);
  }
}

export const RoleList = ROLES;
