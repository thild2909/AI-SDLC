/**
 * Live session updates: bridges the harness-runner's `HarnessService.StreamEvents` (gRPC server stream) into a
 * per-session buffer the console polls with a cursor — the same `after`-cursor polling contract as the task event
 * stream (`tasks.events`, components/tasks/event-stream.tsx) — and that the REST SSE endpoint pushes.
 * Streams are opened on demand per (tenant, session), deduplicated across reconnects (the harness replays its history on
 * every subscription and opens a new epoch after a resume), and closed when nobody polled for `idleMs`.
 * Event payloads are untrusted data: they are only ever returned as data, never interpreted.
 */
import type { BridgedEvent, HarnessEvent } from './model.js';
import type { HarnessOpsClient } from './harness.client.js';

interface Buffer {
  key: string; tenantId: string; sessionId: string; events: BridgedEvent[]; seen: Set<string>; cursor: number;
  cancel?: () => void; active: boolean; ended: boolean; lastError: string | null; lastPoll: number; reconnectAt: number; listeners: Set<() => void>;
}

export interface EventBridgeOptions { maxEvents?: number; idleMs?: number; reconnectMs?: number; now?: () => number }
export interface PollResult { items: BridgedEvent[]; cursor: number; streaming: boolean; ended: boolean; error: string | null }

export class HarnessEventBridge {
  private readonly buffers = new Map<string, Buffer>();
  private readonly maxEvents: number;
  private readonly idleMs: number;
  private readonly reconnectMs: number;
  private readonly now: () => number;
  private timer?: NodeJS.Timeout;

  constructor(private readonly client: HarnessOpsClient, o: EventBridgeOptions = {}) {
    this.maxEvents = o.maxEvents ?? 2000;
    this.idleMs = o.idleMs ?? 60_000;
    this.reconnectMs = o.reconnectMs ?? 2_000;
    this.now = o.now ?? Date.now;
  }

  start(intervalMs = 15_000) { if (!this.timer && intervalMs > 0) { this.timer = setInterval(() => this.gc(), intervalMs); this.timer.unref?.(); } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; for (const b of this.buffers.values()) b.cancel?.(); this.buffers.clear(); }

  private bufferOf(tenantId: string, sessionId: string): Buffer {
    const key = `${tenantId}\u0000${sessionId}`;
    let b = this.buffers.get(key);
    if (!b) {
      b = { key, tenantId, sessionId, events: [], seen: new Set(), cursor: 0, active: false, ended: false, lastError: null, lastPoll: this.now(), reconnectAt: 0, listeners: new Set() };
      this.buffers.set(key, b);
    }
    return b;
  }

  private open(b: Buffer) {
    if (b.active || this.now() < b.reconnectAt) return;
    b.active = true; b.ended = false;
    b.cancel = this.client.streamEvents({ tenantId: b.tenantId, sessionId: b.sessionId }, (e) => this.push(b, e), (err) => {
      b.active = false; b.cancel = undefined; b.ended = !err; b.lastError = err ? err.message : null;
      // a run ended (paused / terminal) or the stream broke: reconnect on a later poll, not in a hot loop
      b.reconnectAt = this.now() + this.reconnectMs;
      this.notify(b);
    });
  }

  private push(b: Buffer, e: HarnessEvent) {
    const id = `${e.seq}|${e.type}|${e.at}`;
    if (b.seen.has(id)) return;
    b.seen.add(id);
    b.cursor += 1;
    b.events.push({ ...e, cursor: b.cursor });
    if (b.events.length > this.maxEvents) b.events.splice(0, b.events.length - this.maxEvents);
    if (b.seen.size > this.maxEvents * 4) b.seen = new Set(b.events.map((x) => `${x.seq}|${x.type}|${x.at}`));
    this.notify(b);
  }

  private notify(b: Buffer) { for (const l of b.listeners) { try { l(); } catch { /* best effort */ } } }

  /**
   * Returns bridged events with cursor > after (oldest first) and makes sure a stream is open. The caller must already
   * have verified that the session belongs to tenantId (the harness re-checks: another tenant's session is NOT_FOUND).
   */
  poll(tenantId: string, sessionId: string, after: number): PollResult {
    const b = this.bufferOf(tenantId, sessionId);
    b.lastPoll = this.now();
    this.open(b);
    return { items: b.events.filter((e) => e.cursor > after), cursor: b.cursor, streaming: b.active, ended: b.ended, error: b.lastError };
  }

  /** Push subscription (SSE): fn runs on every new event / stream end. Returns the unsubscribe function. */
  subscribe(tenantId: string, sessionId: string, fn: () => void): () => void {
    const b = this.bufferOf(tenantId, sessionId);
    b.listeners.add(fn);
    this.open(b);
    return () => { b.listeners.delete(fn); b.lastPoll = this.now(); };
  }

  /** Closes streams nobody polled for idleMs (and that have no push subscribers). */
  gc(): number {
    let n = 0;
    for (const [k, b] of this.buffers) {
      if (b.listeners.size === 0 && this.now() - b.lastPoll > this.idleMs) { b.cancel?.(); this.buffers.delete(k); n++; }
    }
    return n;
  }

  get size() { return this.buffers.size; }
}
