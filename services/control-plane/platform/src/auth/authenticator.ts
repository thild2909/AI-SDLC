/**
 * Authentication: OIDC JWT bearer tokens verified against the issuer JWKS (RS256/RS384/RS512/ES256 via node:crypto),
 * dev-mode static tokens (refused outside local/dev/test by the config schema) and a service token.
 * The tenant ALWAYS comes from the verified credential (claim MSN_OIDC_TENANT_CLAIM), never from the request body.
 */
import { createPublicKey, createVerify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { PlatformError } from '../common/errors.js';
import type { Principal } from '../common/tx.js';
import type { PlatformConfig } from '../config/config.js';

export interface AuthContext {
  tenantId: string; principal: Principal; roles: string[]; kind: 'user' | 'service'; subject: string;
  /** Set by the admin extension (src/admin/identity.ts): how the caller authenticated and its directory identity. */
  credential?: 'dev' | 'jwt' | 'session' | 'api_token' | 'service';
  userId?: string; sessionId?: string; email?: string;
  /** Project-scoped role bindings (admin.role_bindings with project_id); tenant-wide roles stay in `roles`. */
  projectRoles?: Record<string, string[]>;
}
/**
 * Optional extension (registered by the admin module): opaque platform credentials (console sessions, API tokens)
 * and directory-backed role resolution for dev-token / JWT identities (deactivated users are refused).
 */
export interface AuthExtension {
  authenticateOpaque(token: string): Promise<AuthContext | null>;
  resolve(ctx: AuthContext, claims?: Record<string, unknown>): Promise<AuthContext>;
}
export interface JwksProvider { getKey(kid: string | undefined, alg: string): Promise<KeyObject> }

export class HttpJwksProvider implements JwksProvider {
  private cache?: { at: number; keys: Array<JsonWebKey & { kid?: string; alg?: string }> };
  constructor(private readonly uri: string, private readonly fetchFn: typeof fetch = fetch, private readonly ttlMs = 600_000) {}
  async getKey(kid: string | undefined, alg: string): Promise<KeyObject> {
    const pick = () => this.cache?.keys.find((x) => (kid ? x.kid === kid : true) && (!x.alg || x.alg === alg));
    if (!this.cache || Date.now() - this.cache.at > this.ttlMs || (kid && !pick())) {
      const res = await this.fetchFn(this.uri);
      if (!res.ok) throw new PlatformError('UPSTREAM_TRANSIENT', `JWKS fetch failed (${res.status})`);
      this.cache = { at: Date.now(), keys: ((await res.json()) as { keys: Array<JsonWebKey & { kid?: string }> }).keys ?? [] };
    }
    const k = pick();
    if (!k) throw new PlatformError('NEED_LOGIN', `no JWKS key for kid ${kid ?? '-'}`);
    return createPublicKey({ key: k, format: 'jwk' });
  }
}
export class StaticJwksProvider implements JwksProvider {
  constructor(private readonly keys: Array<JsonWebKey & { kid?: string }>) {}
  async getKey(kid: string | undefined) {
    const k = this.keys.find((x) => !kid || x.kid === kid);
    if (!k) throw new PlatformError('NEED_LOGIN', `no JWKS key for kid ${kid ?? '-'}`);
    return createPublicKey({ key: k, format: 'jwk' });
  }
}

const b64 = (s: string) => Buffer.from(s, 'base64url');
const ALGS: Record<string, string> = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512', ES256: 'SHA256' };

export async function verifyJwt(token: string, opts: { jwks: JwksProvider; issuer?: string; audience?: string; nowSec?: number; clockSkewSec?: number }): Promise<Record<string, unknown>> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new PlatformError('NEED_LOGIN', 'malformed token');
  let header: { alg?: string; kid?: string }; let payload: Record<string, unknown>;
  try { header = JSON.parse(b64(parts[0]!).toString('utf8')); payload = JSON.parse(b64(parts[1]!).toString('utf8')); } catch { throw new PlatformError('NEED_LOGIN', 'malformed token'); }
  const alg = header.alg ?? '';
  const algo = ALGS[alg];
  if (!algo) throw new PlatformError('NEED_LOGIN', `unsupported JWT alg ${alg}`); // never "none" / HS* with public keys
  const key = await opts.jwks.getKey(header.kid, alg);
  const ok = createVerify(algo).update(`${parts[0]}.${parts[1]}`).verify(alg.startsWith('ES') ? { key, dsaEncoding: 'ieee-p1363' } : key, b64(parts[2]!));
  if (!ok) throw new PlatformError('NEED_LOGIN', 'invalid token signature');
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = opts.clockSkewSec ?? 60;
  if (typeof payload.exp !== 'number') throw new PlatformError('NEED_LOGIN', 'token has no exp');
  if (payload.exp + skew < now) throw new PlatformError('NEED_LOGIN', 'token expired');
  if (typeof payload.nbf === 'number' && payload.nbf - skew > now) throw new PlatformError('NEED_LOGIN', 'token not yet valid');
  if (opts.issuer && payload.iss !== opts.issuer) throw new PlatformError('NEED_LOGIN', 'issuer mismatch');
  if (opts.audience) { const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]; if (!aud.includes(opts.audience)) throw new PlatformError('NEED_LOGIN', 'audience mismatch'); }
  return payload;
}

const TENANT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export class Authenticator {
  private readonly dev = new Map<string, AuthContext>();
  private readonly jwks?: JwksProvider;
  private ext?: AuthExtension;
  constructor(private readonly cfg: PlatformConfig, jwks?: JwksProvider) {
    for (const entry of (cfg.MSN_AUTH_DEV_TOKENS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const eq = entry.indexOf('=');
      const token = entry.slice(0, eq); const [tenantId, principalId, roles] = entry.slice(eq + 1).split(':');
      if (!token || !tenantId || !principalId) continue;
      const r = roles ? roles.split('|').filter(Boolean) : [];
      this.dev.set(token, { tenantId, principal: { id: principalId, kind: 'human', roles: r }, roles: r, kind: 'user', subject: principalId });
    }
    const uri = cfg.MSN_OIDC_JWKS_URI ?? (cfg.MSN_OIDC_ISSUER ? `${cfg.MSN_OIDC_ISSUER.replace(/\/$/, '')}/.well-known/jwks.json` : undefined);
    const j = jwks ?? (uri ? new HttpJwksProvider(uri) : undefined);
    if (j) this.jwks = j;
  }

  /** Register the admin extension (sessions, API tokens, directory roles). */
  use(ext: AuthExtension): void { this.ext = ext; }

  /** `tenantHeader` is honoured ONLY for the service token (internal callers acting for a tenant). */
  async authenticate(authorization: string | undefined, tenantHeader?: string): Promise<AuthContext> {
    const m = /^Bearer\s+(.+)$/i.exec(authorization ?? '');
    if (!m) throw new PlatformError('NEED_LOGIN', 'missing bearer token');
    const token = m[1]!.trim();
    if (this.ext) { const o = await this.ext.authenticateOpaque(token); if (o) return o; }
    const d = this.dev.get(token);
    if (d) { const c: AuthContext = { ...structuredClone(d), credential: 'dev' }; return this.ext ? this.ext.resolve(c) : c; }
    if (this.cfg.MSN_SERVICE_TOKEN && token === this.cfg.MSN_SERVICE_TOKEN) {
      if (!tenantHeader || !TENANT_RE.test(tenantHeader)) throw new PlatformError('BAD_INPUT', 'service token requires an x-msn-tenant header');
      return { tenantId: tenantHeader, principal: { id: 'service', kind: 'service', roles: ['service'] }, roles: ['service'], kind: 'service', subject: 'service' };
    }
    if (!this.jwks || token.split('.').length !== 3) throw new PlatformError('NEED_LOGIN', 'invalid token');
    const claims = await verifyJwt(token, { jwks: this.jwks, ...(this.cfg.MSN_OIDC_ISSUER ? { issuer: this.cfg.MSN_OIDC_ISSUER } : {}), ...(this.cfg.MSN_OIDC_AUDIENCE ? { audience: this.cfg.MSN_OIDC_AUDIENCE } : {}) });
    const tenantId = claims[this.cfg.MSN_OIDC_TENANT_CLAIM];
    if (typeof tenantId !== 'string' || !TENANT_RE.test(tenantId)) throw new PlatformError('PERMISSION_DENIED', `token has no valid ${this.cfg.MSN_OIDC_TENANT_CLAIM} claim`);
    const raw = claims[this.cfg.MSN_OIDC_ROLES_CLAIM];
    const roles = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[ ,]/).filter(Boolean) : [];
    const sub = String(claims.sub ?? 'unknown');
    const ctx: AuthContext = { tenantId, principal: { id: sub, kind: 'human', roles }, roles, kind: 'user', subject: sub, credential: 'jwt', ...(typeof claims.email === 'string' ? { email: claims.email } : {}) };
    return this.ext ? this.ext.resolve(ctx, claims) : ctx;
  }
}

/** RBAC: platform-admin satisfies every role; admin implies lead and approver. */
export function hasRole(ctx: Pick<AuthContext, 'roles'>, required: readonly string[]): boolean {
  if (!required.length) return true;
  const r = new Set(ctx.roles);
  if (r.has('platform-admin')) return true;
  if (r.has('admin')) { r.add('lead'); r.add('approver'); r.add('member'); }
  if (r.has('lead')) r.add('member');
  return required.some((x) => r.has(x));
}
