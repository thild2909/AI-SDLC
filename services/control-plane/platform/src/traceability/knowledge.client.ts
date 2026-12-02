/**
 * Client of msn.ai.v1.KnowledgeService (Python intelligence service) for traceability:
 *   - RecordExecution (google.protobuf.Struct, `mode: "projection"`) — the projector's graph batches;
 *   - Traceability (node_kind `project` | `work_item`) — the end-to-end chain with gaps.
 * No proto change: both RPCs exist; the AI side dispatches on `mode` / `node_kind`.
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { jsonToStruct, structToJson, type ProtoStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';
import type { GraphBatch } from './projection.js';

export interface RecordResult { ok: boolean; code: string; message: string }
export interface KnowledgeGraphPort {
  record(tenantId: string, batch: GraphBatch): Promise<RecordResult>;
  /** Throws an error with `code === grpc.status.NOT_FOUND` (5) when the root was never projected. */
  trace(tenantId: string, kind: 'project' | 'work_item', identityKey: string): Promise<Record<string, unknown>>;
  close?(): void;
}

export const batchPayload = (tenantId: string, b: GraphBatch): Record<string, unknown> => ({
  scope: { tenant_id: tenantId, ...(b.projectId ? { project_id: b.projectId } : {}) }, mode: 'projection',
  ...(b.projectId ? { project_id: b.projectId } : {}), nodes: b.nodes, edges: b.edges, anchors: b.anchors, retain: b.retain,
});

export class GrpcKnowledgeGraph implements KnowledgeGraphPort {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 10_000, credentials = grpc.credentials.createInsecure()) {
    const files = ['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.ai.v1.KnowledgeService');
    this.client = new Ctor(addr, credentials);
  }
  async record(tenantId: string, batch: GraphBatch): Promise<RecordResult> {
    const r = await unary<ProtoStruct, { code?: string; message?: string }>(this.client, 'RecordExecution', jsonToStruct(batchPayload(tenantId, batch)), this.deadlineMs);
    const code = String(r.code ?? 'ERROR_CODE_UNSPECIFIED');
    return { ok: code === 'ERROR_CODE_UNSPECIFIED', code, message: String(r.message ?? '') };
  }
  async trace(tenantId: string, kind: 'project' | 'work_item', identityKey: string): Promise<Record<string, unknown>> {
    const r = await unary<object, ProtoStruct>(this.client, 'Traceability', { scope: { tenantId }, nodeKind: kind, identityKey }, this.deadlineMs);
    return structToJson(r);
  }
  close() { this.client.close(); }
}

/** Test double: records batches, answers traces from a scripted map (missing root ⇒ NOT_FOUND like the AI service). */
export class FakeKnowledgeGraph implements KnowledgeGraphPort {
  readonly batches: Array<{ tenantId: string; batch: GraphBatch }> = [];
  traces = new Map<string, Record<string, unknown>>();
  failWith?: Error;
  reject?: RecordResult;
  async record(tenantId: string, batch: GraphBatch) {
    if (this.failWith) throw this.failWith;
    if (this.reject) return this.reject;
    this.batches.push({ tenantId, batch: structuredClone(batch) });
    return { ok: true, code: 'ERROR_CODE_UNSPECIFIED', message: `recorded nodes=${batch.nodes.length}` };
  }
  async trace(_tenantId: string, _kind: 'project' | 'work_item', identityKey: string) {
    if (this.failWith) throw this.failWith;
    const t = this.traces.get(identityKey);
    if (!t) throw Object.assign(new Error(`${identityKey} not found`), { code: grpc.status.NOT_FOUND });
    return structuredClone(t);
  }
}
