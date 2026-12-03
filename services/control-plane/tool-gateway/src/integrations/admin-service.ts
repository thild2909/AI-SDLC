/**
 * msn.tools.v1.IntegrationAdmin: live "test connection" probes of registry integrations with the existing connectors
 * (read-only calls; Slack is probed with an empty payload that Slack rejects without posting), and registry cache
 * invalidation. Outcomes never contain secret material (secrets are scrubbed from every detail string).
 */
import * as grpc from '@grpc/grpc-js';
import { errorCodeToProto } from '../clients/enums.js';
import { loadProto } from '../clients/proto.js';
import { bearerMatches } from '../grpc/auth.js';
import { classifyError, GatewayError, type ErrorCode } from '../core/errors.js';
import { GitHubAppAuth } from '../connectors/github/app-auth.js';
import type { HttpClient } from '../connectors/http.js';
import { JiraBackend } from '../connectors/jira.js';
import { McpConnector, type McpTransportFactory } from '../connectors/mcp.js';
import { assertPublicHost, entryUrls, githubAppConfig, jiraConfig, linkedApp, mcpConfig } from './connectors.js';
import type { IntegrationRegistry, RegistryEntry } from './registry.js';

export interface ProbeResult { ok: boolean; detail: string; latencyMs: number; checkedAt: string; probe: string; itemCount: number; code?: ErrorCode }

export interface IntegrationAdminDeps {
  registry: IntegrationRegistry; http: HttpClient; allowPrivateHosts: boolean; timeoutMs?: number;
  mcpTransportFactory?: McpTransportFactory; now?: () => number;
}

const scrub = (text: string, secrets: Array<string | undefined>) => secrets.filter((x): x is string => !!x && x.length >= 4).reduce((t, x) => t.split(x).join('[redacted]'), text);

export class IntegrationAdminService {
  private readonly now: () => number;
  constructor(private readonly d: IntegrationAdminDeps) { this.now = d.now ?? Date.now; }

  invalidate(tenantId?: string): number { return this.d.registry.invalidate(tenantId); }

  async testConnection(tenantId: string, integrationId: string): Promise<ProbeResult> {
    this.d.registry.invalidate(tenantId); // always probe the current config
    const all = await this.d.registry.entries(tenantId);
    const e = all.find((x) => x.integrationId === integrationId);
    if (!e) throw new GatewayError('NOT_FOUND', `integration ${integrationId} not found for this tenant`);
    const start = this.now();
    const signal = AbortSignal.timeout(this.d.timeoutMs ?? 15_000);
    let probe = e.kind;
    const secrets = [e.secret, ...all.map((x) => x.secret)];
    try {
      if (e.secretError) throw new GatewayError('PERMISSION_DENIED', e.secretError);
      for (const u of entryUrls(e.kind === 'github_actions' ? linkedApp(e, all) : e)) await assertPublicHost(u, this.d.allowPrivateHosts);
      const r = await this.probe(e, all, signal, (p) => { probe = p as typeof probe; });
      return { ok: r.count > 0, detail: scrub(r.detail, secrets), latencyMs: this.now() - start, checkedAt: new Date().toISOString(), probe, itemCount: r.count, ...(r.count > 0 ? {} : { code: 'UPSTREAM_BROKEN' as ErrorCode }) };
    } catch (err) {
      const g = classifyError(err);
      return { ok: false, detail: scrub(g.message, secrets).slice(0, 500), latencyMs: this.now() - start, checkedAt: new Date().toISOString(), probe, itemCount: 0, code: g.code };
    }
  }

  private async probe(e: RegistryEntry, all: RegistryEntry[], signal: AbortSignal, setProbe: (p: string) => void): Promise<{ count: number; detail: string }> {
    switch (e.kind) {
      case 'jira': {
        setProbe('GET /rest/api/3/myself');
        const items = await new JiraBackend(jiraConfig(e), this.d.http).liveTest();
        const me = items[0] as { displayName?: string } | undefined;
        return { count: items.length, detail: me ? `authenticated as ${me.displayName ?? 'unknown user'}` : 'no account returned' };
      }
      case 'github_app': {
        setProbe('GET /app');
        const auth = new GitHubAppAuth(githubAppConfig(e), this.d.http);
        const app = await auth.app(signal);
        if (typeof e.config.installationId === 'number') {
          setProbe('GET /app + POST /app/installations/{id}/access_tokens');
          await auth.installationToken('probe/probe', signal);
          return { count: 1, detail: `GitHub App ${app.slug} (id ${app.id}); installation ${e.config.installationId} token issued` };
        }
        return { count: app?.id ? 1 : 0, detail: `GitHub App ${app?.slug ?? '?'} (id ${app?.id ?? '?'})` };
      }
      case 'github_actions': {
        const repo = String(e.config.repository);
        setProbe(`GET /repos/${repo}/actions/workflows`);
        const auth = new GitHubAppAuth(githubAppConfig(linkedApp(e, all)), this.d.http);
        const token = await auth.installationToken(repo, signal);
        const r = await this.d.http.json<{ total_count?: number }>(`${auth.apiBase}/repos/${repo}/actions/workflows?per_page=1`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' }, signal, skipEgress: true });
        return { count: 1, detail: `${r?.total_count ?? 0} workflow(s) visible in ${repo}` };
      }
      case 'gitlab': {
        const base = String(e.config.baseUrl ?? 'https://gitlab.com').replace(/\/+$/, '');
        setProbe('GET /api/v4/user');
        if (!e.secret) throw new GatewayError('PERMISSION_DENIED', 'GitLab access token missing');
        const headers = { 'private-token': e.secret };
        const u = await this.d.http.json<{ id?: number; username?: string }>(`${base}/api/v4/user`, { headers, signal, skipEgress: true });
        let detail = `authenticated as @${u?.username ?? '?'}`;
        if (typeof e.config.projectPath === 'string' && e.config.projectPath) {
          setProbe('GET /api/v4/user + GET /api/v4/projects/{path}');
          const p = await this.d.http.json<{ path_with_namespace?: string }>(`${base}/api/v4/projects/${encodeURIComponent(e.config.projectPath)}`, { headers, signal, skipEgress: true });
          detail += `; project ${p?.path_with_namespace ?? e.config.projectPath} reachable`;
        }
        return { count: u?.id ? 1 : 0, detail };
      }
      case 'slack_webhook': {
        setProbe('POST <webhook> (empty payload, nothing is posted)');
        if (!e.secret) throw new GatewayError('PERMISSION_DENIED', 'Slack webhook URL missing');
        const res = await this.d.http.request(e.secret, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal, skipEgress: true });
        const text = (await res.text()).slice(0, 200);
        // a live webhook rejects an empty message with 400 no_text / invalid_payload; a dead one answers 403/404/410
        if (res.status === 400 && /no_text|invalid_payload|missing_text/i.test(text)) return { count: 1, detail: 'webhook is live (Slack rejected the empty test payload as expected)' };
        if ([403, 404, 410].includes(res.status)) throw new GatewayError('PERMISSION_DENIED', `webhook rejected (${res.status} ${text})`);
        throw new GatewayError('UPSTREAM_BROKEN', `unexpected Slack response ${res.status} ${text}`);
      }
      case 'mcp_server': {
        const cfg = mcpConfig(e);
        setProbe('MCP initialize + tools/list');
        const mcp = new McpConnector([cfg], this.d.mcpTransportFactory ? { transportFactory: this.d.mcpTransportFactory } : {});
        try {
          const tools = await mcp.listTools(cfg.name, signal);
          return { count: Math.max(1, tools.length), detail: `${tools.length} tool(s): ${tools.slice(0, 8).map((t) => t.name).join(', ')}${tools.length > 8 ? ', …' : ''}` };
        } finally { await mcp.closeAll(); }
      }
      default: throw new GatewayError('BAD_INPUT', `unknown integration kind ${String((e as RegistryEntry).kind)}`);
    }
  }
}

// ------------------------------------------------------------------ gRPC binding
interface Scope { tenant_id?: string }
export const INTEGRATIONS_PROTO = 'msn/tools/v1/integrations.proto';

export function addIntegrationAdminService(server: grpc.Server, svc: IntegrationAdminService, token?: string): void {
  const pkg = loadProto(INTEGRATIONS_PROTO) as unknown as { msn: { tools: { v1: { IntegrationAdmin: grpc.ServiceClientConstructor } } } };
  const fail = (cb: grpc.sendUnaryData<unknown>, code: grpc.status, msg: string) => cb({ code, details: msg, name: 'Error', message: msg, metadata: new grpc.Metadata() } as grpc.ServiceError, null);
  const denied = (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
    if (!token || bearerMatches(call.metadata, token)) return false;
    fail(cb, grpc.status.UNAUTHENTICATED, 'missing or invalid gRPC bearer token');
    return true;
  };
  server.addService(pkg.msn.tools.v1.IntegrationAdmin.service, {
    TestConnection: (call: grpc.ServerUnaryCall<{ scope?: Scope; integration_id: string }, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      if (denied(call, cb)) return;
      const tenant = call.request.scope?.tenant_id;
      if (!tenant || !call.request.integration_id) { fail(cb, grpc.status.INVALID_ARGUMENT, 'scope.tenant_id and integration_id are required'); return; }
      svc.testConnection(tenant, call.request.integration_id).then(
        (r) => cb(null, { ok: r.ok, detail: r.detail, latency_ms: r.latencyMs, checked_at: r.checkedAt, probe: r.probe, item_count: r.itemCount, code: r.code ? errorCodeToProto(r.code) : 'ERROR_CODE_UNSPECIFIED' }),
        (e: unknown) => fail(cb, e instanceof GatewayError && e.code === 'NOT_FOUND' ? grpc.status.NOT_FOUND : grpc.status.INTERNAL, (e as Error).message),
      );
    },
    InvalidateRegistry: (call: grpc.ServerUnaryCall<{ scope?: Scope }, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      if (denied(call, cb)) return;
      cb(null, { dropped: svc.invalidate(call.request.scope?.tenant_id || undefined) });
    },
  });
}
