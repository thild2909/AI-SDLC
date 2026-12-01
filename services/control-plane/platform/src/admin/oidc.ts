/**
 * OpenID Connect relying party (Authorization Code + PKCE S256) for the console. node:crypto + fetch only.
 *  - discovery: `<issuer>/.well-known/openid-configuration`, issuer must match exactly (mix-up protection), cached;
 *  - authorization request: response_type=code, state, nonce, code_challenge (S256);
 *  - code exchange at the token endpoint (client_secret_basic / client_secret_post / public client);
 *  - ID token validation: signature via the provider JWKS (RS256/384/512 or ES256, never `none`/HS*), iss, aud (+ azp), exp/nbf,
 *    iat present, nonce equality. Reuses verifyJwt/HttpJwksProvider of the platform authenticator.
 */
import { PlatformError } from '../common/errors.js';
import { HttpJwksProvider, verifyJwt, type JwksProvider } from '../auth/authenticator.js';

export interface Discovery {
  issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string;
  end_session_endpoint?: string; token_endpoint_auth_methods_supported?: string[]; code_challenge_methods_supported?: string[];
}
export interface OidcClientConfig { issuer: string; clientId: string; clientSecret?: string | undefined; scopes: string[] }

const trim = (u: string) => u.replace(/\/+$/, '');

export class OidcClient {
  private readonly discoveries = new Map<string, { at: number; d: Discovery }>();
  private readonly jwks = new Map<string, JwksProvider>();
  constructor(private readonly fetchFn: typeof fetch = fetch, private readonly nowSec: () => number = () => Math.floor(Date.now() / 1000), private readonly ttlMs = 600_000, private readonly timeoutMs = 10_000) {}

  private async getJson(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    let res: Response;
    try { res = await this.fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) }); } catch (e) {
      throw new PlatformError('UPSTREAM_TRANSIENT', `identity provider unreachable (${url.split('?')[0]}): ${(e as Error).message}`);
    }
    let body: Record<string, unknown> = {};
    try { body = (await res.json()) as Record<string, unknown>; } catch { /* non-JSON */ }
    return { status: res.status, body };
  }

  async discover(issuer: string): Promise<Discovery> {
    const key = trim(issuer);
    const hit = this.discoveries.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.d;
    const { status, body } = await this.getJson(`${key}/.well-known/openid-configuration`);
    if (status !== 200) throw new PlatformError('UPSTREAM_BROKEN', `OIDC discovery failed (${status})`);
    const d = body as unknown as Discovery;
    for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) if (typeof d[k] !== 'string' || !d[k]) throw new PlatformError('UPSTREAM_BROKEN', `OIDC discovery document has no ${k}`);
    if (trim(d.issuer) !== key) throw new PlatformError('UPSTREAM_BROKEN', `OIDC discovery issuer ${d.issuer} does not match configured issuer ${issuer}`);
    if (d.code_challenge_methods_supported && !d.code_challenge_methods_supported.includes('S256')) throw new PlatformError('UPSTREAM_BROKEN', 'identity provider does not support PKCE S256');
    this.discoveries.set(key, { at: Date.now(), d });
    return d;
  }

  authorizationUrl(d: Discovery, c: OidcClientConfig, p: { redirectUri: string; state: string; nonce: string; codeChallenge: string; prompt?: string }): string {
    const u = new URL(d.authorization_endpoint);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', c.clientId);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('scope', c.scopes.join(' '));
    u.searchParams.set('state', p.state);
    u.searchParams.set('nonce', p.nonce);
    u.searchParams.set('code_challenge', p.codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    if (p.prompt) u.searchParams.set('prompt', p.prompt);
    return u.toString();
  }

  async exchangeCode(d: Discovery, c: OidcClientConfig, p: { code: string; redirectUri: string; codeVerifier: string }): Promise<{ idToken: string; accessToken?: string }> {
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, code_verifier: p.codeVerifier });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const methods = d.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (c.clientSecret && methods.includes('client_secret_basic')) {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(c.clientId)}:${encodeURIComponent(c.clientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_id', c.clientId);
      if (c.clientSecret) form.set('client_secret', c.clientSecret);
    }
    const { status, body } = await this.getJson(d.token_endpoint, { method: 'POST', headers, body: form.toString() });
    if (status !== 200) throw new PlatformError('NEED_LOGIN', `code exchange failed (${status}${typeof body.error === 'string' ? `: ${body.error}` : ''})`);
    if (typeof body.id_token !== 'string') throw new PlatformError('NEED_LOGIN', 'token response has no id_token');
    return { idToken: body.id_token, ...(typeof body.access_token === 'string' ? { accessToken: body.access_token } : {}) };
  }

  private jwksFor(uri: string): JwksProvider {
    let j = this.jwks.get(uri);
    if (!j) { j = new HttpJwksProvider(uri, this.fetchFn); this.jwks.set(uri, j); }
    return j;
  }

  async validateIdToken(d: Discovery, c: OidcClientConfig, idToken: string, expectedNonce: string): Promise<Record<string, unknown>> {
    const now = this.nowSec();
    const claims = await verifyJwt(idToken, { jwks: this.jwksFor(d.jwks_uri), issuer: d.issuer, audience: c.clientId, nowSec: now, clockSkewSec: 60 });
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (aud.length > 1 && claims.azp !== c.clientId) throw new PlatformError('NEED_LOGIN', 'azp mismatch');
    if (typeof claims.iat !== 'number' || claims.iat > now + 60) throw new PlatformError('NEED_LOGIN', 'invalid iat');
    if (typeof claims.nonce !== 'string' || claims.nonce !== expectedNonce) throw new PlatformError('NEED_LOGIN', 'nonce mismatch');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new PlatformError('NEED_LOGIN', 'ID token has no sub');
    return claims;
  }
}
