/**
 * Admin API (one implementation behind REST /v1/admin + /v1/auth and the tRPC `admin` / `auth` routers).
 * RBAC: every admin operation checks the permission table (permissions.ts) server-side; the transports add the same
 * role guards in front. Secrets are write-only: no view type in this file carries secret material.
 */
import type { z } from 'zod';
import { hasRole, type AuthContext } from '../auth/authenticator.js';
import type { Db } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { principalRef } from '../inbox/inbox.service.js';
import { lockTenantAdmin, toAuditEntry, type AdminActor } from './audit.js';
import { parseCredential } from './crypto.js';
import type { DirectoryService } from './directory.service.js';
import type { IdentityService } from './identity.js';
import type { IntegrationsService } from './integrations.service.js';
import type { PasswordService } from './password.service.js';
import { can, permissionMatrix } from './permissions.js';
import type * as S from './schemas.js';
import { DEFAULT_SESSION_POLICY, type SsoService } from './sso.service.js';

export interface AdminFacadeDeps { db: Db; directory: DirectoryService; identity: IdentityService; sso: SsoService; integrations: IntegrationsService; passwords: PasswordService }

/** Tool-gateway backend ids that route to a tenant integration of this kind (tool-gateway integrations/wire.ts). */
const ROUTED_BACKENDS: Partial<Record<string, string>> = { jira: 'jira', github_app: 'github_app', github_actions: 'github_actions' };

/** An IANA zone the runtime knows (Intl); anything else is ignored, never interpolated. */
export function validTimeZone(tz: string | undefined): string | null {
  if (!tz || tz.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(tz)) return null;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } catch { return null; }
}

/** Longest run of consecutive active days, and the run ending today (or yesterday: today may not have started yet). */
export function streaks(sortedDates: string[], today: string): { longestStreak: number; currentStreak: number } {
  const day = (s: string) => Math.round(Date.parse(`${s}T00:00:00Z`) / 86_400_000);
  let longest = 0; let run = 0; let prev = Number.NaN;
  for (const d of sortedDates) { const n = day(d); run = n === prev + 1 ? run + 1 : 1; prev = n; longest = Math.max(longest, run); }
  const t = day(today);
  const current = prev === t || prev === t - 1 ? run : 0;
  return { longestStreak: longest, currentStreak: current };
}

export class AdminFacade {
  constructor(private readonly d: AdminFacadeDeps) {}

  private need(a: AuthContext, permission: string) {
    if (a.kind !== 'user' || !can(a.roles, permission)) throw new PlatformError('PERMISSION_DENIED', `requires permission ${permission}`, 'RBAC');
  }
  /** Admin actor; dev-token / JWT principals get a directory row on first admin use (self-elevation checks need it). */
  private async actor(a: AuthContext, permission: string): Promise<AdminActor> {
    this.need(a, permission);
    let userId = a.userId;
    if (!userId && (a.credential === 'dev' || a.credential === 'jwt')) {
      userId = await this.d.directory.ensureUser(a.tenantId, { subject: a.subject, idp: a.credential === 'dev' ? 'dev' : 'oidc', email: a.email, claimRoles: a.roles });
    }
    return { tenantId: a.tenantId, actor: principalRef(a.principal), userId, roles: a.roles };
  }

  // ---------------------------------------------------------------- self
  async me(a: AuthContext) {
    const sessions = a.sessionId ? await this.d.identity.listSessions(a.tenantId, a.userId) : [];
    const cur = sessions.find((s) => s.sessionId === a.sessionId);
    const user = a.userId ? await this.d.directory.getUser(a.tenantId, a.userId).catch(() => null) : null;
    return {
      tenantId: a.tenantId, subject: a.subject, userId: a.userId ?? null, email: a.email ?? user?.email ?? null, displayName: user?.displayName ?? a.subject,
      roles: a.roles, projectRoles: a.projectRoles ?? {}, credential: a.credential ?? null, sessionId: a.sessionId ?? null, sessionExpiresAt: cur?.expiresAt ?? null,
      isAdmin: hasRole(a, ['admin']), permissions: permissionMatrix().permissions.filter((p) => can(a.roles, p.id)).map((p) => p.id),
    };
  }
  async logout(a: AuthContext) {
    if (a.credential !== 'session' || !a.sessionId) return { revoked: false };
    await this.d.identity.revokeSession({ tenantId: a.tenantId, actor: principalRef(a.principal), userId: a.userId, roles: a.roles }, a.sessionId, 'logout');
    return { revoked: true };
  }
  async updateMyProfile(a: AuthContext, input: z.infer<typeof S.ProfileInput>) {
    if (!a.userId) throw new PlatformError('NOT_FOUND', 'your identity has no directory profile');
    return this.d.directory.updateProfile({ tenantId: a.tenantId, actor: principalRef(a.principal), userId: a.userId, roles: a.roles }, a.userId, input, true);
  }
  permissions() { return permissionMatrix(); }

  /** Self-service needs a directory user; session-bound operations also need a console session (not an API token). */
  private self(a: AuthContext, needSession = true): AdminActor & { userId: string; sessionId?: string | undefined } {
    if (a.kind !== 'user' || !a.userId) throw new PlatformError('NOT_FOUND', 'your identity has no directory profile');
    if (needSession && a.credential !== 'session') throw new PlatformError('PERMISSION_DENIED', 'sign in to the console to manage your account (API and dev tokens cannot)', 'SESSION_REQUIRED');
    return { tenantId: a.tenantId, actor: principalRef(a.principal), userId: a.userId, roles: a.roles, sessionId: a.sessionId };
  }
  async mySecurity(a: AuthContext) {
    const me = this.self(a, false);
    const [policy, status, user] = await Promise.all([this.d.passwords.getPolicy(a.tenantId), this.d.passwords.status(a.tenantId), this.d.directory.getUser(a.tenantId, me.userId)]);
    const st = status.get(me.userId);
    return {
      user, passwordLoginEnabled: policy.passwordLogin, minPasswordLength: policy.minPasswordLength,
      hasPassword: !!st, passwordChangedAt: st?.changedAt ?? null, canChangePassword: a.credential === 'session' && (policy.passwordLogin || !!st),
    };
  }
  /**
   * Own activity (profile page): events this principal authored in the tenant event log, bucketed per calendar day
   * of `tz`, over the last `days` days, plus lifetime totals, streaks and the most frequent event kinds. Any signed-in
   * principal (session, API or dev token); it only ever reads rows whose actor is the caller.
   */
  async myActivity(a: AuthContext, q: { days: number; tz?: string | undefined }) {
    const tz = validTimeZone(q.tz) ?? 'UTC';
    const actors = [principalRef(a.principal), `human:${a.principal.id}`];
    const r = await this.d.db.withTenant(a.tenantId, async (tx) => {
      const days = (await tx.query<{ d: string; n: string }>(
        `SELECT to_char((occurred_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS d, count(*) AS n FROM events.event_log
          WHERE actor = ANY($1) AND occurred_at >= now() - make_interval(days => $3) GROUP BY 1 ORDER BY 1`, [actors, tz, q.days + 1])).rows;
      const total = (await tx.query<{ n: string; first: Date | null; last: Date | null }>(
        `SELECT count(*) AS n, min(occurred_at) AS first, max(occurred_at) AS last FROM events.event_log WHERE actor = ANY($1)`, [actors])).rows[0];
      const kinds = (await tx.query<{ k: string; n: string }>(
        `SELECT split_part(event_type, '.', 1) AS k, count(*) AS n FROM events.event_log WHERE actor = ANY($1) GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 8`, [actors])).rows;
      return { days, total, kinds };
    });
    const daily = r.days.map((x) => ({ date: x.d, count: Number(x.n) }));
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return {
      timeZone: tz, today, days: q.days, daily,
      lifetime: Number(r.total?.n ?? 0), firstAt: r.total?.first?.toISOString() ?? null, lastAt: r.total?.last?.toISOString() ?? null,
      busiestDay: daily.reduce<{ date: string; count: number } | null>((m, x) => (!m || x.count > m.count ? x : m), null),
      ...streaks(daily.map((x) => x.date), today),
      byKind: r.kinds.map((x) => ({ kind: x.k, count: Number(x.n) })),
    };
  }
  async mySessions(a: AuthContext) {
    const me = this.self(a);
    return { items: (await this.d.identity.listSessions(a.tenantId, me.userId)).map((s) => ({ ...s, current: s.sessionId === a.sessionId })) };
  }
  async revokeMySession(a: AuthContext, sessionId: string) {
    const me = this.self(a);
    if (!(await this.d.identity.listSessions(a.tenantId, me.userId)).some((s) => s.sessionId === sessionId)) throw new PlatformError('NOT_FOUND', `session ${sessionId} not found`);
    await this.d.identity.revokeSession(me, sessionId, sessionId === a.sessionId ? 'logout' : 'revoked_by_user');
    return { ok: true, current: sessionId === a.sessionId };
  }
  async revokeMyOtherSessions(a: AuthContext) {
    const me = this.self(a);
    const others = (await this.d.identity.listSessions(a.tenantId, me.userId)).filter((s) => !s.revokedAt && s.sessionId !== a.sessionId);
    for (const s of others) await this.d.identity.revokeSession(me, s.sessionId, 'revoked_by_user');
    return { revoked: others.length };
  }
  async changeMyPassword(a: AuthContext, input: z.infer<typeof S.ChangePasswordInput>) {
    return this.d.passwords.changeOwn(this.self(a), input.currentPassword, input.newPassword);
  }

  // ---------------------------------------------------------------- users
  async listUsers(a: AuthContext) {
    this.need(a, 'admin.users.manage');
    const [items, adminCount, pw] = await Promise.all([this.d.directory.listUsers(a.tenantId), this.d.directory.adminCount(a.tenantId), this.d.passwords.status(a.tenantId)]);
    return { items: items.map((u) => ({ ...u, password: pw.get(u.userId) ?? { hasPassword: false, changedAt: null, lockedUntil: null, failedAttempts: 0 } })), adminCount };
  }
  async issuePasswordReset(a: AuthContext, id: string) { return this.d.passwords.issueReset(await this.actor(a, 'admin.users.manage'), id); }
  async authPolicy(a: AuthContext) { this.need(a, 'admin.sso.manage'); return this.d.passwords.getPolicy(a.tenantId); }
  async putAuthPolicy(a: AuthContext, input: z.infer<typeof S.PutAuthPolicyInput>) { return this.d.passwords.putPolicy(await this.actor(a, 'admin.sso.manage'), input); }
  async getUser(a: AuthContext, id: string) {
    this.need(a, 'admin.users.manage');
    const [user, sessions, tokens] = await Promise.all([this.d.directory.getUser(a.tenantId, id), this.d.identity.listSessions(a.tenantId, id), this.d.identity.listApiTokens(a.tenantId)]);
    return { user, sessions, tokens: tokens.filter((t) => t.ownerUserId === id) };
  }
  async invite(a: AuthContext, input: z.infer<typeof S.InviteUserInput>) { return this.d.directory.invite(await this.actor(a, 'admin.users.manage'), input); }
  async resendInvitation(a: AuthContext, id: string) { return this.d.directory.resendInvitation(await this.actor(a, 'admin.users.manage'), id); }
  async deactivate(a: AuthContext, id: string, reason?: string) { return this.d.directory.deactivate(await this.actor(a, 'admin.users.manage'), id, reason); }
  async reactivate(a: AuthContext, id: string) { return this.d.directory.reactivate(await this.actor(a, 'admin.users.manage'), id); }
  async updateProfile(a: AuthContext, id: string, input: z.infer<typeof S.ProfileInput>) { return this.d.directory.updateProfile(await this.actor(a, 'admin.users.manage'), id, input); }
  async revokeSession(a: AuthContext, sessionId: string) { await this.d.identity.revokeSession(await this.actor(a, 'admin.users.manage'), sessionId, 'revoked_by_admin'); return { ok: true }; }

  // ---------------------------------------------------------------- teams + roles
  async listTeams(a: AuthContext) { this.need(a, 'admin.teams.manage'); return { items: await this.d.directory.listTeams(a.tenantId) }; }
  async createTeam(a: AuthContext, input: z.infer<typeof S.CreateTeamInput>) { return this.d.directory.createTeam(await this.actor(a, 'admin.teams.manage'), input); }
  async deleteTeam(a: AuthContext, id: string) { await this.d.directory.deleteTeam(await this.actor(a, 'admin.teams.manage'), id); return { ok: true }; }
  async addMember(a: AuthContext, teamId: string, userId: string) { await this.d.directory.addMember(await this.actor(a, 'admin.teams.manage'), teamId, userId); return { ok: true }; }
  async removeMember(a: AuthContext, teamId: string, userId: string) { await this.d.directory.removeMember(await this.actor(a, 'admin.teams.manage'), teamId, userId); return { ok: true }; }
  async grant(a: AuthContext, input: z.infer<typeof S.BindingInput>) { return this.d.directory.grant(await this.actor(a, 'admin.roles.manage'), input); }
  async revoke(a: AuthContext, bindingId: string) { await this.d.directory.revoke(await this.actor(a, 'admin.roles.manage'), bindingId); return { ok: true }; }

  // ---------------------------------------------------------------- SSO
  async ssoConfig(a: AuthContext) { this.need(a, 'admin.sso.manage'); return { config: await this.d.sso.getConfig(a.tenantId), defaults: { sessionPolicy: DEFAULT_SESSION_POLICY } }; }
  async putSso(a: AuthContext, input: z.infer<typeof S.PutSsoConfigInput>) { return this.d.sso.putConfig(await this.actor(a, 'admin.sso.manage'), input); }
  async ssoTest(a: AuthContext, redirectUri: string) {
    const actor = await this.actor(a, 'admin.sso.manage');
    return this.d.sso.start(a.tenantId, { redirectUri, purpose: 'test', requestedBy: actor.actor, returnTo: '/admin?tab=sso' });
  }

  // ---------------------------------------------------------------- integrations
  /**
   * Connector directory for every signed-in member (console Plugins page): which integrations the agents of this tenant
   * can use. Name, kind, on/off and health only: no config, no secret metadata, no ids of linked credentials.
   */
  async integrationDirectory(a: AuthContext) {
    const items = await this.d.integrations.list(a.tenantId);
    // Usage = agent tool calls through the tool gateway over the last 30 days (tools.invocations.backend): tenant MCP
    // servers run on backend `mcp_<integrationId>`; routed built-ins on the kind's backend id, attributed to the
    // first enabled integration of that kind (the one the gateway routes to).
    const usage = new Map((await this.d.db.withTenant(a.tenantId, async (tx) => (await tx.query<{ backend: string; n: string; last: Date }>(
      `SELECT backend, count(*) AS n, max(created_at) AS last FROM tools.invocations
        WHERE backend IS NOT NULL AND created_at >= now() - interval '30 days' GROUP BY backend`)).rows)).map((r) => [r.backend, { uses: Number(r.n), last: r.last.toISOString() }]));
    const routed = new Set<string>();
    const usageOf = (i: (typeof items)[number]) => {
      if (i.kind === 'mcp_server') return usage.get(`mcp_${i.integrationId.toLowerCase()}`);
      const backend = ROUTED_BACKENDS[i.kind];
      if (!backend || !i.enabled || routed.has(i.kind)) return undefined;
      routed.add(i.kind);
      return usage.get(backend);
    };
    return {
      canManage: can(a.roles, 'admin.integrations.manage'),
      items: items.map((i) => {
        const u = usageOf(i);
        return { integrationId: i.integrationId, kind: i.kind, name: i.name, enabled: i.enabled, health: i.health.status, updatedAt: i.updatedAt, uses30d: u?.uses ?? 0, lastUsedAt: u?.last ?? null };
      }),
    };
  }
  async listIntegrations(a: AuthContext) { this.need(a, 'admin.integrations.manage'); return { items: await this.d.integrations.list(a.tenantId) }; }
  async createIntegration(a: AuthContext, input: z.infer<typeof S.CreateIntegrationInput>) { return this.d.integrations.create(await this.actor(a, 'admin.integrations.manage'), input); }
  async updateIntegration(a: AuthContext, input: z.infer<typeof S.UpdateIntegrationInput>) { return this.d.integrations.update(await this.actor(a, 'admin.integrations.manage'), input); }
  async setIntegrationEnabled(a: AuthContext, id: string, enabled: boolean) { return this.d.integrations.setEnabled(await this.actor(a, 'admin.integrations.manage'), id, enabled); }
  async deleteIntegration(a: AuthContext, id: string) { await this.d.integrations.remove(await this.actor(a, 'admin.integrations.manage'), id); return { ok: true }; }
  async testIntegration(a: AuthContext, id: string) { return this.d.integrations.testConnection(await this.actor(a, 'admin.integrations.manage'), id); }

  // ---------------------------------------------------------------- API tokens
  async listTokens(a: AuthContext) { this.need(a, 'admin.tokens.manage'); return { items: await this.d.identity.listApiTokens(a.tenantId) }; }
  async createToken(a: AuthContext, input: z.infer<typeof S.CreateApiTokenInput>) {
    const r = await this.d.identity.createApiToken(await this.actor(a, 'admin.tokens.manage'), input);
    return { token: r.token, tokenShownOnce: true as const, ...r.view };
  }
  async revokeToken(a: AuthContext, id: string) { await this.d.identity.revokeApiToken(await this.actor(a, 'admin.tokens.manage'), id); return { ok: true }; }

  // ---------------------------------------------------------------- audit
  async audit(a: AuthContext, q: z.infer<typeof S.AuditQuery>) {
    this.need(a, 'admin.audit.read');
    const rows = await this.d.db.withTenant(a.tenantId, async (tx) => (await tx.query<Record<string, unknown>>(
      `SELECT * FROM admin.audit_log WHERE ($1::timestamptz IS NULL OR at < $1) AND ($2::text IS NULL OR target_kind = $2) ORDER BY at DESC, audit_id DESC LIMIT $3`,
      [q.before ?? null, q.targetKind ?? null, q.limit + 1])).rows);
    const items = rows.slice(0, q.limit).map(toAuditEntry);
    return { items, nextBefore: rows.length > q.limit ? items.at(-1)!.at : null };
  }

  // ---------------------------------------------------------------- public (unauthenticated) auth flows
  /** Public sign-in methods of a tenant (login page): SSO on/off + provider host, password sign-in on/off. Nothing else. */
  async ssoInfo(tenantId: string) {
    const [sso, policy] = await Promise.all([this.d.sso.publicInfo(tenantId), this.d.passwords.getPolicy(tenantId).catch(() => null)]);
    return { ...sso, passwordLogin: policy?.passwordLogin ?? false };
  }
  passwordLogin(tenantId: string, email: string, password: string, userAgent?: string) { return this.d.passwords.login(tenantId, email, password, userAgent); }
  passwordLoginByEmail(email: string, password: string, userAgent?: string) { return this.d.passwords.loginByEmail(email, password, userAgent); }
  passwordResetInfo(token: string) { return this.d.passwords.resetInfo(token); }
  completePasswordReset(token: string, password: string, userAgent?: string) { return this.d.passwords.completeReset(token, password, userAgent); }
  ssoStart(tenantId: string, input: { redirectUri: string; returnTo?: string | undefined; invitationToken?: string | undefined }) { return this.d.sso.start(tenantId, { ...input, purpose: 'login' }); }
  ssoCallback(input: { state: string; code?: string | undefined; error?: string | undefined; errorDescription?: string | undefined; userAgent?: string | undefined }) { return this.d.sso.callback(input); }

  async invitationInfo(token: string) {
    const inv = await this.d.directory.peekInvitation(token);
    const [sso, policy] = await Promise.all([this.d.sso.publicInfo(inv.tenantId), this.d.passwords.getPolicy(inv.tenantId)]);
    return { tenantId: inv.tenantId, email: inv.email, ssoEnabled: sso.ssoEnabled, provider: sso.provider, passwordLogin: policy.passwordLogin, minPasswordLength: policy.minPasswordLength };
  }
  /**
   * Accept an invitation without SSO (tenants that have not configured SSO): single-use token → active user → session
   * (default session policy). With `password` (tenant allows password sign-in) the user also sets their password and
   * can sign in again later; without one the session is the only way in. When SSO is enabled and no password is set,
   * the invitation must be accepted through the SSO flow instead.
   */
  async acceptInvitation(token: string, userAgent?: string, password?: string) {
    const c = parseCredential(token);
    if (!c || c.kind !== 'msninv') throw new PlatformError('NEED_LOGIN', 'invalid invitation');
    const [sso, policy] = await Promise.all([this.d.sso.publicInfo(c.tenantId), this.d.passwords.getPolicy(c.tenantId)]);
    if (password && !policy.passwordLogin) throw new PlatformError('PERMISSION_DENIED', 'password sign-in is disabled for this organization', 'SSO_REQUIRED');
    if (sso.ssoEnabled && !password) throw new PlatformError('PERMISSION_DENIED', 'this tenant uses SSO: accept the invitation by signing in with SSO', 'SSO_REQUIRED');
    const hash = password ? await this.d.passwords.prepare(c.tenantId, (await this.d.directory.peekInvitation(token)).userId, password) : null;
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      await lockTenantAdmin(tx, c.tenantId);
      const userId = await this.d.directory.consumeInvitation(tx, c.tenantId, c.id, c.secret, { subject: `invite:${c.id}`, idp: 'invite' });
      if (hash) await this.d.passwords.store(tx, { tenantId: c.tenantId, actor: `user:${userId}`, userId, roles: [] }, userId, hash, 'invitation');
      const s = await this.d.identity.createSession(tx, c.tenantId, userId, hash ? 'password' : 'invite', DEFAULT_SESSION_POLICY, userAgent);
      return { tenantId: c.tenantId, userId, ...s };
    });
  }
}
