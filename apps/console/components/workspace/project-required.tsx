'use client';
/**
 * Every new conversation belongs to a project (its history, work items and deletion stay together). Shown when the
 * user sends a new chat without one: pick an existing project, or (lead / admin) create one right here. Picking or
 * creating continues the send the user started.
 */
import { FolderClosed, FolderPlus, X } from 'lucide-react';
import Link from 'next/link';
import { useId, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

/** The message shown when a new chat has no project (exported for tests and other entry points). */
export const PROJECT_REQUIRED_MESSAGE = 'Choose a project for this chat';

export function ProjectRequired({ projects, canCreate, onPick, onDismiss }: {
  projects: { projectId: string; name: string }[]; canCreate: boolean; onPick: (projectId: string) => void; onDismiss: () => void;
}) {
  const utils = trpc.useUtils();
  const [name, setName] = useState('');
  const nameId = useId();
  const create = trpc.projects.create.useMutation({
    onSuccess: async (p) => { await utils.projects.list.invalidate(); onPick(p.projectId); },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); if (name.trim()) create.mutate({ name: name.trim() }); };
  return (
    <div role="alert" className="mt-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-100">
      <div className="flex items-start gap-2">
        <FolderClosed className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{PROJECT_REQUIRED_MESSAGE}</p>
          <p className="mt-0.5 text-amber-900/80 dark:text-amber-200/80">
            Every new chat belongs to a project, so its history, work items and agents stay together.
            {projects.length ? ' Pick one below or with the project button under the prompt.' : ''}
            {canCreate ? ' You can also create a new project.' : projects.length ? '' : ' There is no project you can use yet: ask a lead or an admin to create one.'}
          </p>
          {projects.length ? (
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Projects">
              {projects.slice(0, 8).map((p) => (
                <li key={p.projectId}>
                  <button type="button" className="chip !rounded-full bg-white !px-3 dark:bg-zinc-900" onClick={() => onPick(p.projectId)}>
                    <FolderClosed className="size-3.5 text-zinc-500" aria-hidden />{p.name}
                  </button>
                </li>
              ))}
              {projects.length > 8 ? <li><Link href="/projects" className="chip !rounded-full !px-3 no-underline">All projects…</Link></li> : null}
            </ul>
          ) : null}
          {canCreate ? (
            <form onSubmit={submit} className="mt-2 flex flex-wrap items-center gap-2" aria-label="Create a project for this chat">
              <label htmlFor={nameId} className="sr-only">New project name</label>
              <input id={nameId} value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder="New project name" className="h-8 min-w-0 flex-1 bg-white text-sm dark:bg-zinc-900" />
              <button className="btn h-8 text-xs" disabled={!name.trim() || create.isPending}><FolderPlus className="size-3.5" aria-hidden />{create.isPending ? 'Creating…' : 'Create & use'}</button>
              <MutationStatus error={create.error} pending={false} />
            </form>
          ) : null}
        </div>
        <button type="button" className="grid size-6 shrink-0 place-items-center rounded-md hover:bg-amber-100 dark:hover:bg-amber-900/50" aria-label="Dismiss" onClick={onDismiss}><X className="size-3.5" aria-hidden /></button>
      </div>
    </div>
  );
}
