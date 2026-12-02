/**
 * Outbound clients of the Context & Models module (interfaces + real implementations; tests inject fakes):
 * - ContextInspectionAi — msn.ai.v1.ContextInspectionService (Python): Preview / ValidateTemplate;
 * - ModelGatewayAdmin   — Model Gateway admin HTTP API (service token): deployments, routing, usage summary;
 * - ToolCatalog         — msn.tools.v1.ToolGateway/Catalog with `include_health` (tool registry + MCP servers).
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { PlatformError } from '../common/errors.js';
import { jsonToStruct, structToJson, type ProtoStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';
import { bearerClientOptions } from '../grpc/bearer.js';

// ------------------------------------------------------------------ config (module-local, typed from env)
const int = (d: number) => z.coerce.number().int().positive().default(d);
export const ContextModelsEnv = z.object({
  MSN_ENV: z.string().default('local'),
  MSN_CONTEXT_AI_ADDR: z.string().default('localhost:50051'),
  MSN_CONTEXT_AI_DEADLINE_MS: int(20_000),
  MSN_MODEL_GATEWAY_URL: z.string().url().default('http://localhost:4000'),
  /** Service token for the gateway admin API; local/dev/test default to the gateway's dev token. */
  MSN_MODEL_GATEWAY_TOKEN: z.string().optional(),
  MSN_MODEL_GATEWAY_TIMEOUT_MS: int(10_000),
  MSN_TOOL_GATEWAY_ADDR: z.string().default('localhost:50081'),
  MSN_TOOL_GATEWAY_DEADLINE_MS: int(10_000),
  /** Repo `data/` directory (default templates); default: walk up from this file. */
  MSN_DATA_DIR: z.string().optional(),
});
export type ContextModelsConfig = z.infer<typeof ContextModelsEnv> & { gatewayToken: string };
export function loadContextModelsConfig(env: Record<string, string | undefined> = process.env): ContextModelsConfig {
  const c = ContextModelsEnv.parse(env);
  const local = ['local', 'dev', 'test'].includes(c.MSN_ENV);
  if (!c.MSN_MODEL_GATEWAY_TOKEN && !local) throw new Error('MSN_MODEL_GATEWAY_TOKEN is required outside local/dev/test');
  return { ...c, gatewayToken: c.MSN_MODEL_GATEWAY_TOKEN ?? 'dev-token' };
}

const GRPC_TO_CODE: Partial<Record<number, ConstructorParameters<typeof PlatformError>[0]>> = {
  [grpc.status.INVALID_ARGUMENT]: 'BAD_INPUT', [grpc.status.NOT_FOUND]: 'NOT_FOUND', [grpc.status.PERMISSION_DENIED]: 'PERMISSION_DENIED',
  [grpc.status.DEADLINE_EXCEEDED]: 'TIMEOUT', [grpc.status.UNAVAILABLE]: 'UPSTREAM_TRANSIENT', [grpc.status.RESOURCE_EXHAUSTED]: 'BUDGET_EXHAUSTED',
  [grpc.status.FAILED_PRECONDITION]: 'BAD_INPUT', [grpc.status.UNIMPLEMENTED]: 'UPSTREAM_BROKEN',
};
export function upstreamError(who: string, e: unknown): PlatformError {
  if (e instanceof PlatformError) return e;
  const g = e as Partial<grpc.ServiceError>;
  if (typeof g?.code === 'number') return new PlatformError(GRPC_TO_CODE[g.code] ?? 'UPSTREAM_BROKEN', `${who}: ${g.details || g.message || 'error'}`, 'UPSTREAM');
  return new PlatformError('UPSTREAM_TRANSIENT', `${who}: ${e instanceof Error ? e.message : String(e)}`, 'UPSTREAM');
}

function loadService(protoDir: string, files: string[], service: string) {
  for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
  const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
  return serviceCtor(grpc.loadPackageDefinition(def), service);
}

// ------------------------------------------------------------------ AI: context inspection
/** TaskContract in proto-loader JSON form (camelCase, enums as strings). */
export interface TaskContractJson {
  taskId: string; workItemId?: string; scope: { tenantId: string; projectId?: string; principal?: string; role?: string };
  role: string; goal: string; acceptance: Array<{ acId: string; statement: string }>; nonGoals?: string[];
  protectedPaths?: string[]; ownershipPaths?: string[]; forbiddenActions?: string[]; riskTier?: string;
  memoryProfile?: string; contextProfile?: string; contractHash?: string; budget?: { tokens?: number };
}
export interface PreviewRequest { contract: TaskContractJson; taskType?: string; draft?: Record<string, unknown>; tokenBudget?: number; persist: boolean; requestedBy: string; touchedPaths?: string[] }
export interface PreviewResult { manifest: Record<string, unknown>; package: { packageId: string; digest: string; tokens: number; slots: Array<{ name: string; tokens: number; sourceRefs: string[] }> } }
export interface ContextInspectionAi {
  preview(r: PreviewRequest): Promise<PreviewResult>;
  validateTemplate(doc: Record<string, unknown>): Promise<{ ok: boolean; errors: string[] }>;
  close?(): void;
}

export class GrpcContextInspectionClient implements ContextInspectionAi {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 20_000, credentials = grpc.credentials.createInsecure()) {
    const Ctor = loadService(protoDir, ['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto', 'msn/ai/v1/context_inspection.proto'], 'msn.ai.v1.ContextInspectionService');
    this.client = new Ctor(addr, credentials);
  }
  async preview(r: PreviewRequest): Promise<PreviewResult> {
    try {
      const out = await unary<object, { manifest?: ProtoStruct; package?: { packageId: string; digest: string; tokens: number; slots?: Array<{ name: string; tokens: number; sourceRefs?: string[] }> } }>(
        this.client, 'Preview', {
          contract: r.contract, taskType: r.taskType ?? '', draftTemplate: r.draft ? jsonToStruct(r.draft) : undefined, tokenBudget: r.tokenBudget ?? 0,
          instructionDelivery: 'per_turn', touchedPaths: r.touchedPaths ?? [], persist: r.persist, requestedBy: r.requestedBy,
        }, this.deadlineMs);
      const p = out.package;
      return {
        manifest: structToJson(out.manifest),
        package: { packageId: p?.packageId ?? '', digest: p?.digest ?? '', tokens: p?.tokens ?? 0, slots: (p?.slots ?? []).map((s) => ({ name: s.name, tokens: s.tokens, sourceRefs: s.sourceRefs ?? [] })) },
      };
    } catch (e) { throw upstreamError('context engine', e); }
  }
  async validateTemplate(doc: Record<string, unknown>): Promise<{ ok: boolean; errors: string[] }> {
    try {
      const out = await unary<object, { ok: boolean; errors?: string[] }>(this.client, 'ValidateTemplate', { template: jsonToStruct(doc) }, this.deadlineMs);
      return { ok: out.ok, errors: out.errors ?? [] };
    } catch (e) { throw upstreamError('context engine', e); }
  }
  close() { this.client.close(); }
}

// ------------------------------------------------------------------ Model Gateway admin (HTTP)
export interface GatewayAdminResponse { status: number; body: Record<string, unknown> }
export interface ModelGatewayAdmin {
  deployments(tenantId: string, sinceHours?: number): Promise<Record<string, unknown>>;
  routing(tenantId: string): Promise<Record<string, unknown>>;
  validate(tenantId: string, override: Record<string, unknown>): Promise<{ ok: boolean; errors: string[]; warnings: string[]; hash: string | null; effective: unknown }>;
  put(tenantId: string, body: { override: Record<string, unknown>; applied_by: string; expected_version?: number; change_id?: string; approval_id?: string }): Promise<GatewayAdminResponse>;
  /** Provider credentials (write-only keys). */
  providers(tenantId: string): Promise<GatewayProviderView[]>;
  putProvider(tenantId: string, providerId: string, body: Record<string, unknown>): Promise<GatewayProviderView>;
  providerAction(tenantId: string, providerId: string, action: 'clear' | 'activate' | 'discard' | 'approval' | 'test', body: Record<string, unknown>): Promise<GatewayProviderView>;
}

/** Gateway-side provider view (no secret material). */
export interface GatewayProviderView {
  providerId: string; kind: string; apiBase: string | null; region: string | null; enabled: boolean; hasCredential: boolean;
  credentialUpdatedAt: string | null; lastTest: { ok: boolean; detail: string; latencyMs: number; at: string } | null;
  pending: { op: 'set' | 'clear'; version: number; requestedBy: string; requestedAt: string; approvalId: string | null } | null;
  source?: string; version?: number;
}

export class HttpModelGatewayAdmin implements ModelGatewayAdmin {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly timeoutMs = 10_000, private readonly fetchFn: typeof fetch = fetch) {}
  private async call(method: string, path: string, tenantId: string, body?: unknown): Promise<GatewayAdminResponse> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl.replace(/\/$/, '')}${path}`, {
        method, headers: { authorization: `Bearer ${this.token}`, 'x-msn-tenant-id': tenantId, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) { throw new PlatformError('UPSTREAM_TRANSIENT', `model gateway unreachable: ${e instanceof Error ? e.message : String(e)}`, 'UPSTREAM'); }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { json = { raw: text.slice(0, 500) }; }
    return { status: res.status, body: json };
  }
  private ok(r: GatewayAdminResponse, what: string): Record<string, unknown> {
    if (r.status >= 200 && r.status < 300) return r.body;
    const msg = (r.body.error as { message?: string } | undefined)?.message ?? `HTTP ${r.status}`;
    throw new PlatformError(r.status === 401 || r.status === 403 ? 'UPSTREAM_BROKEN' : r.status >= 500 ? 'UPSTREAM_TRANSIENT' : 'BAD_INPUT', `model gateway ${what}: ${msg}`, 'UPSTREAM');
  }
  async deployments(tenantId: string, sinceHours = 24) { return this.ok(await this.call('GET', `/admin/deployments?since_hours=${sinceHours}`, tenantId), 'deployments'); }
  async routing(tenantId: string) { return this.ok(await this.call('GET', '/admin/routing', tenantId), 'routing'); }
  async validate(tenantId: string, override: Record<string, unknown>) {
    const b = this.ok(await this.call('POST', '/admin/routing/validate', tenantId, { override }), 'validate');
    return { ok: Boolean(b.ok), errors: (b.errors as string[]) ?? [], warnings: (b.warnings as string[]) ?? [], hash: (b.hash as string | null) ?? null, effective: b.effective ?? null };
  }
  put(tenantId: string, body: { override: Record<string, unknown>; applied_by: string; expected_version?: number; change_id?: string; approval_id?: string }) {
    return this.call('PUT', '/admin/routing', tenantId, body);
  }
  async providers(tenantId: string) { return (this.ok(await this.call('GET', '/admin/providers', tenantId), 'providers').providers ?? []) as GatewayProviderView[]; }
  async putProvider(tenantId: string, providerId: string, body: Record<string, unknown>) {
    return this.ok(await this.call('PUT', `/admin/providers/${encodeURIComponent(providerId)}`, tenantId, body), 'provider') as unknown as GatewayProviderView;
  }
  async providerAction(tenantId: string, providerId: string, action: string, body: Record<string, unknown>) {
    const r = await this.call('POST', `/admin/providers/${encodeURIComponent(providerId)}/${action}`, tenantId, body);
    if (r.status === 409 || r.status === 422) throw new PlatformError(r.status === 409 ? 'CONFLICT' : 'BAD_INPUT', `model gateway provider ${action}: ${(r.body.error as { message?: string } | undefined)?.message ?? r.status}`, 'UPSTREAM');
    return this.ok(r, `provider ${action}`) as unknown as GatewayProviderView;
  }
}

// ------------------------------------------------------------------ Tool Gateway catalog
export interface ToolBackendHealth { backend: string; status: string; checkedAt: string | null; errorCode: string | null; detail: string | null; itemCount: number; kind: string }
export interface ToolEntry { toolId: string; capability: string; version: string; summary: string; toolset: string; riskLevel: string; sideEffectClass: string; effects: string[]; backends: ToolBackendHealth[] }
export interface ToolCatalog { catalog(tenantId: string): Promise<{ tools: ToolEntry[]; hiddenToolsets: string[] }>; close?(): void }

interface RawTool { toolId: string; capability: string; version: string; summaryForAgent: string; toolset: string; riskLevel: string; sideEffectClass: string; effects?: string[]; backendHealth?: Array<{ backend: string; status: string; checkedAt: string; errorCode: string; detail: string; itemCount: number; kind: string }> }

export class GrpcToolCatalogClient implements ToolCatalog {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 10_000, credentials = grpc.credentials.createInsecure(), bearerToken?: string) {
    const Ctor = loadService(protoDir, ['msn/common/v1/common.proto', 'msn/tools/v1/tools.proto'], 'msn.tools.v1.ToolGateway');
    this.client = new Ctor(addr, credentials, bearerClientOptions(bearerToken));
  }
  async catalog(tenantId: string) {
    const call = (enabledToolsets: string[]) => unary<object, { tools?: RawTool[]; hiddenToolsets?: string[] }>(this.client, 'Catalog', {
      // a synthetic task id: listing every toolset for the registry view never auto-enables toolsets for a real task
      scope: { tenantId, principal: 'console:registry' }, taskId: 'registry-view', enabledToolsets, includeHealth: true,
    }, this.deadlineMs);
    try {
      const first = await call([]);
      const all = first.hiddenToolsets?.length ? await call(first.hiddenToolsets) : first;
      return {
        hiddenToolsets: first.hiddenToolsets ?? [],
        tools: (all.tools ?? []).map((t) => ({
          toolId: t.toolId, capability: t.capability, version: t.version, summary: t.summaryForAgent, toolset: t.toolset, riskLevel: t.riskLevel,
          sideEffectClass: String(t.sideEffectClass ?? '').replace('SIDE_EFFECT_CLASS_', ''), effects: t.effects ?? [],
          backends: (t.backendHealth ?? []).map((h) => ({ backend: h.backend, status: h.status, checkedAt: h.checkedAt || null, errorCode: h.errorCode || null, detail: h.detail || null, itemCount: h.itemCount ?? 0, kind: h.kind })),
        })),
      };
    } catch (e) { throw upstreamError('tool gateway', e); }
  }
  close() { this.client.close(); }
}
