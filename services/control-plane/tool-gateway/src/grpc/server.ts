/** gRPC server: msn.tools.v1.ToolGateway (Catalog / Invoke / Reconcile) + grpc.health.v1.Health. */
import path from 'node:path';
import { existsSync } from 'node:fs';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { errorCodeToProto, roleFromProto, sideEffectToProto, trustToProto } from '../clients/enums.js';
import { LOADER_OPTIONS, serviceCtor, TOOLS_PROTO } from '../clients/proto.js';
import { fromStruct, toStruct, type PStruct } from '../clients/struct.js';
import type { ToolGateway } from '../core/gateway.js';
import type { GatewayEnvelope, ToolCallContext } from '../core/types.js';
import type { Metrics } from '../metrics.js';
import { bearerMatches } from './auth.js';
import { addIntegrationAdminService, type IntegrationAdminService } from '../integrations/admin-service.js';

interface TenantScopeMsg { tenant_id: string; project_id: string; principal: string; role: string }
interface CatalogReq { scope?: TenantScopeMsg; task_id: string; enabled_toolsets: string[]; include_health?: boolean }
interface InvokeReq {
  scope?: TenantScopeMsg; task_id: string; session_id: string; agent_run_id: string; capability: string; args?: PStruct;
  idempotency_key: string; fencing_token: number; policy_decision_id: string;
}
interface ReconcileReq { scope?: TenantScopeMsg; idempotency_key: string }

export function envelopeToProto(env: GatewayEnvelope) {
  return {
    ok: env.ok, capability: env.capability, tool_id: env.toolId, backend: env.backend ?? '',
    items: env.items.map((i) => toStruct(i)), trust: trustToProto(env.trust),
    attempts: env.attempts.map((a) => ({ backend: a.backend, ok: a.ok, code: a.code ? errorCodeToProto(a.code) : 'ERROR_CODE_UNSPECIFIED', elapsed_ms: Math.round(a.elapsedMs), skipped: a.skipped ?? '' })),
    elapsed_ms: Math.round(env.elapsedMs),
    error: env.error ? { code: errorCodeToProto(env.error.code), message: env.error.message, hint: env.error.hint, retryable: env.error.retryable } : null,
    invocation_id: env.invocationId, policy_decision_id: env.policyDecisionId ?? '', wrapped: env.wrapped ?? '', overflow_ref: env.overflow?.ref ?? '',
  };
}

const healthProtoPath = () => {
  for (const base of [path.resolve(__dirname, '../../proto'), path.resolve(__dirname, '../proto'), path.resolve(process.cwd(), 'proto')]) {
    const p = path.join(base, 'grpc/health/v1/health.proto');
    if (existsSync(p)) return p;
  }
  throw new Error('health.proto not found');
};

const invalid = (msg: string) => Object.assign(new Error(msg), { code: grpc.status.INVALID_ARGUMENT });

export class ToolGatewayGrpcServer {
  private server: grpc.Server | undefined;
  private serving = false;
  boundPort = 0;

  constructor(private readonly gateway: ToolGateway, private readonly metrics?: Metrics, private readonly opts: { maxMessageBytes?: number; integrationAdmin?: IntegrationAdminService | undefined; token?: string | undefined } = {}) {}

  private ctxFrom(req: InvokeReq, call: grpc.ServerUnaryCall<unknown, unknown>): ToolCallContext {
    const s = req.scope;
    if (!s?.tenant_id) throw invalid('scope.tenant_id is required');
    const ctx: ToolCallContext = { tenantId: s.tenant_id };
    if (s.project_id) ctx.projectId = s.project_id;
    if (s.principal) ctx.principal = s.principal;
    const role = roleFromProto(s.role);
    if (role) ctx.role = role;
    if (req.task_id) ctx.taskId = req.task_id;
    if (req.session_id) ctx.sessionId = req.session_id;
    if (req.agent_run_id) ctx.agentRunId = req.agent_run_id;
    if (req.idempotency_key) ctx.idempotencyKey = req.idempotency_key;
    if (req.fencing_token) ctx.fencingToken = Number(req.fencing_token);
    if (req.policy_decision_id) ctx.policyDecisionId = req.policy_decision_id;
    // the caller's gRPC deadline bounds the single global chain deadline
    const dl = call.getDeadline();
    const dlMs = dl instanceof Date ? dl.getTime() : typeof dl === 'number' && Number.isFinite(dl) ? dl : undefined;
    if (dlMs !== undefined) ctx.deadlineMs = Math.max(1, dlMs - Date.now() - 50);
    return ctx;
  }

  private handler<Req, Res>(method: string, fn: (req: Req, call: grpc.ServerUnaryCall<Req, Res>) => Promise<Res>): grpc.handleUnaryCall<Req, Res> {
    return (call, cb) => {
      if (this.opts.token && !bearerMatches(call.metadata, this.opts.token)) {
        this.metrics?.grpcRequests.inc({ method, status: 'UNAUTHENTICATED' });
        cb({ code: grpc.status.UNAUTHENTICATED, details: 'missing or invalid gRPC bearer token', name: 'Error', message: 'missing or invalid gRPC bearer token', metadata: new grpc.Metadata() });
        return;
      }
      fn(call.request, call).then(
        (res) => { this.metrics?.grpcRequests.inc({ method, status: 'OK' }); cb(null, res); },
        (e: Error & { code?: number }) => {
          const code = typeof e.code === 'number' ? e.code : grpc.status.INTERNAL;
          this.metrics?.grpcRequests.inc({ method, status: grpc.status[code] ?? String(code) });
          cb({ code, details: e.message, name: e.name, message: e.message, metadata: new grpc.Metadata() });
        },
      );
    };
  }

  build(): grpc.Server {
    const max = this.opts.maxMessageBytes ?? 16 * 1024 * 1024;
    const server = new grpc.Server({ 'grpc.max_receive_message_length': max, 'grpc.max_send_message_length': max });
    const Svc = serviceCtor(TOOLS_PROTO, 'msn.tools.v1.ToolGateway');
    server.addService(Svc.service, {
      Catalog: this.handler<CatalogReq, unknown>('Catalog', async (req) => {
        if (!req.scope?.tenant_id) throw invalid('scope.tenant_id is required');
        const c = await this.gateway.catalogFor(req.scope.tenant_id, req.task_id || undefined, req.enabled_toolsets ?? []);
        // include_health (registry view): health evidence per backend, looked up once per backend
        const health = new Map<string, Awaited<ReturnType<ToolGateway['backendHealth']>>>();
        if (req.include_health) for (const t of c.tools) for (const b of t.backends) if (!health.has(b.id)) health.set(b.id, await this.gateway.backendHealth(b.id));
        return {
          tools: c.tools.map((t) => ({
            tool_id: t.toolId, capability: t.capability, version: t.version, summary_for_agent: t.summaryForAgent,
            input_schema: toStruct(t.input.jsonSchema()), effects: t.effects, side_effect_class: sideEffectToProto(t.sideEffectClass),
            toolset: t.toolset, risk_level: t.riskLevel,
            backend_health: req.include_health ? t.backends.map((b) => {
              const h = health.get(b.id)!;
              return { backend: h.backend, status: h.status, checked_at: h.checkedAt ?? '', error_code: h.errorCode ?? '', detail: h.detail ?? '', item_count: h.itemCount, kind: h.kind };
            }) : [],
          })),
          hidden_toolsets: c.hiddenToolsets,
        };
      }),
      Invoke: this.handler<InvokeReq, unknown>('Invoke', async (req, call) => {
        const ctx = this.ctxFrom(req, call as grpc.ServerUnaryCall<unknown, unknown>);
        if (!req.capability) throw invalid('capability is required');
        const env = await this.gateway.invoke(req.capability, fromStruct(req.args), ctx);
        return envelopeToProto(env);
      }),
      Reconcile: this.handler<ReconcileReq, unknown>('Reconcile', async (req) => {
        if (!req.scope?.tenant_id) throw invalid('scope.tenant_id is required');
        if (!req.idempotency_key) throw invalid('idempotency_key is required');
        return envelopeToProto(await this.gateway.reconcile(req.scope.tenant_id, req.idempotency_key));
      }),
    });

    if (this.opts.integrationAdmin) addIntegrationAdminService(server, this.opts.integrationAdmin, this.opts.token);

    const healthDef = protoLoader.loadSync(healthProtoPath(), LOADER_OPTIONS);
    const health = grpc.loadPackageDefinition(healthDef) as unknown as { grpc: { health: { v1: { Health: grpc.ServiceClientConstructor } } } };
    const status = (svc: string) => (svc === '' || svc === 'msn.tools.v1.ToolGateway' ? (this.serving ? 'SERVING' : 'NOT_SERVING') : 'SERVICE_UNKNOWN');
    server.addService(health.grpc.health.v1.Health.service, {
      Check: (call: grpc.ServerUnaryCall<{ service: string }, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        const s = status(call.request.service);
        if (s === 'SERVICE_UNKNOWN') { cb({ code: grpc.status.NOT_FOUND, details: 'unknown service' } as grpc.ServiceError, null); return; }
        cb(null, { status: s });
      },
      Watch: (call: grpc.ServerWritableStream<{ service: string }, unknown>) => { call.write({ status: status(call.request.service) }); },
    });
    return server;
  }

  /** Bind and start. Port 0 ⇒ ephemeral (tests); returns the bound port. */
  async start(host: string, port: number): Promise<number> {
    this.server = this.build();
    this.boundPort = await new Promise<number>((resolve, reject) =>
      this.server!.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p))));
    this.serving = true;
    return this.boundPort;
  }

  get isServing(): boolean { return this.serving; }

  async stop(): Promise<void> {
    this.serving = false;
    const s = this.server;
    if (!s) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { s.forceShutdown(); resolve(); }, 5_000);
      s.tryShutdown(() => { clearTimeout(t); resolve(); });
    });
    this.server = undefined;
  }
}
