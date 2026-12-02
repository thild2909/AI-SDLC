'use client';
/** Workspace conversations, persisted in this browser's localStorage (no server-side chat storage yet). */
import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_CHAT_OPTIONS, normalizeOptions, type ChatOptions } from '../../lib/chat';
import type { PendingAttachment } from './attachments';
import type { Thread } from './types';

const LEGACY_KEY = 'msn.workspace.threads.v1';
/** Per tenant + user, so another account signing in on the same browser never sees these threads. */
const keyFor = (owner: string) => `msn.workspace.threads.v2:${owner}`;
const MAX_THREADS = 50;
/** Fired (detail = owner) after every save, so the sidebar's Recents stay live in the same tab. */
const THREADS_EVENT = 'msn:threads';
/** Fired (detail = { owner, id }) by the sidebar to delete a conversation; the open workspace drops it from state. */
const THREAD_REMOVE_EVENT = 'msn:thread-remove';
/** A proposal not confirmed within this window is expired: the platform state it was based on may have changed. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * After a reload: an answer that runs on the server (runId) stays live and is re-attached; an older answer without a run
 * and any confirmation in flight were interrupted: never leave a spinner forever, never confirm stale proposals.
 */
export function recoverThreads(threads: Thread[], now = Date.now()): Thread[] {
  return threads.map((t) => ({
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

function load(owner: string): Thread[] {
  try {
    localStorage.removeItem(LEGACY_KEY); // v1 was shared by every account on this browser
    const raw = localStorage.getItem(keyFor(owner));
    return recoverThreads(raw ? (JSON.parse(raw) as Thread[]) : []);
  } catch { return []; }
}

export function useThreads(owner: string) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => { setThreads(load(owner)); setReady(true); }, [owner]);
  useEffect(() => {
    if (!ready) return;
    try { localStorage.setItem(keyFor(owner), JSON.stringify(threads.slice(0, MAX_THREADS))); } catch { /* quota: ignore */ }
    window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
  }, [threads, ready, owner]);
  // A conversation deleted from the sidebar's Recents while this workspace is open.
  useEffect(() => {
    const onRemove = (e: Event) => {
      const d = (e as CustomEvent<{ owner: string; id: string }>).detail;
      if (d?.owner === owner) setThreads((all) => all.filter((t) => t.id !== d.id));
    };
    window.addEventListener(THREAD_REMOVE_EVENT, onRemove);
    return () => window.removeEventListener(THREAD_REMOVE_EVENT, onRemove);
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
  const remove = useCallback((id: string) => setThreads((all) => all.filter((t) => t.id !== id)), []);
  return { threads, ready, upsert, create, remove };
}

export interface RecentThread { id: string; title: string; updatedAt: number; streaming: boolean; projectId?: string | undefined }

/** Read-only view of the owner's conversations for the sidebar's Recents (same localStorage store as useThreads). */
export function useRecentThreads(owner: string | null, limit = 50) {
  const [items, setItems] = useState<RecentThread[]>([]);
  useEffect(() => {
    if (!owner) { setItems([]); return; }
    const read = () => {
      try {
        const raw = localStorage.getItem(keyFor(owner));
        const all = raw ? (JSON.parse(raw) as Thread[]) : [];
        setItems(all.slice(0, limit).map((t) => ({ id: t.id, title: t.title || 'Untitled', updatedAt: t.updatedAt, streaming: t.messages.some((m) => m.streaming), projectId: t.projectId || undefined })));
      } catch { setItems([]); }
    };
    read();
    const onLocal = (e: Event) => { if ((e as CustomEvent<string>).detail === owner) read(); };
    const onStorage = (e: StorageEvent) => { if (e.key === keyFor(owner)) read(); };
    window.addEventListener(THREADS_EVENT, onLocal);
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener(THREADS_EVENT, onLocal); window.removeEventListener('storage', onStorage); };
  }, [owner, limit]);
  const remove = useCallback((id: string) => {
    if (!owner) return;
    try {
      const raw = localStorage.getItem(keyFor(owner));
      const all = raw ? (JSON.parse(raw) as Thread[]) : [];
      localStorage.setItem(keyFor(owner), JSON.stringify(all.filter((t) => t.id !== id)));
    } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent(THREAD_REMOVE_EVENT, { detail: { owner, id } }));
    window.dispatchEvent(new CustomEvent(THREADS_EVENT, { detail: owner }));
  }, [owner]);
  return { items, remove };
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
