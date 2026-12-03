'use client';
/**
 * Workspace conversations: a local cache in this browser's localStorage, synced with the platform (chat-sync.ts,
 * core.chat_threads) so they follow the user to every browser and stay in their project.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { makePusher, mergeThreads, pullChanges, pushThread, removeRemote, throttled, type PushOutcome } from './chat-sync';
import { DEFAULT_CHAT_OPTIONS, normalizeOptions, type ChatOptions } from '../../lib/chat';
import type { PendingAttachment } from './attachments';
import type { QueuedPrompt, Thread, UiMessage } from './types';

const LEGACY_KEY = 'msn.workspace.threads.v1';
/** Per tenant + user, so another account signing in on the same browser never sees these threads. */
const keyFor = (owner: string) => `msn.workspace.threads.v2:${owner}`;
const MAX_THREADS = 50;
/** Fired (detail = owner) after every save, so the workspace chats column and the sidebar stay live in the same tab. */
const THREADS_EVENT = 'msn:threads';
/** Fired (detail = { owner, id }) by the sidebar to delete a conversation; the open workspace drops it from state. */
const THREAD_REMOVE_EVENT = 'msn:thread-remove';
/** Fired (detail = { owner, id, patch }) by the sidebar / chats page to rename or move a conversation; the open workspace applies it. */
const THREAD_PATCH_EVENT = 'msn:thread-patch';
/** Fields a conversation can be changed in from outside the workspace. */
export type ThreadPatch = Partial<Pick<Thread, 'title' | 'projectId' | 'syncedHash'>>;
/** Fired (detail = { owner, upserts, removed }) after a server pull changed the stored conversations. */
const THREADS_MERGED_EVENT = 'msn:threads-merged';
/** A proposal not confirmed within this window is expired: the platform state it was based on may have changed. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * After a reload: an answer that runs on the server (runId) stays live and is re-attached; an older answer without a run
 * and any confirmation in flight were interrupted: never leave a spinner forever, never confirm stale proposals.
 */
export function recoverThreads(threads: Thread[], now = Date.now()): Thread[] {
  return sanitizeThreads(threads).map((t) => ({
    ...t,
    messages: t.messages.map((m) => {
      // Threads saved before error codes existed: the old interruption text gets its code (→ Retry / Continue).
      const legacy = !m.streaming && !m.errorCode && /^Interrupted \(page reloaded\)/.test(m.error ?? '') ? { ...m, errorCode: 'INTERRUPTED' } : m;
      // An answer with a server-side run keeps running without this page: it is re-attached (Workspace), not cut off.
      const msg = legacy.streaming && legacy.runId
        ? { ...legacy, status: 'Reconnecting to the running answer…' }
        : legacy.streaming ? { ...legacy, streaming: false, status: undefined, error: legacy.error ?? 'The page was reloaded before the answer finished.', errorCode: legacy.errorCode ?? 'INTERRUPTED' } : legacy;
      if (!msg.proposals.some((p) => p.state === 'running' || p.state === 'pending')) return msg;
      return {
        ...msg,
        proposals: msg.proposals.map((p) => {
          if (p.state === 'running') return { ...p, state: 'failed' as const, result: 'Interrupted by a page reload: it may or may not have reached the platform. Check before retrying.' };
          if (p.state === 'pending' && now - (p.at ?? t.updatedAt) > PROPOSAL_TTL_MS) return { ...p, state: 'failed' as const, expired: true, result: 'Expired: the platform may have changed since it was proposed.' };
          return p;
        }),
      };
    }),
  }));
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Stored conversations come from an older (or newer) page version, or a hand-edited / truncated store: drop what cannot
 * be rendered and fill missing lists, so a bad entry never crashes the workspace on every load.
 */
export function sanitizeThreads(raw: unknown): Thread[] {
  if (!Array.isArray(raw)) return [];
  const out: Thread[] = [];
  for (const t of raw) {
    if (!isObj(t) || typeof t.id !== 'string' || !Array.isArray(t.messages)) continue;
    const messages = (t.messages as unknown[]).filter((m): m is Record<string, unknown> => isObj(m) && typeof m.id === 'string' && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => ({
        ...m,
        text: typeof m.text === 'string' ? m.text : '',
        tools: Array.isArray(m.tools) ? (m.tools as unknown[]).filter(isObj) : [],
        proposals: Array.isArray(m.proposals) ? (m.proposals as unknown[]).filter((p) => isObj(p) && isObj(p.action) && typeof p.id === 'string') : [],
        ...(m.asks !== undefined ? { asks: Array.isArray(m.asks) ? (m.asks as unknown[]).filter((a) => isObj(a) && Array.isArray(a.questions)) : [] } : {}),
      })) as unknown as Thread['messages'];
    const queue = Array.isArray(t.queue) ? (t.queue as unknown[]).filter((q) => isObj(q) && typeof q.text === 'string' && typeof q.id === 'string') as unknown as Thread['queue'] : undefined;
    out.push({
      ...(t as unknown as Thread),
      title: typeof t.title === 'string' ? t.title : 'Untitled',
      createdAt: typeof t.createdAt === 'number' ? t.createdAt : 0,
      updatedAt: typeof t.updatedAt === 'number' ? t.updatedAt : 0,
      mode: t.mode === 'autonomous' ? 'autonomous' : 'supervised',
      messages,
      queue,
    });
  }
  return out;
}

/** Cancel a server run (Stop / conversation deleted). Retried: a lost cancel would leave the agent working. */
export async function cancelRun(runId: string): Promise<void> {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`/api/chat/runs/${encodeURIComponent(runId)}`, { method: 'DELETE', keepalive: true });
      if (r.ok || r.status === 401 || r.status === 403 || r.status === 400) return;
    } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 1_000 * (i + 1)));
  }
}

/** A card still waiting for the user (or executing) on this message. */
export function hasOpenCards(m: UiMessage | undefined): boolean {
  return !!m && (m.proposals.some((p) => p.state === 'pending' || p.state === 'running') || (m.asks ?? []).some((a) => a.state === 'pending'));
}

/**
 * The queued prompt to send now in this conversation, or null: nothing while an answer runs; an automatic
 * continuation waits until every card of its message is settled; anything queued behind it that is not blocked (a
 * typed instruction, a recovery) goes first, the continuation stays queued.
 */
export function pickQueued(t: Thread): QueuedPrompt | null {
  if (!t.queue?.length || t.messages.some((m) => m.streaming)) return null;
  const blocked = (q: QueuedPrompt) => q.kind === 'auto' && !!q.afterMsgId && hasOpenCards(t.messages.find((m) => m.id === q.afterMsgId));
  return t.queue.find((q) => !blocked(q)) ?? null;
}

const runningRuns = (t: Thread | undefined) => (t?.messages ?? []).filter((m) => m.streaming && m.runId).map((m) => m.runId!);

function load(owner: string): Thread[] {
  try {
    localStorage.removeItem(LEGACY_KEY); // v1 was shared by every account on this browser
    const raw = localStorage.getItem(keyFor(owner));
    return recoverThreads(raw ? sanitizeThreads(JSON.parse(raw)) : []);
  } catch { return []; }
}

// ------------------------------------------------------------------ server sync (chat-sync.ts)
const removeStored = (owner: string, id: string) => {
  try { localStorage.setItem(keyFor(owner), JSON.stringify(readStored(owner).filter((t) => t.id !== id))); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent(THREAD_REMOVE_EVENT, { detail: { owner, id } }));
  window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
};
/** Record a push done outside the workspace: acknowledged hash, or the conversation dropped (its project is gone). */
function recordPush(owner: string, o: PushOutcome) {
  if (o.dropped) { removeStored(owner, o.id); return; }
  if (!o.ok) return;
  try { localStorage.setItem(keyFor(owner), JSON.stringify(readStored(owner).map((t) => (t.id === o.id ? { ...t, syncedHash: o.hash } : t)))); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent(THREAD_PATCH_EVENT, { detail: { owner, id: o.id, patch: { syncedHash: o.hash } } }));
}

/**
 * Pull the owner's conversations from the server into this browser (newer / missing ones fetched, ones deleted
 * elsewhere removed) and send the local ones the server lacks. Throttled; `force` skips the interval.
 */
export function syncConversations(owner: string, force = false) {
  return throttled(owner, force, async () => {
    const r = await pullChanges(readStored(owner), sanitizeThreads);
    if (!r) return null;
    if (r.upserts.length || r.removed.length) {
      try { localStorage.setItem(keyFor(owner), JSON.stringify(mergeThreads(readStored(owner), r.upserts, r.removed).slice(0, MAX_THREADS))); } catch { /* quota */ }
      window.dispatchEvent(new CustomEvent(THREADS_MERGED_EVENT, { detail: { owner, upserts: r.upserts, removed: r.removed } }));
      window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
    }
    await Promise.all(r.push.map(async (t) => recordPush(owner, await pushThread(t))));
    return r;
  });
}

export function useThreads(owner: string) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [ready, setReady] = useState(false);
  /** The last change came from another tab (storage event): do not write it back. */
  const fromOtherTab = useRef(false);
  // Local copy at once; `ready` after the first server pull (bounded), so a conversation opened by link (?t=) from
  // another browser is there before the workspace decides what to open.
  useEffect(() => {
    let alive = true;
    setReady(false);
    setThreads(load(owner));
    const wait = new Promise((res) => setTimeout(res, 3_000));
    void Promise.race([syncConversations(owner, true).catch(() => null), wait]).then(() => {
      if (!alive) return;
      setThreads((cur) => mergeThreads(cur, load(owner), []));
      setReady(true);
    });
    return () => { alive = false; };
  }, [owner]);
  // Push every changed conversation (debounced; the hash check at send time skips unchanged ones).
  const pusher = useRef<ReturnType<typeof makePusher> | null>(null);
  if (!pusher.current) {
    pusher.current = makePusher((o) => setThreads((all) => (o.dropped ? all.filter((t) => t.id !== o.id)
      : o.ok ? all.map((t) => (t.id === o.id && t.syncedHash !== o.hash ? { ...t, syncedHash: o.hash } : t)) : all)));
  }
  const seen = useRef(new Map<string, Thread>());
  useEffect(() => {
    if (!ready) return;
    for (const t of threads.slice(0, MAX_THREADS)) if (seen.current.get(t.id) !== t) pusher.current!.schedule(t);
    seen.current = new Map(threads.map((t) => [t.id, t]));
  }, [threads, ready]);
  // Pulled from the server (this tab or the sidebar): merge into the open state.
  useEffect(() => {
    const onMerged = (e: Event) => {
      const d = (e as CustomEvent<{ owner: string; upserts: Thread[]; removed: string[] }>).detail;
      if (d?.owner === owner) setThreads((all) => mergeThreads(all, recoverThreads(d.upserts), d.removed));
    };
    const onVisible = () => { if (document.visibilityState === 'hidden') pusher.current?.flushAll(); else void syncConversations(owner); };
    window.addEventListener(THREADS_MERGED_EVENT, onMerged);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pagehide', pusher.current!.flushAll);
    return () => {
      window.removeEventListener(THREADS_MERGED_EVENT, onMerged);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pagehide', pusher.current!.flushAll);
    };
  }, [owner]);
  // Another tab of this browser changed the conversations: take its version, so neither tab overwrites the other's
  // messages with a stale copy (each tab saves on every change, so the stored copy is always the newest).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== keyFor(owner) || e.newValue === null) return;
      try { const next = sanitizeThreads(JSON.parse(e.newValue)); fromOtherTab.current = true; setThreads(next); } catch { /* ignore */ }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [owner]);
  useEffect(() => {
    if (!ready) return;
    if (fromOtherTab.current) { fromOtherTab.current = false; window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner })); return; }
    try { localStorage.setItem(keyFor(owner), JSON.stringify(threads.slice(0, MAX_THREADS))); } catch { /* quota: ignore */ }
    window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
  }, [threads, ready, owner]);
  // A conversation deleted from the chats list while this workspace is open.
  useEffect(() => {
    const onRemove = (e: Event) => {
      const d = (e as CustomEvent<{ owner: string; id: string }>).detail;
      if (d?.owner === owner) setThreads((all) => all.filter((t) => t.id !== d.id));
    };
    // Renamed / moved to a project from the sidebar: same in place change (no reordering).
    const onPatch = (e: Event) => {
      const d = (e as CustomEvent<{ owner: string; id: string; patch: ThreadPatch }>).detail;
      if (d?.owner === owner) setThreads((all) => all.map((t) => (t.id === d.id ? { ...t, ...d.patch } : t)));
    };
    window.addEventListener(THREAD_REMOVE_EVENT, onRemove);
    window.addEventListener(THREAD_PATCH_EVENT, onPatch);
    return () => { window.removeEventListener(THREAD_REMOVE_EVENT, onRemove); window.removeEventListener(THREAD_PATCH_EVENT, onPatch); };
  }, [owner]);

  const upsert = useCallback((id: string, fn: (t: Thread) => Thread) => {
    setThreads((all) => {
      const i = all.findIndex((t) => t.id === id);
      if (i < 0) return all;
      const next = fn(all[i]!);
      return [next, ...all.slice(0, i), ...all.slice(i + 1)];
    });
  }, []);
  const create = useCallback((t: Thread) => setThreads((all) => [t, ...all]), []);
  const remove = useCallback((id: string) => {
    pusher.current?.cancel(id);
    void removeRemote(id);
    setThreads((all) => {
      for (const runId of runningRuns(all.find((t) => t.id === id))) void cancelRun(runId);
      return all.filter((t) => t.id !== id);
    });
  }, []);
  /** Rename in place (does not move the conversation to the top of the history). */
  const rename = useCallback((id: string, title: string) => setThreads((all) => all.map((t) => (t.id === id ? { ...t, title } : t))), []);
  return { threads, ready, upsert, create, remove, rename };
}

export interface RecentThread { id: string; title: string; updatedAt: number; streaming: boolean; projectId?: string | undefined }

const readStored = (owner: string): Thread[] => {
  try { const raw = localStorage.getItem(keyFor(owner)); return sanitizeThreads(raw ? JSON.parse(raw) : []); } catch { return []; }
};

/**
 * Read-only live view of the owner's stored conversations, for the workspace chats column, the chats page and project pages
 * (same localStorage store as useThreads; never writes back what it read, so it cannot clobber the open workspace).
 * `remove` / `patch` change the store and tell an open workspace to do the same.
 */
export function useStoredThreads(owner: string | null) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!owner) { setThreads([]); return; }
    const read = () => { setThreads(readStored(owner)); setReady(true); };
    read();
    void syncConversations(owner); // pages without the workspace (sidebar, project, chats) see the server's copies too
    const onLocal = (e: Event) => { if ((e as CustomEvent<string>).detail === owner) read(); };
    const onStorage = (e: StorageEvent) => { if (e.key === keyFor(owner)) read(); };
    window.addEventListener(THREADS_EVENT, onLocal);
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener(THREADS_EVENT, onLocal); window.removeEventListener('storage', onStorage); };
  }, [owner]);
  const remove = useCallback((id: string) => {
    if (!owner) return;
    try {
      const all = readStored(owner);
      // Deleting a conversation also stops its answers still running on the server (nobody could see them any more).
      for (const runId of runningRuns(all.find((t) => t.id === id))) void cancelRun(runId);
      localStorage.setItem(keyFor(owner), JSON.stringify(all.filter((t) => t.id !== id)));
    } catch { /* ignore */ }
    void removeRemote(id);
    window.dispatchEvent(new CustomEvent(THREAD_REMOVE_EVENT, { detail: { owner, id } }));
    window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
  }, [owner]);
  const patch = useCallback((id: string, change: ThreadPatch) => {
    if (!owner) return;
    try {
      const all = readStored(owner);
      localStorage.setItem(keyFor(owner), JSON.stringify(all.map((t) => (t.id === id ? { ...t, ...change } : t))));
    } catch { /* ignore */ }
    // stored on the server too (an open workspace would also send it; the server keeps one copy)
    const changed = readStored(owner).find((t) => t.id === id);
    if (changed) void pushThread(changed).then((o) => recordPush(owner, o));
    window.dispatchEvent(new CustomEvent(THREAD_PATCH_EVENT, { detail: { owner, id, patch: change } }));
    window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
  }, [owner]);
  return { threads, ready, remove, patch };
}

/** Summary rows of the stored conversations, newest first. `limit` defaults to everything this browser keeps. */
export function useRecentThreads(owner: string | null, limit = MAX_THREADS) {
  const { threads, remove, patch } = useStoredThreads(owner);
  const items: RecentThread[] = [...threads].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
    .map((t) => ({ id: t.id, title: t.title || 'Untitled', updatedAt: t.updatedAt, streaming: t.messages.some((m) => m.streaming), projectId: t.projectId || undefined }));
  return { items, remove, patch };
}

const pinsKey = (owner: string) => `msn.sidebar.pinnedProjects.v1:${owner}`;
const PINS_EVENT = 'msn:pins';

/**
 * A deleted project leaves nothing in this browser: its conversations (and their answers still running on the
 * server) and its sidebar pin are removed. Returns how many conversations were removed.
 */
export function forgetProjectLocally(owner: string, projectId: string): number {
  let removed = 0;
  try {
    const all = readStored(owner);
    const gone = all.filter((t) => t.projectId === projectId);
    for (const t of gone) for (const runId of runningRuns(t)) void cancelRun(runId);
    removed = gone.length;
    if (removed) localStorage.setItem(keyFor(owner), JSON.stringify(all.filter((t) => t.projectId !== projectId)));
    for (const t of gone) window.dispatchEvent(new CustomEvent(THREAD_REMOVE_EVENT, { detail: { owner, id: t.id } }));
    const pins = JSON.parse(localStorage.getItem(pinsKey(owner)) ?? '[]') as unknown;
    if (Array.isArray(pins) && pins.includes(projectId)) localStorage.setItem(pinsKey(owner), JSON.stringify(pins.filter((p) => p !== projectId)));
  } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
  window.dispatchEvent(new CustomEvent(PINS_EVENT, { detail: owner }));
  return removed;
}

/** Projects pinned to the sidebar (Claude-style "Pinned"), per tenant + user in this browser, in pin order. */
export function usePinnedProjects(owner: string | null) {
  const [pins, setPins] = useState<string[]>([]);
  useEffect(() => {
    if (!owner) { setPins([]); return; }
    const read = () => {
      try { const v = JSON.parse(localStorage.getItem(pinsKey(owner)) ?? '[]') as unknown; setPins(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []); } catch { setPins([]); }
    };
    read();
    const onLocal = (e: Event) => { if ((e as CustomEvent<string>).detail === owner) read(); };
    const onStorage = (e: StorageEvent) => { if (e.key === pinsKey(owner)) read(); };
    window.addEventListener(PINS_EVENT, onLocal);
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener(PINS_EVENT, onLocal); window.removeEventListener('storage', onStorage); };
  }, [owner]);
  const setPinned = useCallback((projectId: string, pinned: boolean) => {
    if (!owner) return;
    try {
      const raw = JSON.parse(localStorage.getItem(pinsKey(owner)) ?? '[]') as unknown;
      const cur = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
      const next = pinned ? [...cur.filter((x) => x !== projectId), projectId] : cur.filter((x) => x !== projectId);
      localStorage.setItem(pinsKey(owner), JSON.stringify(next));
    } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent(PINS_EVENT, { detail: owner }));
  }, [owner]);
  return { pins, setPinned };
}

const OPTIONS_KEY = 'msn.workspace.options.v1';

/** Composer "+" menu switches (web search, memory, plugins): a per-browser preference shared by home and workspace. */
export function useChatOptions() {
  const [options, setOptions] = useState<ChatOptions>(DEFAULT_CHAT_OPTIONS);
  useEffect(() => {
    try { const raw = localStorage.getItem(OPTIONS_KEY); if (raw) setOptions(normalizeOptions(JSON.parse(raw) as Partial<ChatOptions>)); } catch { /* ignore */ }
  }, []);
  const update = useCallback((fn: (o: ChatOptions) => ChatOptions) => {
    setOptions((o) => {
      const next = normalizeOptions(fn(o));
      try { localStorage.setItem(OPTIONS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);
  return { options, update };
}

/**
 * Home → workspace hand-off of attachments. Files cannot travel in the URL, so they stay in memory across the
 * client-side navigation (a full reload drops them, which only loses the not-yet-sent files).
 */
let pendingHandoff: PendingAttachment[] | null = null;
export function setHandoff(files: PendingAttachment[]) { pendingHandoff = files.length ? files : null; }
export function takeHandoff(): PendingAttachment[] { const f = pendingHandoff ?? []; pendingHandoff = null; return f; }
