/**
 * Per-tenant SSO (OIDC Authorization Code + PKCE) for the console.
 *   start:    state (= b64url(tenant).random; only its sha-256 is stored), nonce, PKCE verifier (envelope-encrypted),
 *             redirect URI checked against the tenant's allow-list; single use, 10 min TTL.
 *   callback: atomically consume the state → exchange the code → validate the ID token → map claims → link / activate /
 *             (optionally) provision the user → sync SSO teams + roles → create a server-side session.
 *   test:     the same round trip started by an admin (purpose = test): no session; the outcome is stored on the config.
 */
import type { z } from 'zod';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError, toPlatformError } from '../common/errors.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';
import { adminId, lockTenantAdmin, recordChange, type AdminActor } from './audit.js';
import { mapClaims, type MappedIdentity } from './claims.js';
import { pkcePair, randomToken, sha256hex, type Envelope } from './crypto.js';
import type { DirectoryService } from './directory.service.js';
import type { IdentityService } from './identity.js';
import type { OidcClient } from './oidc.js';
import { canGrant } from './permissions.js';
import { ClaimsMappingSchema, SessionPolicySchema, type ClaimsMapping, type PutSsoConfigInput, type SessionPolicy } from './schemas.js';
import type { SecretVault } from './secrets.js';

type Row = Record<string, unknown>;
export const DEFAULT_SESSION_POLICY: SessionPolicy = SessionPolicySchema.parse({});
const STATE_TTL_MS = 10 * 60_000;

export interface SsoConfigView {
  enabled: boolean; issuer: string; clientId: string; hasClientSecret: boolean; scopes: string[]; redirectUris: string[];
  claimsMapping: ClaimsMapping; sessionPolicy: SessionPolicy; version: number; updatedBy: string; updatedAt: string;
  lastTest: { at: string; ok: boolean; detail: Record<string, unknown> } | null;
}
interface ConfigRow { enabled: boolean; issuer: string; client_id: string; client_secret_ref: string | null; scopes: string[]; redirect_uris: string[]; claims_mapping: unknown; session_policy: unknown; version: number; updated_by: string; updated_at: unknown; last_test_at: unknown; last_test_ok: boolean | null; last_test_detail: Record<string, unknown> | null }

const toView = (r: ConfigRow): SsoConfigView => ({
  enabled: r.enabled, issuer: r.issuer, clientId: r.client_id, hasClientSecret: !!r.client_secret_ref, scopes: r.scopes, redirectUris: r.redirect_uris,
  claimsMapping: ClaimsMappingSchema.parse(r.claims_mapping), sessionPolicy: SessionPolicySchema.parse(r.session_policy), version: Number(r.version), updatedBy: r.updated_by, updatedAt: iso(r.updated_at),
  lastTest: r.last_test_at ? { at: iso(r.last_test_at), ok: !!r.last_test_ok, detail: r.last_test_detail ?? {} } : null,
});

export type CallbackResult =
  | { purpose: 'login'; tenantId: string; sessionToken: string; sessionId: string; expiresAt: string; returnTo: string | null; userId: string }
  | { purpose: 'test'; tenantId: string; ok: boolean; detail: Record<string, unknown> };

export interface SsoDeps { db: Db; events: EventSink; vault: SecretVault; oidc: OidcClient; directory: DirectoryService; identity: IdentityService; env: string; now?: () => Date }

export class SsoService {
  private readonly now: () => Date;
  constructor(private readonly d: SsoDeps) { this.now = d.now ?? (() => new Date()); }

  private async row(tx: SqlExecutor): Promise<ConfigRow | undefined> { return (await tx.query<ConfigRow>('SELECT * FROM admin.sso_configs LIMIT 1')).rows[0]; }

  async getConfig(tenantId: string): Promise<SsoConfigView | null> {
    const r = await this.d.db.withTenant(tenantId, (tx) => this.row(tx));
    return r ? toView(r) : null;
  }
  /** Public (unauthenticated) info for the login page: never exposes client ids, secrets or mapping. */
  async publicInfo(tenantId: string): Promise<{ tenantId: string; ssoEnabled: boolean; provider: string | null }> {
    const r = await this.d.db.withTenant(tenantId, (tx) => this.row(tx)).catch(() => undefined);
    return { tenantId, ssoEnabled: !!r?.enabled, provider: r?.enabled ? new URL(r.issuer).host : null };
  }

  async putConfig(a: AdminActor, input: z.infer<typeof PutSsoConfigInput>): Promise<SsoConfigView> {
    if (!canGrant(a.roles, 'admin')) throw new PlatformError('PERMISSION_DENIED', 'requires role admin', 'RBAC');
    if (!['local', 'dev', 'test'].includes(this.d.env) && [input.issuer, ...input.redirectUris].some((u) => !u.startsWith('https://'))) {
      throw new PlatformError('BAD_INPUT', 'issuer and redirect URIs must be https outside local/dev');
    }
    await this.d.db.withTenant(a.tenantId, async (tx) => {
      await lockTenantAdmin(tx, a.tenantId);
      const cur = await this.row(tx);
      if (input.expectedVersion !== undefined && (cur?.version ?? 0) !== input.expectedVersion) throw new PlatformError('CONFLICT', `SSO config changed (version ${cur?.version ?? 0}); reload and retry`, 'STALE_VERSION');
      let secretRef = cur?.client_secret_ref ?? null;
      if (input.clientSecret !== undefined) {
        await this.d.vault.remove(tx, secretRef);
        secretRef = input.clientSecret === null ? null : await this.d.vault.put(tx, a.tenantId, 'sso:client_secret', input.clientSecret, a.actor);
      }
      const vals = [a.tenantId, input.enabled, input.issuer.replace(/\/+$/, ''), input.clientId, secretRef, input.scopes, input.redirectUris, JSON.stringify(input.claimsMapping), JSON.stringify(input.sessionPolicy), a.actor];
      if (cur) await tx.query(`UPDATE admin.sso_configs SET enabled=$2, issuer=$3, client_id=$4, client_secret_ref=$5, scopes=$6, redirect_uris=$7, claims_mapping=$8, session_policy=$9, updated_by=$10, updated_at=now(), version=version+1 WHERE tenant_id=$1`, vals);
      else await tx.query(`INSERT INTO admin.sso_configs (tenant_id, enabled, issuer, client_id, client_secret_ref, scopes, redirect_uris, claims_mapping, session_policy, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, vals);
      await recordChange(tx, this.d.events, a, {
        action: 'sso_config_updated', targetKind: 'sso_config', targetId: a.tenantId,
        detail: { enabled: input.enabled, issuer: input.issuer, clientId: input.clientId, secretChanged: input.clientSecret !== undefined, scopes: input.scopes, redirectUris: input.redirectUris, sessionPolicy: input.sessionPolicy, groupMappings: input.claimsMapping.groupMappings.length },
      });
      if (cur?.enabled !== input.enabled) await recordChange(tx, this.d.events, a, { action: input.enabled ? 'sso_enabled' : 'sso_disabled', targetKind: 'sso_config', targetId: a.tenantId });
    });
    return (await this.getConfig(a.tenantId))!;
  }

  private async clientConfig(tx: SqlExecutor, tenantId: string, r: ConfigRow) {
    return { issuer: r.issuer, clientId: r.client_id, scopes: r.scopes, ...(r.client_secret_ref ? { clientSecret: await this.d.vault.reveal(tx, tenantId, r.client_secret_ref) } : {}) };
  }

  /** Begin a login (or an admin test). Returns the IdP authorization URL; the caller binds `state` to the browser. */
  async start(tenantId: string, p: { redirectUri: string; returnTo?: string | undefined; invitationToken?: string | undefined; purpose?: 'login' | 'test'; requestedBy?: string }): Promise<{ authorizationUrl: string; state: string; expiresAt: string }> {
    const purpose = p.purpose ?? 'login';
    const returnTo = p.returnTo && /^\/(?!\/)[^\s]*$/.test(p.returnTo) ? p.returnTo : null; // same-origin relative paths only
    let invitationId: string | null = null;
    if (p.invitationToken) {
      const inv = await this.d.directory.peekInvitation(p.invitationToken);
      if (inv.tenantId !== tenantId) throw new PlatformError('NEED_LOGIN', 'invalid invitation');
      invitationId = inv.invitationId;
    }
    const cfg = await this.d.db.withTenant(tenantId, (tx) => this.row(tx));
    if (!cfg) throw new PlatformError('NOT_FOUND', 'SSO is not configured for this tenant');
    if (!cfg.enabled && purpose === 'login') throw new PlatformError('PERMISSION_DENIED', 'SSO is disabled for this tenant');
    if (!cfg.redirect_uris.includes(p.redirectUri)) throw new PlatformError('BAD_INPUT', 'redirect URI is not registered for this tenant');
    const disc = await this.d.oidc.discover(cfg.issuer);
    const state = `${Buffer.from(tenantId, 'utf8').toString('base64url')}.${randomToken(32)}`;
    const nonce = randomToken(24);
    const { verifier, challenge } = pkcePair();
    const expiresAt = new Date(this.now().getTime() + STATE_TTL_MS).toISOString();
    const stateHash = sha256hex(state);
    await this.d.db.withTenant(tenantId, (tx) => tx.query(
      `INSERT INTO admin.oidc_login_states (state_hash, tenant_id, purpose, nonce, verifier_envelope, redirect_uri, return_to, invitation_id, requested_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [stateHash, tenantId, purpose, nonce, JSON.stringify(this.d.vault.sealValue(tenantId, `pkce#${stateHash}`, verifier)), p.redirectUri, returnTo, invitationId, p.requestedBy ?? null, expiresAt]));
    const authorizationUrl = this.d.oidc.authorizationUrl(disc, { issuer: cfg.issuer, clientId: cfg.client_id, scopes: cfg.scopes }, { redirectUri: p.redirectUri, state, nonce, codeChallenge: challenge, ...(purpose === 'test' ? { prompt: 'login' } : {}) });
    return { authorizationUrl, state, expiresAt };
  }

  static tenantOfState(state: string): string {
    const i = state.indexOf('.');
    const t = i > 0 ? Buffer.from(state.slice(0, i), 'base64url').toString('utf8') : '';
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(t)) throw new PlatformError('BAD_INPUT', 'invalid state');
    return t;
  }

  async callback(p: { state: string; code?: string | undefined; error?: string | undefined; errorDescription?: string | undefined; userAgent?: string | undefined }): Promise<CallbackResult> {
    const tenantId = SsoService.tenantOfState(p.state);
    const stateHash = sha256hex(p.state);
    // consume first (single use) — a replayed or forged state never reaches the token endpoint
    const st = await this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `UPDATE admin.oidc_login_states SET consumed_at = $2 WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > $2 RETURNING *`, [stateHash, this.now().toISOString()])).rows[0]);
    if (!st) throw new PlatformError('NEED_LOGIN', 'invalid, expired or already used login state');
    const purpose = String(st.purpose) as 'login' | 'test';
    try {
      if (p.error) throw new PlatformError('NEED_LOGIN', `identity provider returned ${p.error}${p.errorDescription ? `: ${p.errorDescription.slice(0, 200)}` : ''}`);
      if (!p.code) throw new PlatformError('BAD_INPUT', 'missing authorization code');
      const verifier = this.d.vault.openValue(tenantId, `pkce#${stateHash}`, st.verifier_envelope as Envelope);
      const { cfg, client } = await this.d.db.withTenant(tenantId, async (tx) => { const c = await this.row(tx); if (!c) throw new PlatformError('NOT_FOUND', 'SSO is not configured'); return { cfg: c, client: await this.clientConfig(tx, tenantId, c) }; });
      if (purpose === 'login' && !cfg.enabled) throw new PlatformError('PERMISSION_DENIED', 'SSO is disabled for this tenant');
      const disc = await this.d.oidc.discover(cfg.issuer);
      const { idToken } = await this.d.oidc.exchangeCode(disc, client, { code: p.code, redirectUri: String(st.redirect_uri), codeVerifier: verifier });
      const claims = await this.d.oidc.validateIdToken(disc, client, idToken, String(st.nonce));
      const mapping = ClaimsMappingSchema.parse(cfg.claims_mapping);
      const mapped = mapClaims(claims, mapping);
      if (purpose === 'test') {
        const detail = { subject: mapped.subject, email: mapped.email, emailVerified: mapped.emailVerified, displayName: mapped.displayName, groups: mapped.groups.slice(0, 50), teams: mapped.teams, roles: mapped.roles };
        await this.recordTest(tenantId, String(st.requested_by ?? 'unknown'), true, detail);
        return { purpose: 'test', tenantId, ok: true, detail };
      }
      return await this.completeLogin(tenantId, mapped, mapping, SessionPolicySchema.parse(cfg.session_policy), st, p.userAgent);
    } catch (e) {
      if (purpose === 'test') {
        const pe = toPlatformError(e);
        const detail = { code: pe.code, message: pe.message };
        await this.recordTest(tenantId, String(st.requested_by ?? 'unknown'), false, detail);
        return { purpose: 'test', tenantId, ok: false, detail };
      }
      throw e;
    }
  }

  private async recordTest(tenantId: string, actor: string, ok: boolean, detail: Record<string, unknown>) {
    await this.d.db.withTenant(tenantId, async (tx) => {
      await tx.query('UPDATE admin.sso_configs SET last_test_at = now(), last_test_ok = $1, last_test_detail = $2', [ok, JSON.stringify(detail)]);
      await recordChange(tx, this.d.events, { tenantId, actor, roles: [] }, { action: 'sso_test_completed', targetKind: 'sso_config', targetId: tenantId, detail: { ok, ...(ok ? { subject: detail.subject, roles: detail.roles, teams: detail.teams } : detail) } });
    });
  }

  private async completeLogin(tenantId: string, m: MappedIdentity, mapping: ClaimsMapping, policy: SessionPolicy, st: Row, userAgent?: string): Promise<CallbackResult> {
    return this.d.db.withTenant(tenantId, async (tx) => {
      await lockTenantAdmin(tx, tenantId);
      const bySubject = (await tx.query<Row>('SELECT * FROM admin.users WHERE subject = $1', [m.subject])).rows[0];
      let userId: string;
      if (bySubject) {
        if (bySubject.status === 'deactivated') throw new PlatformError('NEED_LOGIN', 'user is deactivated');
        userId = String(bySubject.user_id);
        if (bySubject.status === 'invited') {
          const pending = (await tx.query<Row>('SELECT invitation_id FROM admin.invitations WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1', [userId])).rows[0];
          if (!pending) throw new PlatformError('NEED_LOGIN', 'invitation expired');
          await this.d.directory.consumeInvitation(tx, tenantId, String(pending.invitation_id), null, { subject: m.subject, idp: 'oidc' });
        }
      } else if (st.invitation_id) {
        const inv = (await tx.query<Row>('SELECT u.email FROM admin.invitations i JOIN admin.users u USING (user_id) WHERE i.invitation_id = $1', [st.invitation_id])).rows[0];
        if (inv?.email && m.email && inv.email !== m.email) throw new PlatformError('PERMISSION_DENIED', 'this invitation was issued to a different e-mail address');
        userId = await this.d.directory.consumeInvitation(tx, tenantId, String(st.invitation_id), null, { subject: m.subject, idp: 'oidc' });
      } else {
        const byEmail = m.email && m.emailVerified ? (await tx.query<Row>('SELECT * FROM admin.users WHERE email = $1', [m.email])).rows[0] : undefined;
        if (byEmail) {
          if (byEmail.status === 'deactivated') throw new PlatformError('NEED_LOGIN', 'user is deactivated');
          if (byEmail.subject && byEmail.subject !== m.subject) throw new PlatformError('PERMISSION_DENIED', 'this e-mail is linked to a different identity');
          userId = String(byEmail.user_id);
          if (byEmail.status === 'invited') {
            const pending = (await tx.query<Row>('SELECT invitation_id FROM admin.invitations WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1', [userId])).rows[0];
            if (!pending) throw new PlatformError('NEED_LOGIN', 'invitation expired; ask an admin to resend it');
            await this.d.directory.consumeInvitation(tx, tenantId, String(pending.invitation_id), null, { subject: m.subject, idp: 'oidc' });
          } else {
            await tx.query(`UPDATE admin.users SET subject = $2, idp = 'oidc', updated_at = now() WHERE user_id = $1`, [userId, m.subject]);
            await recordChange(tx, this.d.events, { tenantId, actor: 'system:sso', userId, roles: [] }, { action: 'user_identity_linked', targetKind: 'user', targetId: userId, detail: { idp: 'oidc' } });
          }
        } else if (mapping.autoProvision) {
          if (!m.email) throw new PlatformError('NEED_LOGIN', 'auto-provisioning requires an e-mail claim');
          userId = adminId('usr');
          await tx.query(`INSERT INTO admin.users (user_id, tenant_id, kind, email, display_name, status, subject, idp, created_by, activated_at) VALUES ($1,$2,'human',$3,$4,'active',$5,'oidc','system:sso',now())`, [userId, tenantId, m.email, m.displayName, m.subject]);
          await recordChange(tx, this.d.events, { tenantId, actor: 'system:sso', userId, roles: [] }, { action: 'user_provisioned', targetKind: 'user', targetId: userId, detail: { idp: 'oidc', email: m.email } });
        } else {
          throw new PlatformError('PERMISSION_DENIED', 'no account for this identity in the tenant (ask an admin for an invitation)');
        }
      }
      await this.d.directory.syncSso(tx, tenantId, userId, { teams: m.teams, roles: m.roles });
      const s = await this.d.identity.createSession(tx, tenantId, userId, 'sso', policy, userAgent);
      return { purpose: 'login' as const, tenantId, ...s, returnTo: st.return_to ? String(st.return_to) : null, userId };
    });
  }

  /** Remove expired, unconsumed login states (housekeeping; called opportunistically). */
  async purgeStates(tenantId: string) { await this.d.db.withTenant(tenantId, (tx) => tx.query(`DELETE FROM admin.oidc_login_states WHERE expires_at < now() - interval '1 day'`)); }
}

export { DEFAULT_SESSION_POLICY as defaultSessionPolicy };
