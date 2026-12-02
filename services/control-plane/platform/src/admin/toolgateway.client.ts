/** Client of msn.tools.v1.IntegrationAdmin (tool-gateway): live connection tests + registry cache invalidation. */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { errorCodeFromProto } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';
import { bearerClientOptions } from '../grpc/bearer.js';

export interface ConnectionTestResult { ok: boolean; detail: string; latencyMs: number; checkedAt: string; probe: string; itemCount: number; code: string | null }

export interface IntegrationGatewayClient {
  testConnection(tenantId: string, integrationId: string, principal: string): Promise<ConnectionTestResult>;
  invalidate(tenantId: string): Promise<void>;
  close?(): void;
}

export class GrpcIntegrationGatewayClient implements IntegrationGatewayClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 20_000, credentials = grpc.credentials.createInsecure(), bearerToken?: string) {
    const files = ['msn/common/v1/common.proto', 'msn/tools/v1/integrations.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir}`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.tools.v1.IntegrationAdmin');
    this.client = new Ctor(addr, credentials, bearerClientOptions(bearerToken));
  }
  async testConnection(tenantId: string, integrationId: string, principal: string): Promise<ConnectionTestResult> {
    const r = await unary<object, { ok: boolean; detail: string; latencyMs: number; checkedAt: string; probe: string; itemCount: number; code: string }>(
      this.client, 'TestConnection', { scope: { tenantId, projectId: '', principal, role: 'AGENT_ROLE_UNSPECIFIED' }, integrationId }, this.deadlineMs);
    return { ok: r.ok, detail: r.detail, latencyMs: r.latencyMs, checkedAt: r.checkedAt || new Date().toISOString(), probe: r.probe, itemCount: r.itemCount, code: errorCodeFromProto(r.code) ?? null };
  }
  async invalidate(tenantId: string) {
    await unary(this.client, 'InvalidateRegistry', { scope: { tenantId, projectId: '', principal: 'platform', role: 'AGENT_ROLE_UNSPECIFIED' } }, 3000);
  }
  close() { this.client.close(); }
}

/** Test double: scripted results per integration id; records calls. */
export class FakeIntegrationGatewayClient implements IntegrationGatewayClient {
  calls: Array<{ tenantId: string; integrationId: string }> = [];
  invalidations: string[] = [];
  results = new Map<string, ConnectionTestResult>();
  failWith?: Error;
  async testConnection(tenantId: string, integrationId: string) {
    this.calls.push({ tenantId, integrationId });
    if (this.failWith) throw this.failWith;
    return this.results.get(integrationId) ?? { ok: true, detail: 'fake probe ok', latencyMs: 12, checkedAt: new Date().toISOString(), probe: 'fake', itemCount: 1, code: null };
  }
  async invalidate(tenantId: string) { this.invalidations.push(tenantId); }
}
