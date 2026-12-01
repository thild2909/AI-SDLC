'use client';
/** Plugin catalog for the current user: GET /api/plugins (skills + connectors) merged with this browser's chat options. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ChatOptions } from '@/lib/chat';
import { buildCatalog, type PluginCatalog, type PluginEntry } from '@/lib/plugins';

export const PLUGINS_QUERY_KEY = ['console', 'plugins'] as const;

async function fetchCatalog(): Promise<PluginCatalog> {
  const r = await fetch('/api/plugins', { cache: 'no-store' });
  if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`);
  return (await r.json()) as PluginCatalog;
}

export function usePlugins(options: ChatOptions, enabled = true) {
  const q = useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: fetchCatalog, enabled, staleTime: 30_000 });
  const entries: PluginEntry[] = useMemo(() => buildCatalog(q.data ?? { skills: [], connectors: [] }, options), [q.data, options]);
  return { catalog: q.data, entries, loading: q.isLoading, error: q.error as Error | null, refetch: q.refetch };
}

export function useRefreshPlugins() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY });
}
