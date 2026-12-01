/** Client of msn.ai.v1.ArchitectureService (Python Architect Agent: repo extractors + LLM drafting). */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PlatformError } from '../common/errors.js';
import { jsonToStruct, structToJson, type ProtoStruct } from '../grpc/codec.js';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';

export interface AiDiagram { key: string; kind: string; title: string; model: Record<string, unknown>; mermaid: string; sources: string[] }
export interface AiCodeLink { componentKey: string; repo: string; paths: string[]; owners: string[]; source: string }
export interface AiAdr { title: string; context: string; options: Array<{ title: string; pros: string[]; cons: string[] }>; decision: string; consequences: string; workItemIds: string[] }
export interface AiDraft { diagrams: AiDiagram[]; links: AiCodeLink[]; adrs: AiAdr[]; summary: string; warnings: string[]; generator: string; sourceDigest: string }
export interface AiScope { tenantId: string; projectId: string; principal: string }

export interface ArchitectureAi {
  generateFromRepo(i: { scope: AiScope; repo: string; kinds: string[]; useKnowledgeGraph: boolean }): Promise<AiDraft>;
  draftFromSpec(i: { scope: AiScope; title: string; specText: string; workItemId?: string; kinds: string[]; includeAdrs: boolean; context?: Record<string, unknown> }): Promise<AiDraft>;
  close?(): void;
}

const GRPC_TO_CODE: Partial<Record<number, ConstructorParameters<typeof PlatformError>[0]>> = {
  [grpc.status.INVALID_ARGUMENT]: 'BAD_INPUT', [grpc.status.NOT_FOUND]: 'NOT_FOUND', [grpc.status.PERMISSION_DENIED]: 'PERMISSION_DENIED',
  [grpc.status.DEADLINE_EXCEEDED]: 'TIMEOUT', [grpc.status.UNAVAILABLE]: 'UPSTREAM_TRANSIENT', [grpc.status.RESOURCE_EXHAUSTED]: 'RATE_LIMITED',
  [grpc.status.FAILED_PRECONDITION]: 'BAD_INPUT', [grpc.status.UNIMPLEMENTED]: 'UPSTREAM_BROKEN',
};
export function aiError(e: unknown): PlatformError {
  if (e instanceof PlatformError) return e;
  const g = e as Partial<grpc.ServiceError>;
  if (typeof g?.code === 'number') return new PlatformError(GRPC_TO_CODE[g.code] ?? 'UPSTREAM_BROKEN', `architect agent: ${g.details || g.message || 'error'}`, 'AI_SERVICE');
  return new PlatformError('UPSTREAM_BROKEN', `architect agent: ${e instanceof Error ? e.message : String(e)}`, 'AI_SERVICE');
}

interface RawDraft {
  diagrams?: Array<{ key: string; kind: string; title: string; model?: ProtoStruct; mermaid: string; sources?: string[] }>;
  links?: Array<{ componentKey: string; repo: string; paths?: string[]; owners?: string[]; source: string }>;
  adrs?: Array<{ title: string; context: string; options?: Array<{ title: string; pros?: string[]; cons?: string[] }>; decision: string; consequences: string; workItemIds?: string[] }>;
  summary?: string; warnings?: string[]; generator?: string; sourceDigest?: string;
}
export function fromProtoDraft(r: RawDraft): AiDraft {
  return {
    diagrams: (r.diagrams ?? []).map((d) => ({ key: d.key, kind: d.kind, title: d.title, model: structToJson(d.model), mermaid: d.mermaid ?? '', sources: d.sources ?? [] })),
    links: (r.links ?? []).map((l) => ({ componentKey: l.componentKey, repo: l.repo, paths: l.paths ?? [], owners: l.owners ?? [], source: l.source || 'extractor' })),
    adrs: (r.adrs ?? []).map((a) => ({ title: a.title, context: a.context ?? '', options: (a.options ?? []).map((o) => ({ title: o.title, pros: o.pros ?? [], cons: o.cons ?? [] })), decision: a.decision ?? '', consequences: a.consequences ?? '', workItemIds: a.workItemIds ?? [] })),
    summary: r.summary ?? '', warnings: r.warnings ?? [], generator: r.generator ?? '', sourceDigest: r.sourceDigest ?? '',
  };
}

export class GrpcArchitectureAiClient implements ArchitectureAi {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 30_000, credentials = grpc.credentials.createInsecure()) {
    const files = ['msn/common/v1/common.proto', 'msn/ai/v1/architecture.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.ai.v1.ArchitectureService');
    this.client = new Ctor(addr, credentials);
  }
  private scope(s: AiScope) { return { tenantId: s.tenantId, projectId: s.projectId, principal: s.principal, role: 'AGENT_ROLE_ARCHITECT' }; }
  async generateFromRepo(i: { scope: AiScope; repo: string; kinds: string[]; useKnowledgeGraph: boolean }): Promise<AiDraft> {
    try {
      return fromProtoDraft(await unary<object, RawDraft>(this.client, 'GenerateFromRepo', { scope: this.scope(i.scope), repo: i.repo, kinds: i.kinds, useKnowledgeGraph: i.useKnowledgeGraph }, this.deadlineMs));
    } catch (e) { throw aiError(e); }
  }
  async draftFromSpec(i: { scope: AiScope; title: string; specText: string; workItemId?: string; kinds: string[]; includeAdrs: boolean; context?: Record<string, unknown> }): Promise<AiDraft> {
    try {
      return fromProtoDraft(await unary<object, RawDraft>(this.client, 'DraftFromSpec', {
        scope: this.scope(i.scope), title: i.title, specText: i.specText, workItemId: i.workItemId ?? '', kinds: i.kinds, includeAdrs: i.includeAdrs, ...(i.context ? { context: jsonToStruct(i.context) } : {}),
      }, this.deadlineMs));
    } catch (e) { throw aiError(e); }
  }
  close() { this.client.close(); }
}

/** Test double: scripted drafts, records calls. */
export class FakeArchitectureAi implements ArchitectureAi {
  calls: Array<{ method: string; input: unknown }> = [];
  repoDraft: AiDraft = { diagrams: [], links: [], adrs: [], summary: '', warnings: [], generator: 'fake', sourceDigest: '' };
  specDraft: AiDraft = { diagrams: [], links: [], adrs: [], summary: '', warnings: [], generator: 'fake', sourceDigest: '' };
  failWith?: Error;
  async generateFromRepo(i: Parameters<ArchitectureAi['generateFromRepo']>[0]) { this.calls.push({ method: 'GenerateFromRepo', input: i }); if (this.failWith) throw aiError(this.failWith); return structuredClone(this.repoDraft); }
  async draftFromSpec(i: Parameters<ArchitectureAi['draftFromSpec']>[0]) { this.calls.push({ method: 'DraftFromSpec', input: i }); if (this.failWith) throw aiError(this.failWith); return structuredClone(this.specDraft); }
}
