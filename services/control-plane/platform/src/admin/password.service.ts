/**
 * Password sign-in (docs/modules/admin.md §Password sign-in), alongside SSO and invitation links.
 *
 *  - login(tenant, e-mail, password) → server-side session (`auth_method = 'password'`, session policy of the tenant's
 *    SSO config, else the default). One generic error for unknown e-mail / wrong password / no password / inactive user /
 *    locked account, and the same scrypt work in every case (no user enumeration, no timing oracle).
 *  - lockout: `lockout_threshold` consecutive failures lock the account for `lockout_sec` (atomic counter); success,
 *    a password change or an admin reset clears it. A lock is an audited event.
 *  - passwords are set by the user only: when accepting an invitation, through an admin-issued single-use reset link
 *    (`msnrst…`, sha256 stored, 24 h default), or by changing their own (current password required). Admins never see
 *    or choose a password. Changing / resetting a password revokes the user's other sessions.
 *  - per-tenant policy (`admin.auth_policies`): password sign-in on/off, minimum length, lockout threshold/duration.
 */
import type { z } from 'zod';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';
import { adminId, lockTenantAdmin, recordChange, type AdminActor } from './audit.js';
import { hashMatches, mintCredential, parseCredential } from './crypto.js';
import type { IdentityService } from './identity.js';
import { burnVerification, DEFAULT_SCRYPT, hashPassword, needsRehash, passwordProblems, verifyPassword, type ScryptParams } from './password.js';
import type { PutAuthPolicyInput } from './schemas.js';
import { DEFAULT_SESSION_POLICY, type SsoService } from './sso.service.js';

type Row = Record<string, unknown>;

export interface AuthPolicy { passwordLogin: boolean; minPasswordLength: number; lockoutThreshold: number; lockoutSec: number; version: number; updatedBy: string | null; updatedAt: string | null }
export const DEFAULT_AUTH_POLICY: AuthPolicy = { passwordLogin: true, minPasswordLength: 12, lockoutThreshold: 5, lockoutSec: 900, version: 0, updatedBy: null, updatedAt: null };
const toPolicy = (r: Row | undefined): AuthPolicy => r ? {
  passwordLogin: Boolean(r.password_login), minPasswordLength: Number(r.min_password_length), lockoutThreshold: Number(r.lockout_threshold),
  lockoutSec: Number(r.lockout_sec), version: Number(r.version), updatedBy: String(r.updated_by), updatedAt: iso(r.updated_at),
} : DEFAULT_AUTH_POLICY;

export interface PasswordStatus { hasPassword: boolean; changedAt: string | null; lockedUntil: string | null; failedAttempts: number }
const INVALID = 'invalid e-mail or password (or the account is temporarily locked)';

/** Fixed-window attempt limiter (in-process; per replica). Complements the per-account lockout against spraying. */
export class AttemptLimiter {
  private readonly m = new Map<string, { start: number; n: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now = () => Date.now()) {}
  hit(key: string): boolean {
    const t = this.now();
    const e = this.m.get(key);
    if (!e || t - e.start >= this.windowMs) { this.m.set(key, { start: t, n: 1 }); if (this.m.size > 50_000) this.prune(t); return true; }
    e.n += 1;
    return e.n <= this.limit;
  }
  private prune(t: number) { for (const [k, e] of this.m) if (t - e.start >= this.windowMs) this.m.delete(k); }
}

export interface PasswordDeps {
  db: Db; events: EventSink; identity: IdentityService; sso: SsoService; resetTtlSec?: number; scrypt?: ScryptParams; now?: () => Date;
  /** attempts per minute: per (tenant, e-mail) and per tenant */
  limits?: { perAccount: number; perTenant: number };
}

export class PasswordService {
  private readonly now: () => Date;
  private readonly scrypt: ScryptParams;
  private readonly perAccount: AttemptLimiter;
  private readonly perTenant: AttemptLimiter;
  constructor(private readonly d: PasswordDeps) {
    this.now = d.now ?? (() => new Date());
    this.scrypt = d.scrypt ?? DEFAULT_SCRYPT;
    this.perAccount = new AttemptLimiter(d.limits?.perAccount ?? 10, 60_000, () => this.now().getTime());
    this.perTenant = new AttemptLimiter(d.limits?.perTenant ?? 300, 60_000, () => this.now().getTime());
  }

  // ---------------------------------------------------------------- policy
  policyTx = async (tx: SqlExecutor) => toPolicy((await tx.query<Row>('SELECT * FROM admin.auth_policies LIMIT 1')).rows[0]);
  getPolicy(tenantId: string): Promise<AuthPolicy> { return this.d.db.withTenant(tenantId, this.policyTx); }

  async putPolicy(a: AdminActor, input: z.infer<typeof PutAuthPolicyInput>): Promise<AuthPolicy> {
    return this.d.db.withTenant(a.tenantId, async (tx) => {
      await lockTenantAdmin(tx, a.tenantId);
      const cur = await this.policyTx(tx);
      if (input.expectedVersion !== undefined && input.expectedVersion !== cur.version) throw new PlatformError('CONFLICT', `auth policy changed (version ${cur.version}); reload and retry`, 'STALE');
      if (!input.passwordLogin) {
        const sso = (await tx.query<Row>('SELECT enabled FROM admin.sso_configs LIMIT 1')).rows[0];
        if (!sso?.enabled) throw new PlatformError('CONFLICT', 'enable SSO before disabling password sign-in, or nobody can sign in', 'NO_SIGN_IN_METHOD');
      }
      await tx.query(`INSERT INTO admin.auth_policies (tenant_id, password_login, min_password_length, lockout_threshold, lockout_sec, version, updated_by, updated_at)
        VALUES ($1,$2,$3,$4,$5,1,$6,now())
        ON CONFLICT (tenant_id) DO UPDATE SET password_login = EXCLUDED.password_login, min_password_length = EXCLUDED.min_password_length,
          lockout_threshold = EXCLUDED.lockout_threshold, lockout_sec = EXCLUDED.lockout_sec, version = admin.auth_policies.version + 1,
          updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [a.tenantId, input.passwordLogin, input.minPasswordLength, input.lockoutThreshold, input.lockoutSec, a.actor]);
      const next = await this.policyTx(tx);
      await recordChange(tx, this.d.events, a, { action: 'auth_policy_updated', targetKind: 'auth_policy', targetId: a.tenantId, detail: { ...next, updatedBy: undefined, updatedAt: undefined } });
      return next;
    });
  }

  async status(tenantId: string): Promise<Map<string, PasswordStatus>> {
    const rows = await this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT user_id, changed_at, locked_until, failed_attempts FROM admin.password_credentials')).rows);
    const now = this.now().getTime();
    return new Map(rows.map((r) => [String(r.user_id), {
      hasPassword: true, changedAt: iso(r.changed_at), failedAttempts: Number(r.failed_attempts),
      lockedUntil: r.locked_until && new Date(String(r.locked_until)).getTime() > now ? iso(r.locked_until) : null,
    }]));
  }

  // ---------------------------------------------------------------- sign-in
  async login(tenantId: string, email: string, password: string, userAgent?: string): Promise<{ tenantId: string; userId: string; sessionToken: string; sessionId: string; expiresAt: string }> {
    const now = this.now();
    const key = `${tenantId}\u0000${email.trim().toLowerCase()}`;
    if (!this.perAccount.hit(key) || !this.perTenant.hit(tenantId)) throw new PlatformError('RATE_LIMITED', 'too many sign-in attempts: wait a minute and try again', 'LOGIN_RATE_LIMITED');
    const found = await this.d.db.withTenant(tenantId, async (tx) => {
      const policy = await this.policyTx(tx);
      const r = (await tx.query<Row>(`SELECT u.user_id, u.status, u.kind, p.hash, p.locked_until FROM admin.users u
        LEFT JOIN admin.password_credentials p USING (user_id) WHERE u.email = $1`, [email.trim().toLowerCase()])).rows[0];
      return { policy, r };
    });
    if (!found.policy.passwordLogin) throw new PlatformError('PERMISSION_DENIED', 'password sign-in is disabled for this organization: use SSO', 'SSO_REQUIRED');
    const r = found.r;
    const usable = r && r.hash && r.status === 'active' && r.kind === 'human';
    const locked = r?.locked_until && new Date(String(r.locked_until)).getTime() > now.getTime();
    if (!usable || locked) { await burnVerification(this.scrypt); throw new PlatformError('NEED_LOGIN', INVALID, 'INVALID_CREDENTIALS'); }
    const userId = String(r.user_id);
    if (!(await verifyPassword(password, String(r.hash)))) {
      await this.d.db.withTenant(tenantId, async (tx) => {
        const u = (await tx.query<Row>(`UPDATE admin.password_credentials SET failed_attempts = failed_attempts + 1, last_failed_at = $2
          WHERE user_id = $1 RETURNING failed_attempts`, [userId, now.toISOString()])).rows[0];
        if (u && Number(u.failed_attempts) >= found.policy.lockoutThreshold) {
          const until = new Date(now.getTime() + found.policy.lockoutSec * 1000).toISOString();
          await tx.query('UPDATE admin.password_credentials SET locked_until = $2, failed_attempts = 0 WHERE user_id = $1', [userId, until]);
          await recordChange(tx, this.d.events, { tenantId, actor: 'system:auth', roles: [] }, { action: 'password_locked', targetKind: 'user', targetId: userId, detail: { lockedUntil: until, threshold: found.policy.lockoutThreshold } });
        }
      });
      throw new PlatformError('NEED_LOGIN', INVALID, 'INVALID_CREDENTIALS');
    }
    const rehash = needsRehash(String(r.hash), this.scrypt) ? await hashPassword(password, this.scrypt) : null;
    const policy = await this.sessionPolicy(tenantId);
    return this.d.db.withTenant(tenantId, async (tx) => {
      await tx.query(`UPDATE admin.password_credentials SET failed_attempts = 0, locked_until = NULL${rehash ? ', hash = $2' : ''} WHERE user_id = $1`, rehash ? [userId, rehash] : [userId]);
      const s = await this.d.identity.createSession(tx, tenantId, userId, 'password', policy, userAgent);
      return { tenantId, userId, ...s };
    });
  }

  private async sessionPolicy(tenantId: string) {
    return (await this.d.sso.getConfig(tenantId).catch(() => null))?.sessionPolicy ?? DEFAULT_SESSION_POLICY;
  }

  // ---------------------------------------------------------------- setting a password
  /** Validate + hash outside a transaction (scrypt is slow), then `store` inside one. */
  async prepare(tenantId: string, userId: string, password: string): Promise<string> {
    const { policy, user } = await this.d.db.withTenant(tenantId, async (tx) => ({
      policy: await this.policyTx(tx),
      user: (await tx.query<Row>('SELECT email, display_name FROM admin.users WHERE user_id = $1', [userId])).rows[0],
    }));
    if (!user) throw new PlatformError('NOT_FOUND', `user ${userId} not found`);
    const problems = passwordProblems(password, { minLength: policy.minPasswordLength }, { email: user.email as string | null, displayName: user.display_name as string });
    if (problems.length) throw new PlatformError('BAD_INPUT', `password ${problems.join('; ')}`, 'WEAK_PASSWORD', problems.map((m) => ({ path: ['password'], message: m })));
    return hashPassword(password, this.scrypt);
  }

  async store(tx: SqlExecutor, a: AdminActor, userId: string, hash: string, reason: 'invitation' | 'change' | 'reset', keepSessionId?: string): Promise<void> {
    await tx.query(`INSERT INTO admin.password_credentials (user_id, tenant_id, hash, changed_at) VALUES ($1,$2,$3,now())
      ON CONFLICT (user_id) DO UPDATE SET hash = EXCLUDED.hash, changed_at = now(), failed_attempts = 0, locked_until = NULL, last_failed_at = NULL`, [userId, a.tenantId, hash]);
    const revoked = reason === 'invitation' ? 0 : (await tx.query(`UPDATE admin.sessions SET revoked_at = now(), revoked_reason = 'password_changed'
      WHERE user_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR session_id <> $2)`, [userId, keepSessionId ?? null])).rowCount ?? 0;
    await recordChange(tx, this.d.events, a, { action: 'password_set', targetKind: 'user', targetId: userId, detail: { reason, sessionsRevoked: revoked } });
  }

  async changeOwn(a: AdminActor & { sessionId?: string | undefined }, current: string | undefined, next: string): Promise<{ ok: true; sessionsRevoked: boolean }> {
    if (!a.userId) throw new PlatformError('NOT_FOUND', 'your identity has no directory profile');
    const userId = a.userId;
    const row = await this.d.db.withTenant(a.tenantId, async (tx) => (await tx.query<Row>('SELECT hash, locked_until FROM admin.password_credentials WHERE user_id = $1', [userId])).rows[0]);
    if (row) {
      if (row.locked_until && new Date(String(row.locked_until)).getTime() > this.now().getTime()) throw new PlatformError('PERMISSION_DENIED', 'too many failed attempts: try again later', 'LOCKED');
      if (!current || !(await verifyPassword(current, String(row.hash)))) {
        await this.d.db.withTenant(a.tenantId, (tx) => tx.query('UPDATE admin.password_credentials SET failed_attempts = failed_attempts + 1, last_failed_at = now() WHERE user_id = $1', [userId]));
        throw new PlatformError('PERMISSION_DENIED', 'current password is incorrect', 'BAD_CURRENT_PASSWORD');
      }
    } else if (!(await this.getPolicy(a.tenantId)).passwordLogin) {
      throw new PlatformError('PERMISSION_DENIED', 'password sign-in is disabled for this organization', 'SSO_REQUIRED');
    }
    const hash = await this.prepare(a.tenantId, userId, next);
    await this.d.db.withTenant(a.tenantId, (tx) => this.store(tx, a, userId, hash, 'change', a.sessionId));
    return { ok: true, sessionsRevoked: true };
  }

  // ---------------------------------------------------------------- admin-issued reset links
  async issueReset(a: AdminActor, userId: string): Promise<{ resetToken: string; expiresAt: string; userId: string }> {
    const ttl = this.d.resetTtlSec ?? 86_400;
    return this.d.db.withTenant(a.tenantId, async (tx) => {
      const u = (await tx.query<Row>('SELECT status, kind FROM admin.users WHERE user_id = $1', [userId])).rows[0];
      if (!u) throw new PlatformError('NOT_FOUND', `user ${userId} not found`);
      if (u.kind !== 'human' || u.status !== 'active') throw new PlatformError('CONFLICT', 'password resets can only be issued to active human users');
      if (!(await this.policyTx(tx)).passwordLogin) throw new PlatformError('CONFLICT', 'password sign-in is disabled for this organization', 'SSO_REQUIRED');
      await tx.query(`UPDATE admin.password_resets SET revoked_at = now() WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`, [userId]);
      const resetId = adminId('rst');
      const { token, hash } = mintCredential('msnrst', a.tenantId, resetId);
      const expiresAt = new Date(this.now().getTime() + ttl * 1000).toISOString();
      await tx.query(`INSERT INTO admin.password_resets (reset_id, tenant_id, user_id, token_hash, expires_at, created_by) VALUES ($1,$2,$3,$4,$5,$6)`, [resetId, a.tenantId, userId, hash, expiresAt, a.actor]);
      await recordChange(tx, this.d.events, a, { action: 'password_reset_issued', targetKind: 'user', targetId: userId, detail: { resetId, expiresAt } });
      return { resetToken: token, expiresAt, userId };
    });
  }

  private async resetRow(tx: SqlExecutor, id: string, secret: string) {
    const r = (await tx.query<Row>(`SELECT r.*, u.email, u.status FROM admin.password_resets r JOIN admin.users u USING (user_id) WHERE r.reset_id = $1`, [id])).rows[0];
    if (!r || !hashMatches(secret, String(r.token_hash)) || r.consumed_at || r.revoked_at || new Date(String(r.expires_at)).getTime() <= this.now().getTime() || r.status !== 'active') {
      throw new PlatformError('NEED_LOGIN', 'this password reset link is invalid, used or expired');
    }
    return r;
  }

  async resetInfo(token: string): Promise<{ tenantId: string; email: string | null; minPasswordLength: number }> {
    const c = parseCredential(token);
    if (!c || c.kind !== 'msnrst') throw new PlatformError('NEED_LOGIN', 'this password reset link is invalid, used or expired');
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const r = await this.resetRow(tx, c.id, c.secret);
      return { tenantId: c.tenantId, email: r.email ? String(r.email) : null, minPasswordLength: (await this.policyTx(tx)).minPasswordLength };
    });
  }

  async completeReset(token: string, password: string, userAgent?: string) {
    const c = parseCredential(token);
    if (!c || c.kind !== 'msnrst') throw new PlatformError('NEED_LOGIN', 'this password reset link is invalid, used or expired');
    const userId = await this.d.db.withTenant(c.tenantId, async (tx) => String((await this.resetRow(tx, c.id, c.secret)).user_id));
    const hash = await this.prepare(c.tenantId, userId, password);
    const policy = await this.sessionPolicy(c.tenantId);
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      await lockTenantAdmin(tx, c.tenantId);
      const used = await tx.query(`UPDATE admin.password_resets SET consumed_at = now() WHERE reset_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now()`, [c.id]);
      if (!used.rowCount) throw new PlatformError('NEED_LOGIN', 'this password reset link is invalid, used or expired');
      await this.store(tx, { tenantId: c.tenantId, actor: `user:${userId}`, userId, roles: [] }, userId, hash, 'reset');
      const s = await this.d.identity.createSession(tx, c.tenantId, userId, 'password', policy, userAgent);
      return { tenantId: c.tenantId, userId, ...s };
    });
  }
}
