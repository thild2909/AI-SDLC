/**
 * Workspace chat runs: an assistant turn runs on the console server independently of the browser connection.
 *
 * Why: the answer used to live and die with the HTTP request — switching page, closing the tab, a mobile browser
 * suspending a background tab or a proxy hiccup aborted the agent mid-work. Now:
 *   - POST /api/chat starts a run (id chosen by the client) and streams it; a dropped connection only detaches;
 *   - GET  /api/chat/runs/{id}?after=N re-attaches: replays every event after N, then follows live;
 *   - DELETE /api/chat/runs/{id} is the ONLY way to cancel (the Stop button).
 *
 * Every stored event carries its index (`seq`) so a reconnect resumes exactly where the browser stopped. A run always
 * ends with one terminal event (done / error / stopped). Finished runs are kept for RETAIN_MS so a browser that comes
 * back later still gets the end of the answer.
 *
 * State is in memory, per console process (the VPS runs one replica): a console restart (deploy) loses running turns;
 * the browser then shows the turn as interrupted (Retry / Continue).
 */
import type { ChatEvent, WireEvent } from '../chat';
import { isTerminal } from '../chat';

/** Finished runs stay replayable this long (a user coming back later still gets the end of the answer). */
export const RETAIN_MS = 6 * 60 * 60_000;
/** Finished runs kept per user (oldest dropped first), so one busy user never evicts another user's answers. */
export const MAX_FINISHED_PER_OWNER = 50;
/** A run never works longer than this (a hung model/tool call or an endless wait loop must not hold a slot forever). */
export const MAX_RUN_MS = 3 * 60 * 60_000;
/** Concurrent unfinished runs per user (each one is an agent loop against a paid model). */
export const MAX_ACTIVE_PER_OWNER = 4;
/** Events kept per run; a run that exceeds it is stopped (a normal answer is a few thousand events). */
export const MAX_EVENTS = 100_000;
const HEARTBEAT_MS = 15_000;
const TOMBSTONE_MS = 5 * 60_000;

type Emit = (e: ChatEvent) => void;

export interface Run {
  id: string;
  owner: string;
  events: ChatEvent[];
  finished: boolean;
  finishedAt: number | null;
  createdAt: number;
  abort: AbortController;
  /** Woken on every new event / finish. */
  listeners: Set<() => void>;
}

interface Registry { runs: Map<string, Run>; tombstones: Map<string, number> }
// globalThis: route handlers can be bundled separately; they must all see the same runs (and survive dev HMR).
const KEY = Symbol.for('msn.console.chatRuns');
const g = globalThis as unknown as Record<symbol, Registry | undefined>;
const reg: Registry = (g[KEY] ??= { runs: new Map(), tombstones: new Map() });

function sweep(now = Date.now()) {
  for (const [id, r] of reg.runs) if (r.finished && r.finishedAt !== null && now - r.finishedAt > RETAIN_MS) reg.runs.delete(id);
  const byOwner = new Map<string, Run[]>();
  for (const r of reg.runs.values()) if (r.finished) byOwner.set(r.owner, [...(byOwner.get(r.owner) ?? []), r]);
  for (const list of byOwner.values()) {
    list.sort((x, y) => (x.finishedAt ?? 0) - (y.finishedAt ?? 0));
    for (const r of list.slice(0, Math.max(0, list.length - MAX_FINISHED_PER_OWNER))) reg.runs.delete(r.id);
  }
  // Safety net: a run past its time limit is stopped with a resumable error.
  for (const r of reg.runs.values()) {
    if (!r.finished && now - r.createdAt > MAX_RUN_MS) {
      r.events.push({ type: 'error', code: 'MAX_ITERATIONS', message: `Stopped after ${Math.round(MAX_RUN_MS / 3_600_000)} hours of work on one message. Send "continue" to resume.` });
      finish(r);
      r.abort.abort();
    }
  }
  for (const [k, t] of reg.tombstones) if (now - t > TOMBSTONE_MS) reg.tombstones.delete(k);
}

const wake = (r: Run) => { for (const l of [...r.listeners]) l(); };

function push(r: Run, e: ChatEvent) {
  if (r.finished) return;
  if (r.events.length >= MAX_EVENTS - 1) {
    r.events.push({ type: 'error', code: 'TRUNCATED', message: 'The answer became too long and was stopped. Send "continue" to resume.' });
    finish(r);
    r.abort.abort();
    return;
  }
  r.events.push(e);
  if (isTerminal(e)) finish(r);
  else wake(r);
}

function finish(r: Run) {
  if (r.finished) return;
  r.finished = true;
  r.finishedAt = Date.now();
  wake(r);
}

export type StartResult = { ok: true; run: Run } | { ok: false; status: 409 | 429; error: string; code?: 'TOO_MANY_RUNS' };

/**
 * Start `exec` as run `id` for `owner`. `exec` emits ChatEvents and must return when the signal aborts. The registry
 * guarantees exactly one terminal event: `stopped` after a Stop, an INTERNAL error if `exec` ended without one.
 */
export function startRun(id: string, owner: string, exec: (emit: Emit, signal: AbortSignal) => Promise<void>): StartResult {
  sweep();
  if (reg.runs.has(id)) return { ok: false, status: 409, error: 'this run id is already in use' };
  const active = [...reg.runs.values()].filter((r) => r.owner === owner && !r.finished).length;
  if (active >= MAX_ACTIVE_PER_OWNER) {
    return { ok: false, status: 429, code: 'TOO_MANY_RUNS', error: `${active} answers are still running for you (possibly in another conversation, tab or browser). Wait for one to finish, or stop them, then send again.` };
  }
  const run: Run = { id, owner, events: [], finished: false, finishedAt: null, createdAt: Date.now(), abort: new AbortController(), listeners: new Set() };
  reg.runs.set(id, run);
  // Stop pressed before this request arrived (the client knows the id up front).
  if (reg.tombstones.delete(`${owner}\u0000${id}`)) {
    push(run, { type: 'stopped' });
    return { ok: true, run };
  }
  const emit: Emit = (e) => { if (!run.abort.signal.aborted) push(run, e); };
  // Time limit, also enforced when nobody calls sweep(): the run is stopped with a resumable error.
  const limit = setTimeout(() => { if (!run.finished) sweep(); }, MAX_RUN_MS + 1_000);
  limit.unref?.();
  void (async () => {
    try {
      await exec(emit, run.abort.signal);
    } catch (err) {
      if (!run.abort.signal.aborted) push(run, { type: 'error', code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (run.abort.signal.aborted) push(run, { type: 'stopped' });
      else if (!run.finished) push(run, { type: 'error', code: 'INTERNAL', message: 'The answer ended without a result.' });
    }
  })();
  return { ok: true, run };
}

/** Stop every unfinished run of a user (the way out when the concurrent-run limit is reached). */
export function stopAllRuns(owner: string): number {
  let n = 0;
  for (const r of reg.runs.values()) if (r.owner === owner && !r.finished) { stopRun(r.id, owner); n++; }
  return n;
}

/** The run, only for its owner (another user's id behaves as unknown). */
export function getRun(id: string, owner: string): Run | null {
  sweep();
  const r = reg.runs.get(id);
  return r && r.owner === owner ? r : null;
}

/** Stop (the user pressed Stop). An id not started yet is remembered, so the start that follows is cancelled at once. */
export function stopRun(id: string, owner: string): 'stopped' | 'finished' | 'pending' {
  const r = reg.runs.get(id);
  if (!r || r.owner !== owner) {
    if (!r) reg.tombstones.set(`${owner}\u0000${id}`, Date.now());
    return 'pending';
  }
  if (r.finished) return 'finished';
  r.abort.abort();
  push(r, { type: 'stopped' });
  return 'stopped';
}

/**
 * NDJSON stream of run `r` from event index `after`, following live until the run finishes. `signal` = the HTTP
 * request: when the browser goes away only this subscription ends, never the run. A ping line every HEARTBEAT_MS keeps
 * proxies from closing an idle stream while the agent waits on long tool calls.
 */
export function subscribe(r: Run, after: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let next = Math.max(0, Math.min(after, r.events.length));
  let cleanup = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const line = (e: WireEvent) => enc.encode(`${JSON.stringify(e)}\n`);
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try { controller.close(); } catch { /* already closed */ }
      };
      const flush = () => {
        if (closed) return;
        try {
          while (next < r.events.length) { controller.enqueue(line({ ...r.events[next]!, seq: next })); next++; }
        } catch { close(); return; }
        if (r.finished && next >= r.events.length) close();
      };
      const beat = setInterval(() => { if (!closed) { try { controller.enqueue(line({ type: 'ping' })); } catch { close(); } } }, HEARTBEAT_MS);
      const onAbort = () => close();
      cleanup = () => { clearInterval(beat); r.listeners.delete(flush); signal.removeEventListener('abort', onAbort); };
      r.listeners.add(flush);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) { close(); return; }
      flush();
    },
    cancel() { cleanup(); },
  });
}

export const NDJSON_HEADERS = { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } as const;

/** Test hook. */
export function _resetRuns() { reg.runs.clear(); reg.tombstones.clear(); }
