/** Domain event sink used by every module; the Pg sink appends inside the caller's transaction (outbox pattern). */
import type { TxContext } from '../common/tx.js';
import type { AppendInput } from './chain.js';
import type { PgEventStore } from './event-store.js';

export type DomainEvent<P = Record<string, unknown>> = AppendInput<P>;

export interface EventSink { emit(event: DomainEvent, ctx?: TxContext): Promise<void> }

export const nullEventSink: EventSink = { emit: async () => undefined };

export class CollectingEventSink implements EventSink {
  readonly events: DomainEvent[] = [];
  async emit(e: DomainEvent) { this.events.push(structuredClone(e)); }
  ofType(t: string) { return this.events.filter((e) => e.eventType === t); }
}

/** Appends to the hash-chained log (+ outbox row) — atomically with business state when ctx.tx is given. */
export class PgEventSink implements EventSink {
  private readonly listeners = new Set<(e: DomainEvent) => void>();
  constructor(private readonly store: PgEventStore) {}
  async emit(e: DomainEvent, ctx?: TxContext): Promise<void> {
    if (ctx?.tx && ctx.tenantId !== e.tenantId) throw new Error(`event tenant ${e.tenantId} does not match transaction tenant ${ctx.tenantId}`);
    await this.store.append(e, ctx?.tx);
    for (const l of this.listeners) { try { l(e); } catch { /* listeners are best effort */ } }
  }
  /** In-process notification (SSE wake-ups). Fired after the append, possibly before commit — consumers re-read the log. */
  subscribe(fn: (e: DomainEvent) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}
