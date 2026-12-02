/**
 * Memory revalidation trigger (docs/00 §4 inv. "memory never overrides newer authoritative sources"): when an
 * authoritative source changes on the platform (spec version approved / superseded, architecture document version
 * current, ADR accepted / superseded) the AI service's MemoryService.SourceChanged revalidates the memories citing it.
 * Best effort and non-blocking: the platform write never waits for, nor fails because of, the AI service — outcomes are
 * logged only.
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';

export const SOURCE_KINDS = ['file', 'config', 'adr', 'spec', 'iac', 'code_index', 'url'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface SourceChange { tenantId: string; projectId?: string; kind: SourceKind; ref: string; reason: string }
export interface SourceChangeReport { checked: number; consistent: string[]; invalidated: string[]; unavailable: string[] }

/** msn.ai.v1.MemoryService.SourceChanged port. */
export interface MemorySourceClient {
  sourceChanged(c: SourceChange): Promise<SourceChangeReport>;
  close?(): void;
}

export class GrpcMemorySourceClient implements MemorySourceClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 5000, credentials = grpc.credentials.createInsecure()) {
    const files = ['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.ai.v1.MemoryService');
    this.client = new Ctor(addr, credentials);
  }
  async sourceChanged(c: SourceChange): Promise<SourceChangeReport> {
    const r = await unary<object, Partial<SourceChangeReport>>(this.client, 'SourceChanged', {
      scope: { tenantId: c.tenantId, projectId: c.projectId ?? '', principal: 'system:platform', role: 'AGENT_ROLE_ORCHESTRATOR' }, kind: c.kind, ref: c.ref, reason: c.reason,
    }, this.deadlineMs);
    return { checked: Number(r.checked ?? 0), consistent: r.consistent ?? [], invalidated: r.invalidated ?? [], unavailable: r.unavailable ?? [] };
  }
  close() { this.client.close(); }
}

export interface NotifierLogger { info?(data: Record<string, unknown>, msg: string): void; warn(data: Record<string, unknown>, msg: string): void }

/**
 * Fire-and-forget wrapper used by the domain services. `notify` returns immediately; `settled()` (tests) awaits the
 * in-flight calls. A missing client (MemoryService not configured) makes every notify a no-op.
 */
export class SourceChangeNotifier {
  private readonly inflight = new Set<Promise<void>>();
  constructor(private readonly client: MemorySourceClient | null, private readonly logger?: NotifierLogger) {}

  notify(changes: SourceChange | SourceChange[]): void {
    if (!this.client) return;
    for (const c of Array.isArray(changes) ? changes : [changes]) {
      if (!c.ref.trim() || !SOURCE_KINDS.includes(c.kind)) continue;
      const p = (async () => {
        try {
          const r = await this.client!.sourceChanged(c);
          this.logger?.info?.({ tenantId: c.tenantId, kind: c.kind, ref: c.ref, checked: r.checked, invalidated: r.invalidated.length, unavailable: r.unavailable.length }, 'memory revalidation triggered');
        } catch (e) {
          this.logger?.warn({ tenantId: c.tenantId, kind: c.kind, ref: c.ref, reason: c.reason, err: e instanceof Error ? e.message : String(e) }, 'memory revalidation trigger failed (best effort)');
        }
      })();
      this.inflight.add(p);
      void p.finally(() => this.inflight.delete(p));
    }
  }
  /** Resolves once every notification sent so far has settled (tests, graceful shutdown). */
  async settled(): Promise<void> { await Promise.all([...this.inflight]); }
  close() { this.client?.close?.(); }
}

/** Test double: records calls; `failWith` makes every call reject. */
export class FakeMemorySourceClient implements MemorySourceClient {
  calls: SourceChange[] = [];
  failWith?: Error;
  async sourceChanged(c: SourceChange): Promise<SourceChangeReport> {
    this.calls.push(structuredClone(c));
    if (this.failWith) throw this.failWith;
    return { checked: 0, consistent: [], invalidated: [], unavailable: [] };
  }
}
