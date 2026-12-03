'use client';
/**
 * Claude-style project home: start a conversation scoped to this project, and list the project's conversations
 * (the same browser store as the sidebar, components/workspace/store.ts). Sending hands the prompt to the AI Workspace
 * with `?project=`, so the new conversation is created inside this project's folder.
 */
import { Loader2, MessageSquare } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useAttachments } from '@/components/workspace/attachments';
import { ComposerBar } from '@/components/workspace/composer-bar';
import { Composer } from '@/components/workspace/controls';
import { setHandoff, useChatOptions, useRecentThreads } from '@/components/workspace/store';
import { formatRelative } from '@/lib/format';
import type { AgentMode } from '@/lib/nav';

export function ProjectChats({ owner, projectId, projectName, canChat }: { owner: string; projectId: string; projectName: string; canChat: boolean }) {
  const router = useRouter();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<AgentMode>('supervised');
  const files = useAttachments();
  const { options, update } = useChatOptions();
  const { items } = useRecentThreads(owner);
  const chats = items.filter((t) => t.projectId === projectId);
  const go = () => {
    const attached = files.take();
    if (!text.trim() && !attached.length) return;
    setHandoff(attached);
    const p = new URLSearchParams({ q: text, mode, project: projectId, ...(attached.length ? { files: '1' } : {}) });
    router.push(`/workspace?${p.toString()}`);
  };
  return (
    <section aria-labelledby="h-chats" className="mb-10">
      <h2 id="h-chats" className="sr-only">Chats in {projectName}</h2>
      {canChat ? (
        <Composer
          value={text} onChange={setText} onSubmit={go}
          placeholder={`Start a chat in ${projectName}…`}
          attachments={files.files} onFiles={(f) => void files.add(f)} onRemoveAttachment={files.remove} notice={files.notice} onDismissNotice={files.dismiss}
          plus={{ options, onOptions: update, ...(files.canScreenshot ? { onScreenshot: () => void files.screenshot() } : {}) }}
        />
      ) : null}
      {canChat ? <ComposerBar owner={owner} projects={[{ projectId, name: projectName }]} projectId={projectId} mode={mode} onMode={setMode} /> : null}
      <div className="mt-6">
        <p className="mb-2 text-sm font-medium">Chats <span className="muted font-normal tabular-nums">{chats.length}</span></p>
        {chats.length === 0 ? (
          <p className="muted text-sm">No chats in this project yet. Conversations you start here stay in this project. Pin the project to keep it in the sidebar.</p>
        ) : (
          <ul className="divide-y divide-zinc-100 rounded-xl border border-line dark:divide-zinc-800 dark:border-line-dark">
            {chats.map((t) => (
              <li key={t.id}>
                <Link href={`/workspace?t=${encodeURIComponent(t.id)}`} className="flex items-center gap-3 px-4 py-3 text-inherit no-underline hover:bg-hover dark:hover:bg-hover-dark">
                  {t.streaming ? <Loader2 className="size-4 shrink-0 animate-spin text-brand-600" aria-label="running" />
                    : <MessageSquare className="size-4 shrink-0 text-zinc-400" strokeWidth={1.75} aria-hidden />}
                  <span className="min-w-0 flex-1 truncate font-medium">{t.title}</span>
                  <time dateTime={new Date(t.updatedAt).toISOString()} className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400">{formatRelative(new Date(t.updatedAt).toISOString())}</time>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
