'use client';
/** /chats: every conversation kept in this browser ("All chats" in the workspace chats column). */
import { useRouter } from 'next/navigation';
import { trpc } from '@/lib/trpc/react';
import { ChatHistory } from './history';
import { useStoredThreads } from './store';

export function ChatsPage({ owner }: { owner: string }) {
  const router = useRouter();
  const { threads, ready, remove, patch } = useStoredThreads(owner);
  const projects = trpc.projects.list.useQuery(undefined, { staleTime: 60_000, retry: false });
  if (!ready) return <p className="muted mx-auto max-w-3xl text-sm">Loading…</p>;
  return (
    <ChatHistory threads={threads} projects={projects.data?.items ?? []} projectsLoading={projects.isLoading}
      onOpenFirst={(id) => router.push(`/workspace?t=${encodeURIComponent(id)}`)} onPatch={patch} onDelete={remove} />
  );
}
