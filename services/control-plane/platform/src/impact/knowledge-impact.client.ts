/**
 * Client of msn.ai.v1.KnowledgeService.Impact (Python intelligence service): reverse traversal over dependency-like
 * edges (DEPENDS_ON, CONTAINS, USES_TECH, READS, WRITES, EXPOSES) from one node, i.e. "who depends on / contains X".
 * A node that is not in the graph answers NOT_FOUND (grpc status 5) — callers treat it as "no graph data", not as
 * an error. No proto change: ImpactRequest {scope, node_kind, identity_key, depth, kinds} → ImpactResult {nodes: Struct[]}.
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { structToJson, type ProtoStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';

export interface KgImpactNode { nodeId: string; kind: string; identityKey: string; depth: number; state: string | null }
export interface KnowledgeImpactPort {
  /** Throws an error with `code === 5` (NOT_FOUND) when the start node is not in the graph. */
  impact(tenantId: string, q: { nodeKind: string; identityKey: string; depth?: number; kinds?: string[]; projectId?: string }): Promise<KgImpactNode[]>;
  close?(): void;
}

export const NOT_FOUND = grpc.status.NOT_FOUND;

export function toImpactNode(s: Record<string, unknown>): KgImpactNode {
  return {
    nodeId: String(s.node_id ?? ''), kind: String(s.kind ?? ''), identityKey: String(s.identity_key ?? ''),
    depth: Number(s.depth ?? 0) || 0, state: s.state === null || s.state === undefined || s.state === '' ? null : String(s.state),
  };
}

export class GrpcKnowledgeImpact implements KnowledgeImpactPort {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 3_000, credentials = grpc.credentials.createInsecure()) {
    const files = ['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.ai.v1.KnowledgeService');
    this.client = new Ctor(addr, credentials);
  }
  async impact(tenantId: string, q: { nodeKind: string; identityKey: string; depth?: number; kinds?: string[]; projectId?: string }): Promise<KgImpactNode[]> {
    const r = await unary<object, { nodes?: ProtoStruct[] }>(this.client, 'Impact', {
      scope: { tenantId, ...(q.projectId ? { projectId: q.projectId } : {}) }, nodeKind: q.nodeKind, identityKey: q.identityKey, depth: q.depth ?? 3, kinds: q.kinds ?? [],
    }, this.deadlineMs);
    return (r.nodes ?? []).map((n) => toImpactNode(structToJson(n)));
  }
  close() { this.client.close(); }
}

/** Test double: answers from a scripted `kind|key` map; unknown start nodes answer NOT_FOUND like the AI service. */
export class FakeKnowledgeImpact implements KnowledgeImpactPort {
  readonly graph = new Map<string, KgImpactNode[]>();
  readonly calls: Array<{ tenantId: string; nodeKind: string; identityKey: string }> = [];
  failWith?: Error;
  set(kind: string, key: string, nodes: Array<Partial<KgImpactNode> & { kind: string; identityKey: string }>) {
    this.graph.set(`${kind}|${key}`, nodes.map((n, i) => ({ nodeId: n.nodeId ?? `n${i}`, depth: n.depth ?? 1, state: n.state ?? null, kind: n.kind, identityKey: n.identityKey })));
    return this;
  }
  async impact(tenantId: string, q: { nodeKind: string; identityKey: string }) {
    this.calls.push({ tenantId, nodeKind: q.nodeKind, identityKey: q.identityKey });
    if (this.failWith) throw this.failWith;
    const hit = this.graph.get(`${q.nodeKind}|${q.identityKey}`);
    if (!hit) throw Object.assign(new Error(`${q.nodeKind} ${q.identityKey} not found`), { code: NOT_FOUND });
    return structuredClone(hit);
  }
}
