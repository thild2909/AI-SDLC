/**
 * GitHub App authentication (docs/03 §12.4: "App, never a personal PAT").
 *  - App JWT: RS256 over {iat: now-60, exp: now+540, iss: appId}, signed with node:crypto.
 *  - Installation access tokens: POST /app/installations/{id}/access_tokens, cached until 5 min before expiry.
 *  - Installation lookup per repo: GET /repos/{owner}/{repo}/installation (cached), unless a fixed id is configured.
 */
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { systemClock, type Clock } from '../../core/clock.js';
import { GatewayError } from '../../core/errors.js';
import type { HttpClient } from '../http.js';

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

export function signAppJwt(appId: string, privateKey: KeyObject | string, nowSec: number): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = { iat: nowSec - 60, exp: nowSec + 540, iss: appId };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = typeof privateKey === 'string' ? createPrivateKey(privateKey) : privateKey;
  const sig = createSign('RSA-SHA256').update(input).end().sign(key);
  return `${input}.${b64url(sig)}`;
}

export interface GitHubAppConfig {
  appId: string;
  /** PEM (PKCS#1 or PKCS#8). Literal "\n" sequences are accepted (env vars). */
  privateKeyPem: string;
  apiBase?: string;
  /** Fixed installation id (skips per-repo lookup). */
  installationId?: number;
}

interface CachedToken { token: string; expiresAt: number }

export class GitHubAppAuth {
  readonly apiBase: string;
  private readonly key: KeyObject;
  private tokens = new Map<number, CachedToken>();
  private installations = new Map<string, number>();
  private jwtCache: { jwt: string; until: number } | undefined;

  constructor(readonly config: GitHubAppConfig, private readonly http: HttpClient, private readonly clock: Clock = systemClock) {
    this.apiBase = (config.apiBase ?? 'https://api.github.com').replace(/\/+$/, '');
    try {
      this.key = createPrivateKey(config.privateKeyPem.replace(/\\n/g, '\n'));
    } catch (e) {
      throw new Error(`invalid GitHub App private key: ${(e as Error).message}`);
    }
  }

  appJwt(): string {
    const nowMs = this.clock.now().getTime();
    if (this.jwtCache && this.jwtCache.until > nowMs) return this.jwtCache.jwt;
    const jwt = signAppJwt(this.config.appId, this.key, Math.floor(nowMs / 1000));
    this.jwtCache = { jwt, until: nowMs + 8 * 60_000 };
    return jwt;
  }

  private appHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.appJwt()}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  }

  async installationFor(repo: string, signal?: AbortSignal): Promise<number> {
    if (this.config.installationId) return this.config.installationId;
    const cached = this.installations.get(repo.toLowerCase());
    if (cached) return cached;
    const r = await this.http.json<{ id: number }>(`${this.apiBase}/repos/${repo}/installation`, { headers: this.appHeaders(), ...(signal ? { signal } : {}) },
      (res) => (res.status === 404 ? new GatewayError('PERMISSION_DENIED', `GitHub App is not installed on ${repo}`) : undefined));
    if (!r || typeof r.id !== 'number') throw new GatewayError('UPSTREAM_BROKEN', 'installation lookup returned no id');
    this.installations.set(repo.toLowerCase(), r.id);
    return r.id;
  }

  /** Installation access token for the repo's installation (cached until 5 min before expiry). */
  async installationToken(repo: string, signal?: AbortSignal): Promise<string> {
    const id = await this.installationFor(repo, signal);
    const now = this.clock.now().getTime();
    const c = this.tokens.get(id);
    if (c && c.expiresAt - 5 * 60_000 > now) return c.token;
    const r = await this.http.json<{ token: string; expires_at: string }>(`${this.apiBase}/app/installations/${id}/access_tokens`, {
      method: 'POST', headers: this.appHeaders(), ...(signal ? { signal } : {}),
    });
    if (!r?.token) throw new GatewayError('UPSTREAM_BROKEN', 'installation token response without token');
    const expiresAt = r.expires_at ? new Date(r.expires_at).getTime() : now + 60 * 60_000;
    this.tokens.set(id, { token: r.token, expiresAt });
    return r.token;
  }

  /** Live probe: GET /app with the App JWT. */
  async app(signal?: AbortSignal): Promise<{ id: number; slug: string }> {
    return this.http.json(`${this.apiBase}/app`, { headers: this.appHeaders(), ...(signal ? { signal } : {}) });
  }
}
