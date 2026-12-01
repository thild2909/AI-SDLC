'use client';
/** Workspace conversations, persisted in this browser's localStorage (no server-side chat storage yet). */
import { useCallback, useEffect, useState } from 'react';
import type { Thread } from './types';

const KEY = 'msn.workspace.threads.v1';
const MAX_THREADS = 50;

function load(): Thread[] {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as Thread[]) : [];
    // a reload interrupts any stream: never leave a message spinning forever
    return parsed.map((t) => ({ ...t, messages: t.messages.map((m) => (m.streaming ? { ...m, streaming: false, status: undefined, error: m.error ?? 'Interrupted (page reloaded).' } : m)) }));
  } catch { return []; }
}

export function useThreads() {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [ready, setReady] = useState(false);
  useEffect(() => { setThreads(load()); setReady(true); }, []);
  useEffect(() => {
    if (!ready) return;
    try { localStorage.setItem(KEY, JSON.stringify(threads.slice(0, MAX_THREADS))); } catch { /* quota: ignore */ }
  }, [threads, ready]);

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
