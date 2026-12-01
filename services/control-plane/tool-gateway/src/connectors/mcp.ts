/**
 * MCP client connector. Connects ONLY to allowlisted MCP servers (stdio or Streamable HTTP via
 * @modelcontextprotocol/sdk), lists their tools and registers each as a namespaced capability
 * `mcp.<server>.<tool>` in toolset `mcp.<server>` — so every MCP call goes through the normal gateway flow
 * (validation against the server's JSON Schema, Policy TOOL_CALL, governor, breaker, untrusted output envelope).
 * Effects / side-effect class are derived from MCP tool annotations (readOnly / destructive / idempotent / openWorld).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { GatewayError } from '../core/errors.js';
import { fingerprintHash } from '../core/health.js';
import { defineTool } from '../core/registry.js';
import { jsonSchemaInput, type JsonSchema } from '../core/schema.js';
import type { BackendInvocationContext, BackendTrust, Effect, RiskLevel, SideEffectClass, ToolBackend, ToolSpec } from '../core/types.js';
import type { EgressChecker } from '../core/ports.js';

export type McpTransportConfig =
  | { kind: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { kind: 'http'; url: string; headers?: Record<string, string> };

export interface McpServerConfig {
  /** Lower-case identifier, becomes the capability namespace. */
  name: string;
  transport: McpTransportConfig;
  trust?: BackendTrust;
  posture?: number;
  /** Only these MCP tools are exposed (default: all tools the server lists). */
  toolAllowlist?: string[];
  timeoutMs?: number;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; title?: string };
}

const NAME_RE = /^[a-z0-9_]{1,40}$/;
export const sanitizeToolName = (n: string) => n.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || 'tool';
export const mcpCapability = (server: string, tool: string) => `mcp.${server}.${sanitizeToolName(tool)}`;
export const mcpBackendId = (server: string) => `mcp_${server}`;

/** Derive Craft-style effects + side-effect class from MCP annotations (spec defaults: destructive & openWorld = true). */
export function classifyMcpTool(t: McpToolInfo): { effects: Effect[]; sideEffectClass: SideEffectClass; riskLevel: RiskLevel } {
  const a = t.annotations ?? {};
  const effects: Effect[] = ['carries_target_content'];
  if (a.openWorldHint !== false) effects.push('network');
  if (a.readOnlyHint === true) return { effects, sideEffectClass: 'SE0', riskLevel: 'low' };
  effects.push('mutates_target');
  if (a.idempotentHint === true) effects.push('idempotent');
  if (a.destructiveHint === false) return { effects, sideEffectClass: 'SE2', riskLevel: 'medium' };
  effects.push('may_discard');
  return { effects, sideEffectClass: 'SE3', riskLevel: 'high' };
}

/** `ids` overrides the namespace / backend (tenant-registered servers: `mcpt.<server>` served by a per-integration backend). */
export function mcpToolSpec(server: McpServerConfig, t: McpToolInfo, ids?: { namespace: string; backendId: string }): ToolSpec {
  const c = classifyMcpTool(t);
  const cap = ids ? `${ids.namespace}.${sanitizeToolName(t.name)}` : mcpCapability(server.name, t.name);
  return defineTool({
    toolId: cap, capability: cap, version: '1.0.0',
    summaryForAgent: `[MCP ${server.name}] ${(t.description ?? t.annotations?.title ?? t.name).slice(0, 500)}`,
    input: jsonSchemaInput(t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object' }),
    effects: c.effects, sideEffectClass: c.sideEffectClass, riskLevel: c.riskLevel, dataClassification: 'internal',
    backends: [{ id: ids?.backendId ?? mcpBackendId(server.name), trust: server.trust ?? 'medium', posture: server.posture ?? 2 }],
    timeoutMs: server.timeoutMs ?? 30_000,
    retry: c.sideEffectClass === 'SE0' ? { max: 1, on: ['TIMEOUT', 'UPSTREAM_TRANSIENT'] } : { max: 0, on: [] },
    toolset: ids?.namespace ?? `mcp.${server.name}`, owner: `mcp:${server.name}`,
  });
}

/** Map MCP / transport errors into the gateway taxonomy. */
export function classifyMcpError(e: unknown): GatewayError {
  if (e instanceof GatewayError) return e;
  const err = e as { code?: unknown; message?: string; name?: string };
  const msg = String(err?.message ?? e);
  if (err?.name === 'AbortError') return new GatewayError('TIMEOUT', `MCP request aborted: ${msg}`);
  switch (err?.code) {
    case -32001: return new GatewayError('TIMEOUT', msg);
    case -32000: return new GatewayError('UPSTREAM_TRANSIENT', msg);
    case -32601: return new GatewayError('NOT_FOUND', msg);
    case -32602: return new GatewayError('BAD_INPUT', msg);
    case -32042: return new GatewayError('CONSENT_REQUIRED', msg);
    default: break;
  }
  if (/ECONNREFUSED|ECONNRESET|socket|closed|fetch failed/i.test(msg)) return new GatewayError('UPSTREAM_TRANSIENT', msg);
  return new GatewayError('UPSTREAM_BROKEN', msg);
}

export type McpTransportFactory = (cfg: McpServerConfig) => Transport | Promise<Transport>;

export const defaultMcpTransport: McpTransportFactory = (cfg) => {
  const t = cfg.transport;
  if (t.kind === 'stdio') {
    return new StdioClientTransport({ command: t.command, args: t.args ?? [], ...(t.env ? { env: t.env } : {}), ...(t.cwd ? { cwd: t.cwd } : {}), stderr: 'ignore' });
  }
  return new StreamableHTTPClientTransport(new URL(t.url), t.headers ? { requestInit: { headers: t.headers } } : undefined);
};

interface Conn { client: Client; tools: Map<string, McpToolInfo>; serverVersion?: string }

export class McpConnector {
  private readonly servers = new Map<string, McpServerConfig>();
  private readonly conns = new Map<string, Conn>();
  private readonly connecting = new Map<string, Promise<Conn>>();

  constructor(servers: McpServerConfig[], private readonly opts: { transportFactory?: McpTransportFactory; egress?: EgressChecker; clientName?: string } = {}) {
    for (const s of servers) {
      if (!NAME_RE.test(s.name)) throw new Error(`invalid MCP server name '${s.name}' (lower-case [a-z0-9_])`);
      if (this.servers.has(s.name)) throw new Error(`duplicate MCP server '${s.name}'`);
      this.servers.set(s.name, s);
    }
  }

  allowlisted(): string[] { return [...this.servers.keys()]; }
  config(name: string): McpServerConfig | undefined { return this.servers.get(name); }

  /** Connect to an allowlisted server (idempotent). Unknown servers are refused: PERMISSION_DENIED. */
  async connect(name: string): Promise<Conn> {
    const cfg = this.servers.get(name);
    if (!cfg) throw new GatewayError('PERMISSION_DENIED', `MCP server '${name}' is not allowlisted`);
    const existing = this.conns.get(name);
    if (existing) return existing;
    const pending = this.connecting.get(name);
    if (pending) return pending;
    const p = (async () => {
      if (cfg.transport.kind === 'http' && this.opts.egress) {
        const v = await this.opts.egress.check({ method: 'POST', url: cfg.transport.url, resolvedIps: [] });
        if (!v.allowed) throw new GatewayError('POLICY_DENY', `egress to MCP server '${name}' denied: ${v.reason}`);
      }
      const client = new Client({ name: this.opts.clientName ?? 'msn-tool-gateway', version: '0.1.0' });
      const transport = await (this.opts.transportFactory ?? defaultMcpTransport)(cfg);
      try {
        await client.connect(transport, { timeout: cfg.timeoutMs ?? 30_000 });
      } catch (e) {
        throw classifyMcpError(e);
      }
      const conn: Conn = { client, tools: new Map() };
      const v = client.getServerVersion();
      if (v) conn.serverVersion = `${v.name}@${v.version}`;
      client.onclose = () => { this.conns.delete(name); };
      this.conns.set(name, conn);
      return conn;
    })();
    this.connecting.set(name, p);
    try { return await p; } finally { this.connecting.delete(name); }
  }

  async listTools(name: string, signal?: AbortSignal): Promise<McpToolInfo[]> {
    const conn = await this.connect(name);
    const cfg = this.servers.get(name)!;
    const out: McpToolInfo[] = [];
    let cursor: string | undefined;
    try {
      do {
        const r = await conn.client.listTools(cursor ? { cursor } : undefined, { timeout: cfg.timeoutMs ?? 30_000, ...(signal ? { signal } : {}) });
        for (const t of r.tools) out.push({ name: t.name, inputSchema: t.inputSchema as JsonSchema, ...(t.description ? { description: t.description } : {}), ...(t.annotations ? { annotations: t.annotations } : {}) });
        cursor = r.nextCursor;
      } while (cursor);
    } catch (e) {
      throw classifyMcpError(e);
    }
    const allow = cfg.toolAllowlist ? new Set(cfg.toolAllowlist) : undefined;
    const tools = allow ? out.filter((t) => allow.has(t.name)) : out;
    conn.tools = new Map(tools.map((t) => [sanitizeToolName(t.name), t]));
    return tools;
  }

  async callTool(name: string, tool: string, args: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown[]> {
    const conn = await this.connect(name);
    let r;
    try {
      r = await conn.client.callTool({ name: tool, arguments: args }, undefined, { ...(opts.signal ? { signal: opts.signal } : {}), timeout: opts.timeoutMs ?? this.servers.get(name)?.timeoutMs ?? 30_000 });
    } catch (e) {
      throw classifyMcpError(e);
    }
    const content = (r.content ?? []) as { type: string; text?: string; mimeType?: string; data?: string; resource?: { uri?: string; text?: string; mimeType?: string } }[];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n');
    if (r.isError) throw new GatewayError('BAD_INPUT', `MCP tool ${name}/${tool} reported an error: ${text.slice(0, 500)}`);
    const items: unknown[] = content.map((c) => {
      if (c.type === 'text') return { type: 'text', text: c.text ?? '' };
      if (c.type === 'image' || c.type === 'audio') return { type: c.type, mimeType: c.mimeType, bytes: Math.floor(((c.data ?? '').length * 3) / 4) };
      if (c.type === 'resource') return { type: 'resource', uri: c.resource?.uri, mimeType: c.resource?.mimeType, text: c.resource?.text };
      return { type: c.type };
    });
    if (r.structuredContent && typeof r.structuredContent === 'object') items.unshift({ type: 'structured', data: r.structuredContent });
    return items;
  }

  /** The ToolBackend serving every MCP tool of one server. */
  backend(name: string): ToolBackend {
    const cfg = this.servers.get(name);
    if (!cfg) throw new GatewayError('PERMISSION_DENIED', `MCP server '${name}' is not allowlisted`);
    const self = this;
    return {
      id: mcpBackendId(name),
      async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext) {
        const conn = await self.connect(name);
        const short = ctx.toolId.slice(`mcp.${name}.`.length);
        const info = conn.tools.get(short);
        if (!info) throw new GatewayError('NOT_FOUND', `MCP tool '${short}' is not exposed by server '${name}'`);
        return self.callTool(name, info.name, args, { signal: ctx.signal, timeoutMs: ctx.timeoutMs });
      },
      async liveTest() { return self.listTools(name); },
      fingerprint() {
        const v = self.conns.get(name)?.serverVersion ?? 'unconnected';
        return `${mcpBackendId(name)}@${fingerprintHash(cfg.transport.kind === 'http' ? cfg.transport.url : cfg.transport.command, v)}`;
      },
      async close() { await self.disconnect(name); },
    };
  }

  /** Discover tools of an allowlisted server and return their ToolSpecs (registration is done by the caller). */
  async discover(name: string): Promise<ToolSpec[]> {
    const cfg = this.servers.get(name);
    if (!cfg) throw new GatewayError('PERMISSION_DENIED', `MCP server '${name}' is not allowlisted`);
    const tools = await this.listTools(name);
    return tools.map((t) => mcpToolSpec(cfg, t));
  }

  async disconnect(name: string): Promise<void> {
    const c = this.conns.get(name);
    this.conns.delete(name);
    if (c) await c.client.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> { for (const n of [...this.conns.keys()]) await this.disconnect(n); }
}
