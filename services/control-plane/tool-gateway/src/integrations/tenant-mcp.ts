/**
 * Tenant MCP servers as live agent tools. Every ENABLED `mcp_server` integration of a tenant (Administration →
 * Integrations, or imported from a plugin marketplace on the console Plugins page) is connected over Streamable HTTP,
 * its tools are discovered and exposed to that tenant only as `mcpt.<serverName>.<tool>` (toolset `mcpt.<serverName>`).
 *
 * Calls go through the normal gateway pipeline (policy PDP, governor, idempotency, injection scan, invocation record):
 * the backend id is `mcp_<integrationId>`, so `tools.invocations.backend` attributes usage to the integration (the
 * platform's connector directory counts it for "Most used"). Tool specs are rebuilt when the integration's version
 * changes (config / secret / enable), and a failed discovery is retried after `retryMs`.
 */
import { GatewayError } from '../core/errors.js';
import type { ToolGateway } from '../core/gateway.js';
import type { BackendInvocationContext, ToolBackend, ToolSpec } from '../core/types.js';
import { McpConnector, mcpToolSpec, sanitizeToolName, type McpToolInfo, type McpTransportFactory } from '../connectors/mcp.js';
import { assertPublicHost, mcpConfig } from './connectors.js';
import type { IntegrationRegistry, RegistryEntry } from './registry.js';

export const TENANT_MCP_NAMESPACE = 'mcpt';
export const tenantMcpBackendId = (integrationId: string) => `mcp_${integrationId.toLowerCase()}`;

interface Built { key: string; specs: ToolSpec[]; at: number; error?: string; close: () => Promise<void> }

export interface TenantMcpOptions {
  transportFactory?: McpTransportFactory | undefined;
  allowPrivate?: boolean;
  /** Retry a failed discovery after this long (ms). Default 60 s. */
  retryMs?: number;
  /** Max servers per tenant that are connected (the rest are reported as skipped). Default 20. */
  maxServers?: number;
  now?: () => number;
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
}

export class TenantMcpTools {
  private readonly built = new Map<string, Map<string, Built>>();
  private readonly building = new Map<string, Promise<ToolSpec[]>>();

  constructor(private readonly registry: IntegrationRegistry, private readonly gateway: ToolGateway, private readonly o: TenantMcpOptions = {}) {}

  private now() { return (this.o.now ?? Date.now)(); }

  /** The tenant's MCP tools (connecting / re-discovering what changed). Concurrent callers share one refresh. */
  tools(tenantId: string): Promise<ToolSpec[]> {
    const pending = this.building.get(tenantId);
    if (pending) return pending;
    const p = this.refresh(tenantId).finally(() => this.building.delete(tenantId));
    this.building.set(tenantId, p);
    return p;
  }

  /** Per-server state for diagnostics (console / health). */
  status(tenantId: string): { integrationId: string; tools: number; error?: string }[] {
    return [...(this.built.get(tenantId) ?? new Map<string, Built>()).entries()].map(([integrationId, b]) => ({ integrationId, tools: b.specs.length, ...(b.error ? { error: b.error } : {}) }));
  }

  private async refresh(tenantId: string): Promise<ToolSpec[]> {
    const entries = (await this.registry.entries(tenantId)).filter((e) => e.kind === 'mcp_server' && e.enabled).slice(0, this.o.maxServers ?? 20);
    const cur = this.built.get(tenantId) ?? new Map<string, Built>();
    const next = new Map<string, Built>();
    const retry = this.o.retryMs ?? 60_000;
    for (const e of entries) {
      const key = `${e.integrationId}@${e.version}`;
      let b = cur.get(e.integrationId);
      if (!b || b.key !== key || (b.error && this.now() - b.at > retry)) {
        if (b) await this.drop(e.integrationId, b);
        b = await this.build(e, key);
      }
      next.set(e.integrationId, b);
    }
    for (const [id, b] of cur) if (!next.has(id)) await this.drop(id, b);
    this.built.set(tenantId, next);
    // a server name used twice in one tenant would collide: the first (by kind, name order) wins
    const seen = new Set<string>();
    const out: ToolSpec[] = [];
    for (const b of next.values()) for (const s of b.specs) if (!seen.has(s.toolId)) { seen.add(s.toolId); out.push(s); }
    return out;
  }

  private async drop(integrationId: string, b: Built) {
    this.gateway.unregisterBackend(tenantMcpBackendId(integrationId));
    await b.close().catch(() => undefined);
  }

  private async build(e: RegistryEntry, key: string): Promise<Built> {
    const at = this.now();
    let cfg;
    try { cfg = mcpConfig(e); } catch (err) { return { key, specs: [], at, error: (err as Error).message, close: async () => undefined }; }
    const connector = new McpConnector([cfg], this.o.transportFactory ? { transportFactory: this.o.transportFactory } : {});
    const close = () => connector.closeAll();
    const backendId = tenantMcpBackendId(e.integrationId);
    const namespace = `${TENANT_MCP_NAMESPACE}.${cfg.name}`;
    try {
      if (cfg.transport.kind === 'http') await assertPublicHost(cfg.transport.url, this.o.allowPrivate ?? false);
      const tools = await connector.listTools(cfg.name);
      const byName = new Map<string, McpToolInfo>(tools.map((t) => [sanitizeToolName(t.name), t]));
      const backend: ToolBackend = {
        id: backendId,
        async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext) {
          if (ctx.tenantId !== e.tenantId) throw new GatewayError('PERMISSION_DENIED', 'MCP server belongs to another tenant');
          const info = byName.get(ctx.toolId.slice(namespace.length + 1));
          if (!info) throw new GatewayError('NOT_FOUND', `MCP tool '${ctx.toolId}' is not exposed by '${cfg.name}'`);
          return connector.callTool(cfg.name, info.name, args, { signal: ctx.signal, timeoutMs: ctx.timeoutMs });
        },
        fingerprint: () => `${backendId}@${e.version}`,
        close,
      };
      this.gateway.unregisterBackend(backendId);
      this.gateway.registerBackend(backend);
      return { key, at, close, specs: tools.map((t) => mcpToolSpec(cfg, t, { namespace, backendId })) };
    } catch (err) {
      this.o.warn?.('tenant MCP discovery failed', { integrationId: e.integrationId, err: (err as Error).message });
      await close().catch(() => undefined);
      return { key, specs: [], at, error: (err as Error).message, close: async () => undefined };
    }
  }

  async closeAll(): Promise<void> {
    for (const [, servers] of this.built) for (const [id, b] of servers) await this.drop(id, b);
    this.built.clear();
  }
}
