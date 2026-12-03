'use client';
/**
 * Pinned projects section of the app sidebar (components/nav.tsx): projects the user pinned (project page "Pin"); a
 * row opens the project, whose page lists its chats. Conversations themselves are listed on the AI Workspace page
 * (components/workspace/recents.tsx), not in the sidebar. Data: the browser's workspace store, per tenant + user.
 */
import { ChevronDown, FolderClosed, PinOff } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { trpc } from '@/lib/trpc/react';
import { usePinnedProjects } from '@/components/workspace/store';
import { MenuItem, ROW, RowMenu } from '@/components/workspace/recents';

const OPEN_KEY = 'msn.sidebar.chatSections';

const LABEL = 'flex h-7 w-full items-center gap-1 rounded-md px-2.5 text-caption font-medium text-zinc-500 transition-colors hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-50';

/** `onNavigate`: a row was followed (closes the mobile drawer). */
export function SidebarChats({ owner, canSeeProjects, onNavigate }: { owner: string; canSeeProjects: boolean; onNavigate?: () => void }) {
  const path = usePathname();
  const { pins, setPinned } = usePinnedProjects(owner);
  const projects = trpc.projects.list.useQuery(undefined, { enabled: canSeeProjects, staleTime: 60_000, retry: false });
  const projectList = projects.data?.items ?? [];
  const [open, setOpen] = useState<Record<string, boolean>>({});
  useEffect(() => { try { setOpen(JSON.parse(localStorage.getItem(OPEN_KEY) ?? '{}') as Record<string, boolean>); } catch { /* ignore */ } }, []);
  const toggle = (k: string) => setOpen((o) => {
    const next = { ...o, [k]: !(o[k] ?? true) };
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });

  // A pinned project the user can no longer see (deleted / access removed) is hidden once the list has loaded.
  const pinned = pins.map((id) => ({ id, name: projectList.find((p) => p.projectId === id)?.name }))
    .filter((p) => p.name !== undefined || !projects.isSuccess);
  const pinnedOpen = open.pinned ?? true;

  return (
    <>
      {canSeeProjects && pinned.length > 0 ? (
        <div className="mt-5">
          <button type="button" onClick={() => toggle('pinned')} aria-expanded={pinnedOpen} className={LABEL}>
            <span>Pinned</span><ChevronDown className={`size-3.5 transition-transform duration-150 ${pinnedOpen ? '' : '-rotate-90'}`} aria-hidden />
          </button>
          {pinnedOpen ? (
            <ul className="space-y-px">
              {pinned.map((p) => {
                const href = `/projects/${encodeURIComponent(p.id)}`;
                const on = path === href || path.startsWith(`${href}/`);
                return (
                  <li key={p.id} className="group relative">
                    <Link href={href} onClick={onNavigate} aria-current={on ? 'page' : undefined} className={`${ROW} pr-9`} title={p.name ?? p.id}>
                      <FolderClosed className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden />
                      <span className="flex-1 truncate">{p.name ?? 'Loading…'}</span>
                    </Link>
                    <RowMenu label={`Options for ${p.name ?? 'project'}`}>
                      {(close) => <MenuItem icon={<PinOff className="size-3.5" aria-hidden />} onClick={() => { setPinned(p.id, false); close(); }}>Unpin</MenuItem>}
                    </RowMenu>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

