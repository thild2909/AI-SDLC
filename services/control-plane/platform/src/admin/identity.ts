/**
 * Identity side of the admin module, plugged into the platform Authenticator (AuthExtension):
 *  - console sessions (`msnses.…`): server-side store with max age, idle timeout and revocation (admin.sessions);
 *  - API tokens (`msnpat.…`): hash-only, scoped (effective roles = scopes ∩ owner's roles), expiry, last-used;
 *  - directory role resolution for dev-token / JWT identities: deactivated users are refused; roles = token claims ∪
 *    directory bindings (claims stay authoritative for dev tokens, so tests / E2E / devstack keep working).
 * Role lookups are cached briefly (MSN_ADMIN_ROLE_CACHE_MS, default 15 s) and invalidated in-process on every admin
 * change; session and API-token validity is checked against the DB on every request (revocation is immediate).
 */
import type { AuthContext, AuthExtension } from '../auth/authenticator.js';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { hasRole } from '../auth/authenticator.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';
import { adminId, recordChange, type AdminActor } from './audit.js';
import { hashMatches, mintCredential, parseCredential } from './crypto.js';
import { effectiveRoles, type EffectiveRoles } from './directory.service.js';
import { ROLES, type Role } from './permissions.js';
import type { SessionPolicy } from './schemas.js';

type Row = Record<string, unknown>;
const UNDEFINED_TABLE = '42P01';

export class RoleCache {
  private readonly m = new Map<string, { at: number; v: { userId: string; status: string; email: string | null; displayName: string; kind: string; roles: EffectiveRoles } | null }>();
  constructor(private readonly ttlMs = 15_000, private readonly now = () => Date.now()) {}
  get(k: string) { const e = this.m.get(k); return e && this.now() - e.at < this.ttlMs ? e : undefined; }
  set(k: string, v: { userId: string; status: string; email: string | null; displayName: string; kind: string; roles: EffectiveRoles } | null) { this.m.set(k, { at: this.now(), v }); }
  invalidateTenant(tenantId: string) { for (const k of this.m.keys()) if (k.startsWith(`${tenantId}\u0000`)) this.m.delete(k); }
  get size() { return this.m.size; }
}

export interface SessionView { sessionId: string; userId: string; authMethod: string; createdAt: string; lastSeenAt: string; expiresAt: string; idleTimeoutSec: number; revokedAt: string | null; revokedReason: string | null; userAgent: string | null; current?: boolean }
const toSession = (r: Row): SessionView => ({
  sessionId: String(r.session_id), userId: String(r.user_id), authMethod: String(r.auth_method), createdAt: iso(r.created_at), lastSeenAt: iso(r.last_seen_at), expiresAt: iso(r.expires_at),
  idleTimeoutSec: Number(r.idle_timeout_sec), revokedAt: r.revoked_at ? iso(r.revoked_at) : null, revokedReason: r.revoked_reason ? String(r.revoked_reason) : null, userAgent: r.user_agent ? String(r.user_agent) : null,
});

export interface ApiTokenView { tokenId: string; name: string; ownerUserId: string; ownerName: string; ownerKind: string; scopes: Role[]; displayPrefix: string; expiresAt: string | null; lastUsedAt: string | null; createdBy: string; createdAt: string; revokedAt: string | null; status: 'active' | 'expired' | 'revoked' }

export interface IdentityDeps { db: Db; events: EventSink; cache: RoleCache; now?: () => Date; warn?: (msg: string) => void }

export class IdentityService implements AuthExtension {
  private readonly now: () => Date;
  private warnedMissing = false;
  constructor(private readonly d: IdentityDeps) { this.now = d.now ?? (() => new Date()); }

  // ---------------------------------------------------------------- AuthExtension
  async authenticateOpaque(token: string): Promise<AuthContext | null> {
    const c = parseCredential(token);
    if (!c) return null;
    if (c.kind === 'msnses') return this.validateSession(c.tenantId, c.id, c.secret);
    if (c.kind === 'msnpat') return this.validateApiToken(c.tenantId, c.id, c.secret);
    throw new PlatformError('NEED_LOGIN', 'invitation and password-reset links are not bearer credentials');
  }

  async resolve(ctx: AuthContext, claims?: Record<string, unknown>): Promise<AuthContext> {
    let u;
    try { u = await this.lookup(ctx.tenantId, ctx.subject); } catch (e) {
      if ((e as { code?: string }).code === UNDEFINED_TABLE) { if (!this.warnedMissing) { this.warnedMissing = true; this.d.warn?.('admin tables missing (migration 0022 not applied): using token claims only'); } return ctx; }
      throw e;
    }
    if (!u) return ctx;
    if (u.status === 'deactivated') throw new PlatformError('NEED_LOGIN', 'user is deactivated');
    const roles = ROLES.filter((r) => ctx.roles.includes(r) || u.roles.tenantRoles.includes(r));
    const extra = ctx.roles.filter((r) => !(ROLES as readonly string[]).includes(r)); // e.g. platform-admin from claims
    const all = [...roles, ...extra];
    const email = ctx.email ?? (typeof claims?.email === 'string' ? claims.email : u.email ?? undefined);
    return { ...ctx, roles: all, principal: { ...ctx.principal, roles: all }, userId: u.userId, projectRoles: u.roles.projectRoles, ...(email ? { email } : {}) };
  }

  /** Directory lookup by subject (dev principal / IdP sub) or user id, cached. */
  private async lookup(tenantId: string, subject: string) {
    const key = `${tenantId}\u0000${subject}`;
    const hit = this.d.cache.get(key);
    if (hit) return hit.v;
    const v = await this.d.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>('SELECT user_id, status, email, display_name, kind FROM admin.users WHERE subject = $1 OR user_id = $1 ORDER BY (subject = $1) DESC LIMIT 1', [subject])).rows[0];
      if (!r) return null;
      return { userId: String(r.user_id), status: String(r.status), email: r.email ? String(r.email) : null, displayName: String(r.display_name), kind: String(r.kind), roles: await effectiveRoles(tx, String(r.user_id)) };
    });
    this.d.cache.set(key, v);
    return v;
  }

  // ---------------------------------------------------------------- sessions
  async createSession(tx: SqlExecutor, tenantId: string, userId: string, method: 'sso' | 'invite' | 'password', policy: SessionPolicy, userAgent?: string): Promise<{ sessionToken: string; sessionId: string; expiresAt: string }> {
    const sessionId = adminId('ses');
    const { token, hash } = mintCredential('msnses', tenantId, sessionId);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + policy.maxAgeSec * 1000).toISOString();
    await tx.query(`INSERT INTO admin.sessions (session_id, tenant_id, user_id, token_hash, auth_method, created_at, last_seen_at, expires_at, idle_timeout_sec, user_agent) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9)`,
      [sessionId, tenantId, userId, hash, method, now.toISOString(), expiresAt, policy.idleTimeoutSec, userAgent?.slice(0, 300) ?? null]);
    await tx.query('UPDATE admin.users SET last_login_at = $2 WHERE user_id = $1', [userId, now.toISOString()]);
    await recordChange(tx, this.d.events, { tenantId, actor: `user:${userId}`, userId, roles: [] }, { action: 'session_created', targetKind: 'session', targetId: sessionId, detail: { userId, method, expiresAt, idleTimeoutSec: policy.idleTimeoutSec } });
    return { sessionToken: token, sessionId, expiresAt };
  }

  private async validateSession(tenantId: string, sessionId: string, secret: string): Promise<AuthContext> {
    const now = this.now();
    const s = await this.d.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>(`SELECT s.*, u.status AS user_status, u.email, u.kind FROM admin.sessions s JOIN admin.users u USING (user_id) WHERE s.session_id = $1`, [sessionId])).rows[0];
      if (!r || !hashMatches(secret, String(r.token_hash))) throw new PlatformError('NEED_LOGIN', 'invalid session');
      if (r.revoked_at) throw new PlatformError('NEED_LOGIN', 'session revoked');
      if (new Date(String(r.expires_at)).getTime() <= now.getTime()) throw new PlatformError('NEED_LOGIN', 'session expired');
      if (new Date(String(r.last_seen_at)).getTime() + Number(r.idle_timeout_sec) * 1000 <= now.getTime()) {
        await tx.query(`UPDATE admin.sessions SET revoked_at = $2, revoked_reason = 'idle_timeout' WHERE session_id = $1`, [sessionId, now.toISOString()]);
        return { idle: true as const };
      }
      if (r.user_status !== 'active') throw new PlatformError('NEED_LOGIN', 'user is not active');
      if (now.getTime() - new Date(String(r.last_seen_at)).getTime() > 30_000) await tx.query('UPDATE admin.sessions SET last_seen_at = $2 WHERE session_id = $1', [sessionId, now.toISOString()]);
      return { idle: false as const, userId: String(r.user_id), email: r.email ? String(r.email) : null, roles: await effectiveRoles(tx, String(r.user_id)) };
    });
    if (s.idle) throw new PlatformError('NEED_LOGIN', 'session idle timeout');
    const roles = s.roles.tenantRoles;
    return {
      tenantId, kind: 'user', subject: s.userId, roles, principal: { id: s.userId, kind: 'human', roles }, credential: 'session', userId: s.userId, sessionId,
      projectRoles: s.roles.projectRoles, ...(s.email ? { email: s.email } : {}),
    };
  }

  async revokeSession(a: AdminActor, sessionId: string, reason: string) {
    await this.d.db.withTenant(a.tenantId, async (tx) => {
      const r = await tx.query(`UPDATE admin.sessions SET revoked_at = now(), revoked_reason = $2 WHERE session_id = $1 AND revoked_at IS NULL`, [sessionId, reason]);
      if (r.rowCount) await recordChange(tx, this.d.events, a, { action: 'session_revoked', targetKind: 'session', targetId: sessionId, detail: { reason } });
    });
  }
  listSessions(tenantId: string, userId?: string): Promise<SessionView[]> {
    return this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT * FROM admin.sessions WHERE ($1::text IS NULL OR user_id = $1) ORDER BY created_at DESC LIMIT 200`, [userId ?? null])).rows.map(toSession));
  }

  // ---------------------------------------------------------------- API tokens
  async createApiToken(a: AdminActor, input: { name: string; ownerUserId?: string | undefined; serviceAccountName?: string | undefined; scopes: Role[]; expiresInDays: number | null }): Promise<{ token: string; view: ApiTokenView }> {
    if (!hasRole({ roles: a.roles }, ['admin'])) throw new PlatformError('PERMISSION_DENIED', 'requires role admin', 'RBAC');
    const tokenId = adminId('pat');
    const token = await this.d.db.withTenant(a.tenantId, async (tx) => {
      let owner = input.ownerUserId;
      if (input.serviceAccountName) {
        owner = adminId('usr');
        await tx.query(`INSERT INTO admin.users (user_id, tenant_id, kind, display_name, status, created_by, activated_at) VALUES ($1,$2,'service_account',$3,'active',$4,now())`, [owner, a.tenantId, input.serviceAccountName, a.actor]);
        for (const role of input.scopes) await tx.query(`INSERT INTO admin.role_bindings (binding_id, tenant_id, subject_kind, subject_id, role, source, created_by) VALUES ($1,$2,'user',$3,$4,'manual',$5)`, [adminId('rb'), a.tenantId, owner, role, a.actor]);
        await recordChange(tx, this.d.events, a, { action: 'service_account_created', targetKind: 'user', targetId: owner, detail: { name: input.serviceAccountName, roles: input.scopes } });
      } else {
        const u = (await tx.query<Row>('SELECT status FROM admin.users WHERE user_id = $1', [owner])).rows[0];
        if (!u) throw new PlatformError('NOT_FOUND', `user ${owner} not found`);
        if (u.status !== 'active') throw new PlatformError('CONFLICT', 'tokens can only be issued to active users');
      }
      const { token, hash } = mintCredential('msnpat', a.tenantId, tokenId);
      const expiresAt = input.expiresInDays ? new Date(this.now().getTime() + input.expiresInDays * 86_400_000).toISOString() : null;
      await tx.query(`INSERT INTO admin.api_tokens (token_id, tenant_id, name, owner_user_id, scopes, token_hash, display_prefix, expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [tokenId, a.tenantId, input.name, owner, input.scopes, hash, `msnpat…${tokenId.slice(-6)}`, expiresAt, a.actor]);
      await recordChange(tx, this.d.events, a, { action: 'api_token_created', targetKind: 'api_token', targetId: tokenId, detail: { name: input.name, ownerUserId: owner, scopes: input.scopes, expiresAt } });
      return token;
    });
    this.d.cache.invalidateTenant(a.tenantId);
    const view = (await this.listApiTokens(a.tenantId)).find((t) => t.tokenId === tokenId)!;
    return { token, view };
  }

  async revokeApiToken(a: AdminActor, tokenId: string) {
    await this.d.db.withTenant(a.tenantId, async (tx) => {
      const r = await tx.query(`UPDATE admin.api_tokens SET revoked_at = now(), revoked_by = $2 WHERE token_id = $1 AND revoked_at IS NULL`, [tokenId, a.actor]);
      if (!r.rowCount) throw new PlatformError('NOT_FOUND', `active token ${tokenId} not found`);
      await recordChange(tx, this.d.events, a, { action: 'api_token_revoked', targetKind: 'api_token', targetId: tokenId });
    });
  }

  listApiTokens(tenantId: string): Promise<ApiTokenView[]> {
    const now = this.now().getTime();
    return this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT t.*, u.display_name AS owner_name, u.kind AS owner_kind FROM admin.api_tokens t JOIN admin.users u ON u.user_id = t.owner_user_id ORDER BY t.created_at DESC`)).rows.map((r) => ({
      tokenId: String(r.token_id), name: String(r.name), ownerUserId: String(r.owner_user_id), ownerName: String(r.owner_name), ownerKind: String(r.owner_kind), scopes: r.scopes as Role[], displayPrefix: String(r.display_prefix),
      expiresAt: r.expires_at ? iso(r.expires_at) : null, lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null, createdBy: String(r.created_by), createdAt: iso(r.created_at), revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
      status: r.revoked_at ? 'revoked' as const : r.expires_at && new Date(String(r.expires_at)).getTime() <= now ? 'expired' as const : 'active' as const,
    })));
  }

  private async validateApiToken(tenantId: string, tokenId: string, secret: string): Promise<AuthContext> {
    const now = this.now();
    const t = await this.d.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>(`SELECT t.*, u.status AS user_status, u.kind AS owner_kind FROM admin.api_tokens t JOIN admin.users u ON u.user_id = t.owner_user_id WHERE t.token_id = $1`, [tokenId])).rows[0];
      if (!r || !hashMatches(secret, String(r.token_hash))) throw new PlatformError('NEED_LOGIN', 'invalid API token');
      if (r.revoked_at) throw new PlatformError('NEED_LOGIN', 'API token revoked');
      if (r.expires_at && new Date(String(r.expires_at)).getTime() <= now.getTime()) throw new PlatformError('NEED_LOGIN', 'API token expired');
      if (r.user_status !== 'active') throw new PlatformError('NEED_LOGIN', 'token owner is not active');
      if (!r.last_used_at || now.getTime() - new Date(String(r.last_used_at)).getTime() > 60_000) await tx.query('UPDATE admin.api_tokens SET last_used_at = $2 WHERE token_id = $1', [tokenId, now.toISOString()]);
      return { owner: String(r.owner_user_id), ownerKind: String(r.owner_kind), scopes: r.scopes as string[], roles: await effectiveRoles(tx, String(r.owner_user_id)) };
    });
    // a token never exceeds its owner's current roles: scope s is effective iff the owner holds s (with implication)
    const roles = ROLES.filter((s) => t.scopes.includes(s) && hasRole({ roles: t.roles.tenantRoles }, [s]));
    const projectRoles = Object.fromEntries(Object.entries(t.roles.projectRoles).map(([p, rs]) => [p, ROLES.filter((s) => t.scopes.includes(s) && hasRole({ roles: rs }, [s]))]));
    return { tenantId, kind: 'user', subject: t.owner, roles, principal: { id: t.owner, kind: t.ownerKind === 'service_account' ? 'service' : 'human', roles }, credential: 'api_token', userId: t.owner, projectRoles };
  }
}
