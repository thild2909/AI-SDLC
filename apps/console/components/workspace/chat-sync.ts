'use client';
/**
 * Server sync of the workspace conversations (platform `chats.*`, core.chat_threads). The browser store (store.ts,
 * localStorage) stays the fast local cache; the server is the copy that follows the user to every browser and keeps a
 * conversation in its project.
 *
 *  - push: a conversation whose content differs from what the server last acknowledged (`syncedHash`) is sent,
 *    debounced per conversation. Last write wins on `updatedAt` (the server never takes an older copy).
 *  - pull: the newest conversations on the server are compared with the local ones: newer / missing ones are fetched,
 *    local ones never sent are pushed, and local copies the server no longer has (deleted on another browser, or
 *    their project was deleted) are removed.
 *  - a conversation of a project that no longer exists is refused by the server (`dropped`) and forgotten here too.
 * Private: the platform scopes every call to the signed-in principal.
 */
import { createTRPCClient, httpBatchLink } from '@trpc/client';
import superjson from 'superjson';
import type { AppRouter } from '@/lib/trpc/types';
import type { Thread } from './types';

const client = createTRPCClient<AppRouter>({ links: [httpBatchLink({ url: '/api/trpc', transformer: superjson, maxURLLength: 4000 })] });

/** How many server conversations a pull compares (newest first). */
export const PULL_LIMIT = 50;
const PUSH_DEBOUNCE_MS = 1_500;
const STREAMING_PUSH_MS = 8_000;
const PULL_MIN_INTERVAL_MS = 15_000;

/** The thread as stored on the server: the local sync marker is not part of it. */
export function wireThread(t: Thread): Omit<Thread, 'syncedHash'> {
  const { syncedHash: _ignored, ...rest } = t;
  return rest;
}
/** FNV-1a (32 bit) of the stored form: cheap change detection, not security. */
export function threadHash(t: Thread): string {
  const s = JSON.stringify(wireThread(t));
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${(h >>> 0).toString(36)}.${s.length.toString(36)}`;
}
export const isDirty = (t: Thread) => t.syncedHash !== threadHash(t);

/** Sync turned off for this page (the platform has no conversation storage, or the user is signed out). */
let disabled = false;
const isFatal = (e: unknown) => ['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN'].includes((e as { data?: { code?: string } | null })?.data?.code ?? '');

export interface PushOutcome { id: string; hash: string; dropped: boolean; ok: boolean }

/** Send one conversation. `ok: false` = not stored (network / too large); `dropped` = its project is gone. */
export async function pushThread(t: Thread): Promise<PushOutcome> {
  const hash = threadHash(t);
  if (disabled) return { id: t.id, hash, dropped: false, ok: false };
  try {
    const r = await client.chats.put.mutate({ id: t.id, title: t.title.slice(0, 300), projectId: t.projectId || null, createdAt: Math.max(0, Math.round(t.createdAt)), updatedAt: Math.max(0, Math.round(t.updatedAt)), data: wireThread(t) });
    return { id: t.id, hash, dropped: r.dropped, ok: true };
  } catch (e) {
    if (isFatal(e)) disabled = true;
    // too large / invalid: remember the hash anyway so the same content is not re-sent in a loop
    const bad = (e as { data?: { code?: string } | null })?.data?.code === 'BAD_REQUEST';
    return { id: t.id, hash, dropped: false, ok: bad };
  }
}

export async function removeRemote(id: string): Promise<void> {
  if (disabled) return;
  try { await client.chats.remove.mutate({ id }); } catch (e) { if (isFatal(e)) disabled = true; }
}

/** Per-conversation debounced push; `onDone` receives the outcome (to record `syncedHash` / drop the conversation). */
export function makePusher(onDone: (o: PushOutcome) => void) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const latest = new Map<string, Thread>();
  const flush = async (id: string) => {
    timers.delete(id);
    const t = latest.get(id); latest.delete(id);
    if (t && isDirty(t)) onDone(await pushThread(t));
  };
  return {
    schedule(t: Thread) {
      latest.set(t.id, t);
      // an answer still streaming is sent every few seconds, not on every chunk; the final state follows when it ends
      const wait = t.messages.some((m) => m.streaming) ? STREAMING_PUSH_MS : PUSH_DEBOUNCE_MS;
      if (!timers.has(t.id)) timers.set(t.id, setTimeout(() => void flush(t.id), wait));
    },
    /** Send what is pending now (page hidden / closing). */
    flushAll() { for (const [id, timer] of timers) { clearTimeout(timer); void flush(id); } },
    cancel(id: string) { const x = timers.get(id); if (x) clearTimeout(x); timers.delete(id); latest.delete(id); },
  };
}

export interface PullResult { upserts: Thread[]; removed: string[]; push: Thread[] }

/**
 * Compare the server with `local` (pure apart from the fetches). `sanitize` turns stored JSON into threads.
 * Returns what to add / replace locally, what to delete locally and which local conversations to send.
 */
export async function pullChanges(local: Thread[], sanitize: (raw: unknown) => Thread[]): Promise<PullResult | null> {
  if (disabled) return null;
  let server: { id: string; updatedAt: number }[];
  try { server = (await client.chats.list.query({ limit: PULL_LIMIT })).items; } catch (e) { if (isFatal(e)) disabled = true; return null; }
  const byId = new Map(server.map((s) => [s.id, s]));
  const localById = new Map(local.map((t) => [t.id, t]));
  const complete = server.length < PULL_LIMIT;
  const oldest = server.length ? Math.min(...server.map((s) => s.updatedAt)) : Infinity;
  const fetchIds = server.filter((s) => { const l = localById.get(s.id); return !l || (l.updatedAt < s.updatedAt && !l.messages.some((m) => m.streaming)); }).map((s) => s.id);
  const removed: string[] = [];
  const push: Thread[] = [];
  for (const l of local) {
    const s = byId.get(l.id);
    if (!s) {
      // The server acknowledged exactly this copy (not dirty ⇒ its updatedAt is the server's) and it is no longer
      // there although it would be in the window: deleted on another browser, or its project was deleted.
      // A copy with unsent changes is never removed: it is sent (again) instead.
      const acknowledged = l.syncedHash !== undefined && !isDirty(l);
      const inWindow = complete || l.updatedAt >= oldest;
      if (acknowledged && inWindow && !l.messages.some((m) => m.streaming)) removed.push(l.id);
      else if (!acknowledged) push.push(l);
    } else if (l.updatedAt > s.updatedAt || (l.updatedAt === s.updatedAt && isDirty(l))) push.push(l);
  }
  const upserts: Thread[] = [];
  for (let i = 0; i < fetchIds.length; i += 50) {
    try {
      const got = (await client.chats.get.query({ ids: fetchIds.slice(i, i + 50) })).items;
      for (const g of got) {
        const t = sanitize([g.data])[0];
        if (t && t.id === g.id) upserts.push({ ...t, syncedHash: threadHash(t) });
      }
    } catch { /* keep what we have; the next pull retries */ }
  }
  return { upserts, removed, push };
}

/** One pull at a time per owner, at most every PULL_MIN_INTERVAL_MS unless forced. */
const lastPull = new Map<string, number>();
const inFlight = new Map<string, Promise<unknown>>();
export function throttled<T>(owner: string, force: boolean, run: () => Promise<T>): Promise<T | null> {
  const busy = inFlight.get(owner) as Promise<T> | undefined;
  if (busy) return busy;
  if (!force && Date.now() - (lastPull.get(owner) ?? 0) < PULL_MIN_INTERVAL_MS) return Promise.resolve(null);
  lastPull.set(owner, Date.now());
  const p = run().finally(() => inFlight.delete(owner));
  inFlight.set(owner, p);
  return p;
}

/** Apply a pull to a list (replace newer, add missing, drop removed), newest first. */
export function mergeThreads(all: Thread[], upserts: Thread[], removed: string[]): Thread[] {
  const gone = new Set(removed);
  const map = new Map(all.filter((t) => !gone.has(t.id)).map((t) => [t.id, t]));
  for (const u of upserts) {
    const cur = map.get(u.id);
    if (!cur || (cur.updatedAt <= u.updatedAt && !cur.messages.some((m) => m.streaming))) map.set(u.id, u);
  }
  return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
