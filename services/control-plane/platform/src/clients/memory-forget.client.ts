/**
 * msn.ai.v1.MemoryService.Forget for project deletion: hard-erases every memory of one project in the AI service
 * (memory units and anything it indexes outside Postgres). The actor is the platform system principal (the AI service
 * refuses agent actors for an erasure).
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { jsonToStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';

export interface MemoryForgetClient {
  forgetProject(tenantId: string, projectId: string): Promise<{ affected: number }>;
  close?(): void;
}

export class GrpcMemoryForgetClient implements MemoryForgetClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 30_000, credentials = grpc.credentials.createInsecure()) {
    const files = ['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.ai.v1.MemoryService');
    this.client = new Ctor(addr, credentials);
  }
  async forgetProject(tenantId: string, projectId: string) {
    const r = await unary<object, { affected?: number }>(this.client, 'Forget', {
      scope: { tenantId, projectId, principal: 'system:project-purge', role: 'AGENT_ROLE_ORCHESTRATOR' },
      selector: jsonToStruct({ kind: 'project', project_id: projectId }), reason: 'erasure', hard: true,
    }, this.deadlineMs);
    return { affected: Number(r.affected ?? 0) };
  }
  close() { this.client.close(); }
}
