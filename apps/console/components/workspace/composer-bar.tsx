'use client';
/**
 * The row under the composer (Claude-style): "Project ▾" on the left — a popup with search, the projects pinned to the
 * sidebar, every other project, "No project" and "New project" — and the agent mode on the right ("Supervised ▾" /
 * "Autonomous ▾", a menu of the two modes with what each one does).
 */
import { Bot, Check, ChevronDown, FolderClosed, Plus, Search, ShieldCheck, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { projectPickerSections, type PickerProject } from '@/lib/project-picker';
import type { AgentMode } from '@/lib/nav';
import { usePinnedProjects } from './store';

const TRIGGER = 'inline-flex h-7 max-w-full items-center gap-1 rounded-lg px-2 text-[13px] text-zinc-600 transition-colors hover:bg-hover hover:text-ink aria-expanded:bg-hover aria-expanded:text-ink dark:text-zinc-300 dark:hover:bg-hover-dark dark:hover:text-zinc-50 dark:aria-expanded:bg-hover-dark';
const POPUP = 'absolute z-40 rounded-xl border border-line bg-canvas p-1.5 shadow-float dark:border-line-dark dark:bg-canvas-dark';
const ITEM = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-body text-zinc-800 outline-none transition-colors hover:bg-hover focus-visible:bg-hover dark:text-zinc-200 dark:hover:bg-hover-dark dark:focus-visible:bg-hover-dark';

export interface ComposerBarProps {
  /** tenant:user, for the sidebar's pinned projects. */
  owner: string | null;
  projects: PickerProject[];
  projectsLoading?: boolean | undefined;
  projectId: string;
  /** Omit to show the project without letting it change (project page). */
  onProject?: ((id: string) => void) | undefined;
  mode: AgentMode;
  onMode: (m: AgentMode) => void;
  autonomousDisabled?: boolean | undefined;
  /** Popups open above the row (composer docked at the bottom of the page) or below it. */
  direction?: 'up' | 'down' | undefined;
  /** Shown to the right of the project picker (e.g. a hint). */
  extra?: ReactNode;
}

export function ComposerBar({ owner, projects, projectsLoading, projectId, onProject, mode, onMode, autonomousDisabled, direction = 'down', extra }: ComposerBarProps) {
  const name = projects.find((p) => p.projectId === projectId)?.name;
  return (
    <div className="flex min-h-8 items-center gap-2 px-1.5 pt-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {onProject ? (
          <ProjectPicker owner={owner} projects={projects} loading={projectsLoading} projectId={projectId} onProject={onProject} direction={direction} />
        ) : name ? (
          <span className="inline-flex h-7 min-w-0 items-center gap-1.5 px-2 text-[13px] text-zinc-600 dark:text-zinc-300"><FolderClosed className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{name}</span></span>
        ) : null}
        {extra}
      </div>
      <ModeMenu mode={mode} onMode={onMode} autonomousDisabled={autonomousDisabled} direction={direction} />
    </div>
  );
}

/** Open / close with outside click and Escape; focus returns to the trigger. */
function usePopup() {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const close = (focus = true) => { setOpen(false); if (focus) btn.current?.focus(); };
  /** Arrow keys between the popup's items; Escape closes. */
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[data-item]:not([disabled])') ?? [])];
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[i < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  };
  return { open, setOpen, close, root, btn, onKey };
}

function ProjectPicker({ owner, projects, loading, projectId, onProject, direction }: {
  owner: string | null; projects: PickerProject[]; loading?: boolean | undefined; projectId: string; onProject: (id: string) => void; direction: 'up' | 'down';
}) {
  const { open, setOpen, close, root, btn, onKey } = usePopup();
  const [query, setQuery] = useState('');
  const { pins } = usePinnedProjects(owner);
  const { pinned, others } = useMemo(() => projectPickerSections(projects, pins, query), [projects, pins, query]);
  const current = projects.find((p) => p.projectId === projectId);
  const id = useId();
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) { setQuery(''); requestAnimationFrame(() => search.current?.focus()); } }, [open]);
  const pick = (v: string) => { onProject(v); close(); };
  const row = (p: PickerProject) => (
    <li key={p.projectId}>
      <button type="button" data-item role="option" aria-selected={p.projectId === projectId} className={ITEM} onClick={() => pick(p.projectId)}>
        <FolderClosed className="size-4 shrink-0 text-zinc-500" strokeWidth={1.75} aria-hidden />
        <span className="min-w-0 flex-1 truncate">{p.name}</span>
        {p.projectId === projectId ? <Check className="size-4 shrink-0" aria-hidden /> : null}
      </button>
    </li>
  );
  return (
    <div ref={root} className="relative min-w-0" onKeyDown={onKey}>
      <span className="inline-flex max-w-full items-center">
        <button ref={btn} type="button" className={TRIGGER} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen((v) => !v)}
          title={current ? `Project: ${current.name}` : 'Start this conversation in a project'}>
          {current ? <FolderClosed className="size-3.5 shrink-0" aria-hidden /> : null}
          <span className="truncate">{current?.name ?? 'Project'}</span>
          <ChevronDown className="size-3.5 shrink-0 text-zinc-400" aria-hidden />
        </button>
        {current ? (
          <button type="button" onClick={() => onProject('')} className="grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-hover hover:text-ink dark:hover:bg-hover-dark dark:hover:text-zinc-50" aria-label={`Remove project ${current.name}`} title="No project">
            <X className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </span>
      {open ? (
        <div id={id} className={`${POPUP} left-0 w-80 max-w-[calc(100vw-2rem)] ${direction === 'up' ? 'bottom-full mb-2' : 'top-full mt-2'}`}>
          <label className="flex items-center gap-2 border-b border-line px-2.5 pb-2 pt-1 dark:border-line-dark">
            <Search className="size-4 shrink-0 text-zinc-400" aria-hidden />
            <span className="sr-only">Search projects</span>
            <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search projects"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); const first = pinned[0] ?? others[0]; if (first) pick(first.projectId); } }}
              className="h-7 min-h-0 flex-1 border-0 bg-transparent p-0 text-body shadow-none outline-none focus:shadow-none dark:bg-transparent" />
          </label>
          <ul role="listbox" aria-label="Projects" className="scroll-thin max-h-72 overflow-y-auto py-1">
            {projectId && !query ? (
              <li><button type="button" data-item role="option" aria-selected={false} className={ITEM} onClick={() => pick('')}><X className="size-4 shrink-0 text-zinc-500" aria-hidden /><span className="flex-1">No project</span></button></li>
            ) : null}
            {pinned.length ? <li role="presentation" className="px-2.5 pt-1.5 pb-0.5 text-caption text-zinc-500 dark:text-zinc-400">Pinned</li> : null}
            {pinned.map(row)}
            {pinned.length && others.length ? <li role="presentation"><hr className="my-1 border-line dark:border-line-dark" /></li> : null}
            {others.map(row)}
            {loading ? <li className="muted px-2.5 py-1.5 text-caption">Loading projects…</li> : null}
            {!loading && !pinned.length && !others.length ? <li className="muted px-2.5 py-1.5 text-caption">{query ? 'No project matches.' : 'No projects visible to you.'}</li> : null}
          </ul>
          <div className="border-t border-line pt-1 dark:border-line-dark">
            <Link href="/projects?new=1" data-item className={`${ITEM} no-underline hover:no-underline`} onClick={() => close(false)}>
              <Plus className="size-4 shrink-0 text-zinc-500" aria-hidden />New project
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const MODES: { v: AgentMode; label: string; hint: string; Icon: typeof Bot }[] = [
  { v: 'supervised', label: 'Supervised', hint: 'AI proposes, you confirm every change.', Icon: ShieldCheck },
  { v: 'autonomous', label: 'Autonomous', hint: 'AI acts within platform policy; gates and approvals still need humans.', Icon: Bot },
];

function ModeMenu({ mode, onMode, autonomousDisabled, direction }: { mode: AgentMode; onMode: (m: AgentMode) => void; autonomousDisabled?: boolean | undefined; direction: 'up' | 'down' }) {
  const { open, setOpen, close, root, btn, onKey } = usePopup();
  const id = useId();
  const cur = MODES.find((m) => m.v === mode) ?? MODES[0]!;
  useEffect(() => {
    if (open) requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  }, [open, root]);
  return (
    <div ref={root} className="relative shrink-0" onKeyDown={onKey}>
      <button ref={btn} type="button" className={`${TRIGGER} ${mode === 'autonomous' ? '!text-amber-700 dark:!text-amber-300' : ''}`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-label={`Agent mode: ${cur.label}`} title={cur.hint} onClick={() => setOpen((v) => !v)}>
        <cur.Icon className="size-3.5 shrink-0" aria-hidden />{cur.label}<ChevronDown className="size-3.5 shrink-0 text-zinc-400" aria-hidden />
      </button>
      {open ? (
        <div id={id} role="menu" aria-label="Agent mode" className={`${POPUP} right-0 w-72 max-w-[calc(100vw-2rem)] ${direction === 'up' ? 'bottom-full mb-2' : 'top-full mt-2'}`}>
          {MODES.map(({ v, label, hint, Icon }) => {
            const disabled = v === 'autonomous' && !!autonomousDisabled;
            return (
              <button key={v} type="button" data-item role="menuitemradio" aria-checked={mode === v} disabled={disabled}
                title={disabled ? 'Disabled by an administrator (Settings → Workspace assistant)' : undefined}
                className={`${ITEM} items-start disabled:cursor-not-allowed disabled:opacity-40`} onClick={() => { onMode(v); close(); }}>
                <Icon className={`mt-0.5 size-4 shrink-0 ${v === 'autonomous' ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{label}</span>
                  <span className="block text-caption text-zinc-500 dark:text-zinc-400">{disabled ? 'Disabled by an administrator.' : hint}</span>
                </span>
                {mode === v ? <Check className="mt-0.5 size-4 shrink-0" aria-hidden /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
