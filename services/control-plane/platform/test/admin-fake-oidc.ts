/**
 * In-process fake OpenID Provider for tests (node:http + node:crypto; RSA keys generated per instance).
 * Implements discovery, /authorize (auto-approves the configured user, redirects with code+state), /token (checks
 * client auth, redirect_uri and the PKCE S256 verifier) and /jwks. `tamper` lets tests break one property of the
 * next ID token (nonce, signature, expiry, audience, issuer).
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Tamper = 'nonce' | 'signature' | 'expired' | 'aud' | 'iss' | 'none-alg' | null;

export class FakeOidcProvider {
  issuer = '';
  clientId = 'msn-console';
  clientSecret = 'fake-client-secret';
  user: Record<string, unknown> = { sub: 'idp-user-1', email: 'alice@example.com', email_verified: true, name: 'Alice Example', groups: ['eng'] };
  tamper: Tamper = null;
  tokenRequests: Array<Record<string, string>> = [];
  private readonly kid = `k-${randomBytes(4).toString('hex')}`;
  private readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private readonly rogue = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private readonly codes = new Map<string, { clientId: string; redirectUri: string; nonce: string; challenge: string; method: string }>();
  private server?: Server;

  async start(): Promise<this> {
    this.server = createServer((req, res) => { this.handle(req.method ?? 'GET', req.url ?? '/', req.headers.authorization, req).then(({ status, body, headers }) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body); }).catch((e) => { res.writeHead(500); res.end(String(e)); }); });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  async stop() { await new Promise<void>((r) => this.server?.close(() => r())); }

  private async body(req: NodeJS.ReadableStream): Promise<string> { let s = ''; for await (const c of req) s += c; return s; }

  private async handle(method: string, url: string, authz: string | undefined, req: NodeJS.ReadableStream): Promise<{ status: number; body: string; headers?: Record<string, string> }> {
    const u = new URL(url, this.issuer);
    if (u.pathname === '/.well-known/openid-configuration') {
      return { status: 200, body: JSON.stringify({ issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`, jwks_uri: `${this.issuer}/jwks`, token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'], code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256'] }) };
    }
    if (u.pathname === '/jwks') return { status: 200, body: JSON.stringify({ keys: [{ ...this.keys.publicKey.export({ format: 'jwk' }), kid: this.kid, alg: 'RS256', use: 'sig' }] }) };
    if (u.pathname === '/authorize') {
      const p = Object.fromEntries(u.searchParams);
      if (p.response_type !== 'code' || p.client_id !== this.clientId || p.code_challenge_method !== 'S256' || !p.code_challenge) return { status: 400, body: JSON.stringify({ error: 'invalid_request' }) };
      const code = randomBytes(16).toString('hex');
      this.codes.set(code, { clientId: p.client_id!, redirectUri: p.redirect_uri!, nonce: p.nonce!, challenge: p.code_challenge, method: p.code_challenge_method });
      const loc = new URL(p.redirect_uri!); loc.searchParams.set('code', code); loc.searchParams.set('state', p.state!);
      return { status: 302, body: '', headers: { location: loc.toString() } };
    }
    if (u.pathname === '/token' && method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(await this.body(req)));
      this.tokenRequests.push(form);
      let clientId = form.client_id; let secret = form.client_secret;
      if (authz?.startsWith('Basic ')) { const [i, s] = Buffer.from(authz.slice(6), 'base64').toString().split(':'); clientId = decodeURIComponent(i!); secret = decodeURIComponent(s!); }
      if (clientId !== this.clientId || secret !== this.clientSecret) return { status: 401, body: JSON.stringify({ error: 'invalid_client' }) };
      const c = this.codes.get(form.code ?? '');
      if (!c || form.grant_type !== 'authorization_code') return { status: 400, body: JSON.stringify({ error: 'invalid_grant' }) };
      this.codes.delete(form.code!);
      if (c.redirectUri !== form.redirect_uri) return { status: 400, body: JSON.stringify({ error: 'invalid_grant', error_description: 'redirect_uri' }) };
      const expected = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
      if (expected !== c.challenge) return { status: 400, body: JSON.stringify({ error: 'invalid_grant', error_description: 'pkce' }) };
      return { status: 200, body: JSON.stringify({ access_token: 'at-' + randomBytes(8).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: this.idToken(c.nonce) }) };
    }
    return { status: 404, body: '{}' };
  }

  idToken(nonce: string, over: Record<string, unknown> = {}): string {
    const now = Math.floor(Date.now() / 1000);
    const t = this.tamper; this.tamper = null;
    const claims: Record<string, unknown> = {
      iss: t === 'iss' ? 'https://evil.example.com' : this.issuer, aud: t === 'aud' ? 'another-client' : this.clientId, iat: now - 5,
      exp: t === 'expired' ? now - 3600 : now + 300, nonce: t === 'nonce' ? 'forged-nonce' : nonce, ...this.user, ...over,
    };
    const alg = t === 'none-alg' ? 'none' : 'RS256';
    const h = Buffer.from(JSON.stringify({ alg, kid: this.kid, typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    if (alg === 'none') return `${h}.${p}.`;
    const key: KeyObject = t === 'signature' ? this.rogue.privateKey : this.keys.privateKey;
    return `${h}.${p}.${createSign('RSA-SHA256').update(`${h}.${p}`).sign(key).toString('base64url')}`;
  }

  /** Simulates the browser at the IdP: follow the authorization URL, return code + state from the redirect. */
  async authorize(authorizationUrl: string): Promise<{ code: string; state: string; redirect: string }> {
    const res = await fetch(authorizationUrl, { redirect: 'manual' });
    const loc = res.headers.get('location');
    if (res.status !== 302 || !loc) throw new Error(`authorize failed: ${res.status}`);
    const u = new URL(loc);
    return { code: u.searchParams.get('code')!, state: u.searchParams.get('state')!, redirect: `${u.origin}${u.pathname}` };
  }
}
