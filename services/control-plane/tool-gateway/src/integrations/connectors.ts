/**
 * Registry entries → existing connectors, and per-tenant routing of the built-in backends.
 * `TenantRoutedBackend` keeps the backend id the catalog knows (`jira`, `github_app`, `github_actions`) and, per call,
 * delegates to a connector built from the caller tenant's ENABLED registry entry; without one it falls back to the
 * env-configured connector (unchanged behaviour), and without either it refuses with PERMISSION_DENIED (no fallback).
 * Hosts configured by tenant admins must resolve to public addresses outside local/dev/test (SSRF guard).
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { GatewayError } from '../core/errors.js';
import type { BackendInvocationContext, ToolBackend } from '../core/types.js';
import { GitHubAppAuth } from '../connectors/github/app-auth.js';
import { githubAppBackend, GITHUB_CI_OPS, GITHUB_REPO_OPS } from '../connectors/github/backends.js';
import { AppHttpTransport } from '../connectors/github/transport.js';
import type { HttpClient } from '../connectors/http.js';
import { JiraBackend, type JiraConfig } from '../connectors/jira.js';
import type { McpServerConfig } from '../connectors/mcp.js';
import type { IntegrationKind, IntegrationRegistry, RegistryEntry } from './registry.js';

const s = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export function jiraConfig(e: RegistryEntry): JiraConfig {
  const baseUrl = s(e.config.baseUrl);
  if (!baseUrl || !e.secret) throw new GatewayError('PERMISSION_DENIED', `integration ${e.name} is missing its base URL or API token`);
  return e.config.authKind === 'bearer' ? { baseUrl, bearerToken: e.secret } : { baseUrl, email: s(e.config.email) ?? '', apiToken: e.secret };
}
export function githubAppConfig(e: RegistryEntry) {
  const appId = s(e.config.appId);
  if (!appId || !e.secret) throw new GatewayError('PERMISSION_DENIED', `integration ${e.name} is missing its app id or private key`);
  return { appId, privateKeyPem: e.secret, apiBase: s(e.config.apiBaseUrl) ?? 'https://api.github.com', ...(typeof e.config.installationId === 'number' ? { installationId: e.config.installationId } : {}) };
}
/**
 * Headers that carry an MCP server's secret. Default `Authorization: Bearer <secret>`; `config.authHeader` names a
 * vendor header that takes the raw secret instead. Figma personal access tokens (`figd_…`) are refused as a Bearer
 * token by mcp.figma.com ("must be passed via X-Figma-Token"), so they go there automatically.
 */
export function mcpAuthHeaders(secret: string | null | undefined, authHeader?: string): Record<string, string> | undefined {
  if (!secret) return undefined;
  const h = (authHeader ?? (secret.startsWith('figd_') ? 'x-figma-token' : 'authorization')).toLowerCase();
  if (!/^(authorization|x-[a-z0-9-]{1,60})$/.test(h)) throw new GatewayError('BAD_INPUT', `invalid authHeader ${authHeader}`);
  return h === 'authorization' ? { authorization: /^(bearer|basic)\s/i.test(secret) ? secret : `Bearer ${secret}` } : { [h]: secret };
}

export function mcpConfig(e: RegistryEntry): McpServerConfig {
  const name = s(e.config.serverName); const url = s(e.config.url);
  if (!name || !url) throw new GatewayError('BAD_INPUT', `integration ${e.name} has no serverName/url`);
  return {
    name, transport: { kind: 'http', url, ...(e.secret ? { headers: mcpAuthHeaders(e.secret, s(e.config.authHeader))! } : {}) },
    trust: (s(e.config.trust) as McpServerConfig['trust']) ?? 'low',
    ...(Array.isArray(e.config.toolAllowlist) ? { toolAllowlist: e.config.toolAllowlist as string[] } : {}),
    ...(typeof e.config.timeoutMs === 'number' ? { timeoutMs: e.config.timeoutMs } : {}),
  };
}
/** The GitHub App entry a github_actions entry points at. */
export function linkedApp(e: RegistryEntry, all: RegistryEntry[]): RegistryEntry {
  const app = all.find((x) => x.integrationId === e.config.githubAppIntegrationId && x.kind === 'github_app');
  if (!app) throw new GatewayError('PERMISSION_DENIED', `integration ${e.name}: linked GitHub App integration not found`);
  return app;
}

// ------------------------------------------------------------------ SSRF guard
const PRIVATE_V4 = [/^10\./, /^127\./, /^169\.254\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];
export const isPrivateAddress = (ip: string) => (isIP(ip) === 6 ? /^(::1|::|f[cd]|fe80|::ffff:(10\.|127\.|169\.254\.|192\.168\.))/i.test(ip) : PRIVATE_V4.some((r) => r.test(ip)));

export async function assertPublicHost(url: string, allowPrivate: boolean, resolve: (h: string) => Promise<string[]> = async (h) => (await lookup(h, { all: true })).map((a) => a.address)): Promise<void> {
  if (allowPrivate) return;
  let u: URL;
  try { u = new URL(url); } catch { throw new GatewayError('BAD_INPUT', 'invalid integration URL'); }
  if (u.protocol !== 'https:') throw new GatewayError('POLICY_DENY', 'integration URLs must use https');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [host] : await resolve(host).catch(() => { throw new GatewayError('UPSTREAM_TRANSIENT', `cannot resolve ${host}`); });
  if (ips.some(isPrivateAddress)) throw new GatewayError('POLICY_DENY', `integration host ${host} resolves to a private address`);
}

export function entryUrls(e: RegistryEntry): string[] {
  return ['baseUrl', 'apiBaseUrl', 'url'].map((k) => s(e.config[k])).filter((x): x is string => !!x);
}

// ------------------------------------------------------------------ per-tenant routing
type RoutedKind = Extract<IntegrationKind, 'jira' | 'github_app' | 'github_actions'>;

export function buildBackend(id: string, kind: RoutedKind, e: RegistryEntry, all: RegistryEntry[], http: HttpClient): ToolBackend {
  if (kind === 'jira') return new JiraBackend(jiraConfig(e), http);
  const app = kind === 'github_actions' ? linkedApp(e, all) : e;
  const auth = new GitHubAppAuth(githubAppConfig(app), http);
  return githubAppBackend(id, auth, new AppHttpTransport(auth, http), kind === 'github_actions' ? GITHUB_CI_OPS : GITHUB_REPO_OPS);
}

export class TenantRoutedBackend implements ToolBackend {
  private readonly built = new Map<string, { key: string; backend: ToolBackend }>();
  readonly liveTest?: () => Promise<unknown[]>;
  constructor(readonly id: string, private readonly kind: RoutedKind, private readonly registry: IntegrationRegistry, private readonly http: HttpClient,
    private readonly fallback?: ToolBackend, private readonly allowPrivate = false) {
    // health checks keep probing the env-configured connector; registry connectors are probed via TestConnection
    if (fallback?.liveTest) this.liveTest = () => fallback.liveTest!();
  }

  fingerprint(): string { return this.fallback?.fingerprint?.() ?? `${this.id}@registry`; }
  breakerScope(args: Record<string, unknown>) { return this.fallback?.breakerScope?.(args); }

  async resolve(tenantId: string): Promise<ToolBackend | undefined> {
    const all = await this.registry.entries(tenantId);
    const e = all.find((x) => x.kind === this.kind && x.enabled);
    if (!e) return this.fallback;
    const app = this.kind === 'github_actions' ? all.find((x) => x.integrationId === e.config.githubAppIntegrationId) : undefined;
    const key = `${e.integrationId}@${e.version}${app ? `+${app.integrationId}@${app.version}` : ''}`;
    const hit = this.built.get(tenantId);
    if (hit?.key === key) return hit.backend;
    for (const u of entryUrls(app ?? e)) await assertPublicHost(u, this.allowPrivate);
    const backend = buildBackend(this.id, this.kind, e, all, this.http);
    this.built.set(tenantId, { key, backend });
    return backend;
  }

  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    const b = await this.resolve(ctx.tenantId);
    if (!b) throw new GatewayError('PERMISSION_DENIED', `no enabled ${this.kind} integration for this tenant (configure it in Administration → Integrations)`);
    return b.invoke(args, ctx);
  }

  async close() { await this.fallback?.close?.(); }
}
