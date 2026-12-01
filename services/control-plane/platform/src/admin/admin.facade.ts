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
import { can, permissionMatrix } from './permissions.js';
import type * as S from './schemas.js';
import { DEFAULT_SESSION_POLICY, type SsoService } from './sso.service.js';

export interface AdminFacadeDeps { db: Db; directory: DirectoryService; identity: IdentityService; sso: SsoService; integrations: IntegrationsService }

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

  // ---------------------------------------------------------------- users
  async listUsers(a: AuthContext) { this.need(a, 'admin.users.manage'); return { items: await this.d.directory.listUsers(a.tenantId), adminCount: await this.d.directory.adminCount(a.tenantId) }; }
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
  ssoInfo(tenantId: string) { return this.d.sso.publicInfo(tenantId); }
  ssoStart(tenantId: string, input: { redirectUri: string; returnTo?: string | undefined; invitationToken?: string | undefined }) { return this.d.sso.start(tenantId, { ...input, purpose: 'login' }); }
  ssoCallback(input: { state: string; code?: string | undefined; error?: string | undefined; errorDescription?: string | undefined; userAgent?: string | undefined }) { return this.d.sso.callback(input); }

  async invitationInfo(token: string) {
    const inv = await this.d.directory.peekInvitation(token);
    const sso = await this.d.sso.publicInfo(inv.tenantId);
    return { tenantId: inv.tenantId, email: inv.email, ssoEnabled: sso.ssoEnabled, provider: sso.provider };
  }
  /**
   * Accept an invitation without SSO (tenants that have not configured SSO): single-use token → active user → session
   * (default session policy). When SSO is enabled the invitation must be accepted through the SSO flow instead.
   */
  async acceptInvitation(token: string, userAgent?: string) {
    const c = parseCredential(token);
    if (!c || c.kind !== 'msninv') throw new PlatformError('NEED_LOGIN', 'invalid invitation');
    if ((await this.d.sso.publicInfo(c.tenantId)).ssoEnabled) throw new PlatformError('PERMISSION_DENIED', 'this tenant uses SSO: accept the invitation by signing in with SSO', 'SSO_REQUIRED');
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      await lockTenantAdmin(tx, c.tenantId);
      const userId = await this.d.directory.consumeInvitation(tx, c.tenantId, c.id, c.secret, { subject: `invite:${c.id}`, idp: 'invite' });
      const s = await this.d.identity.createSession(tx, c.tenantId, userId, 'invite', DEFAULT_SESSION_POLICY, userAgent);
      return { tenantId: c.tenantId, userId, ...s };
    });
  }
}
