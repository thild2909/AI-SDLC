/** Transaction context shared by every store / event sink (so business state + events commit atomically). */
import type { SqlExecutor } from '../db/db.js';

export interface TxContext { readonly tenantId: string; readonly tx?: SqlExecutor }

/** Who is acting. Agents (LLM) and the harness may never set states reserved for the orchestrator. */
export type ActorKind = 'orchestrator' | 'harness' | 'agent' | 'human' | 'system';
export interface Actor { kind: ActorKind; id: string }
export const actorRef = (a: Actor) => `${a.kind}:${a.id}`;

/** Authenticated caller principal (REST/tRPC/gRPC). Only humans act on inbox items. */
export interface Principal { id: string; kind: 'human' | 'agent' | 'service'; roles: string[] }

/** In-memory transaction runner (snapshot rollback, serialised) shared by InMemory* stores in tests. */
export class InMemoryTx<D> {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(public data: D) {}
  run<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer) return fn(outer);
    const run = this.chain.then(async () => {
      const snap = structuredClone(this.data);
      try { return await fn({ tenantId }); } catch (e) { this.data = snap; throw e; }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
