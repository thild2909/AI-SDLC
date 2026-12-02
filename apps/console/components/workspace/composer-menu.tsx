'use client';
/** The composer's "+" menu: files, screenshot, project focus, plugins (tool groups), web search and memory switches. */
import { Brain, Camera, Check, ChevronRight, FolderKanban, Globe, Paperclip, Plug, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ChatOptions } from '@/lib/chat';
import { PluginsSubmenu } from '@/components/plugins/plugins-submenu';

export interface PlusMenuProps {
  onPickFiles: () => void;
  onScreenshot?: (() => void) | undefined;
  projects?: { projectId: string; name: string }[] | undefined;
  projectsLoading?: boolean | undefined;
  projectId?: string | undefined;
  onProject?: ((id: string) => void) | undefined;
  options: ChatOptions;
  onOptions: (fn: (o: ChatOptions) => ChatOptions) => void;
  /** Set when no web search is possible for the current provider (no engine configured); shown disabled with this reason. */
  webSearchUnavailable?: string | undefined;
  disabled?: boolean | undefined;
  /** Open above the button (composer docked at the bottom of the page) or below it. */
  direction?: 'up' | 'down' | undefined;
}

type Sub = 'project' | 'plugins' | null;

export function PlusMenu(p: PlusMenuProps) {
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState<Sub>(null);
  const root = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) close(false); };
    document.addEventListener('mousedown', onDown);
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>('[data-menu="main"] [role^="menuitem"]:not([disabled])')?.focus());
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  function close(focusButton = true) { setOpen(false); setSub(null); if (focusButton) btn.current?.focus(); }
  const run = (fn: () => void) => () => { close(false); fn(); };

  /** Arrow keys move within the focused menu, → / ← open / close a submenu, Esc closes. */
  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    const menu = (e.target as HTMLElement).closest('[role="menu"]');
    if (!menu) return;
    const items = [...menu.querySelectorAll<HTMLElement>(':scope > [role^="menuitem"]:not([disabled]), :scope > div > [role^="menuitem"]:not([disabled])')];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      if (sub && menu.getAttribute('data-menu') !== 'main') { const s = sub; setSub(null); root.current?.querySelector<HTMLElement>(`[data-sub="${s}"]`)?.focus(); } else close();
    } else if (e.key === 'ArrowLeft' && menu.getAttribute('data-menu') !== 'main') {
      e.preventDefault(); const s = sub; setSub(null); root.current?.querySelector<HTMLElement>(`[data-sub="${s}"]`)?.focus();
    } else if (e.key === 'Tab') {
      close(false);
    }
  }

  function openSub(s: Exclude<Sub, null>, focus: boolean) {
    setSub(s);
    if (focus) requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[data-menu="${s}"] [role^="menuitem"]:not([disabled])`)?.focus());
  }

  const pluginCount = p.options.plugins.length + p.options.skills.length;
  const up = p.direction === 'up';
  const MENU = `${MENU_BASE} ${up ? 'bottom-full mb-2' : 'top-full mt-2'}`;
  const SUBPOS = up ? 'bottom-0 -mb-1.5' : 'top-0 -mt-1.5';
  const leave = () => setSub(null);

  return (
    <div ref={root} className="relative" onKeyDown={onKey}>
      <button
        ref={btn} type="button" disabled={p.disabled} onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} aria-label="Add files, project and options"
        className={`inline-flex size-8 items-center justify-center rounded-lg border border-zinc-300 text-zinc-600 transition hover:bg-zinc-100 disabled:opacity-40 dark:border-line-dark dark:text-zinc-300 dark:hover:bg-hover-dark ${open ? 'bg-hover dark:bg-hover-dark' : ''}`}
      >
        <Plus className={`size-4 transition-transform ${open ? 'rotate-45' : ''}`} aria-hidden />
      </button>

      {open ? (
        <div id={menuId} role="menu" data-menu="main" aria-label="Composer options" className={MENU}>
          <Item icon={Paperclip} label="Upload or add files" hint="Ctrl+U" onClick={run(p.onPickFiles)} onHover={leave} />
          {p.onScreenshot ? <Item icon={Camera} label="Take a screenshot" onClick={run(p.onScreenshot)} onHover={leave} /> : null}
          {p.onProject ? (
            <SubItem pos={SUBPOS} icon={FolderKanban} label="Add to project" open={sub === 'project'} name="project" onOpen={openSub} onHover={() => setSub('project')}
              detail={p.projects?.find((x) => x.projectId === p.projectId)?.name}>
              <div role="menu" data-menu="project" aria-label="Project" className={`${MENU} scroll-thin max-h-72 overflow-y-auto`}>
                <Check_ label="All projects" checked={!p.projectId} onClick={run(() => p.onProject!(''))} />
                {p.projectsLoading ? <p className="muted px-3 py-2 text-xs">Loading projects…</p> : null}
                {!p.projectsLoading && !p.projects?.length ? <p className="muted px-3 py-2 text-xs">No projects visible to you.</p> : null}
                {p.projects?.map((x) => <Check_ key={x.projectId} label={x.name} checked={p.projectId === x.projectId} onClick={run(() => p.onProject!(x.projectId))} />)}
              </div>
            </SubItem>
          ) : null}
          <Sep />
          <SubItem pos={SUBPOS} icon={Plug} label="Plugins" open={sub === 'plugins'} name="plugins" onOpen={openSub} onHover={() => setSub('plugins')} detail={`${pluginCount} on`}>
            <PluginsSubmenu menuClass={MENU} options={p.options} onOptions={p.onOptions} onNavigate={() => close(false)} />
          </SubItem>
          <Sep />
          <Check_ icon={Globe} label="Web search" checked={p.options.webSearch && !p.webSearchUnavailable} disabled={!!p.webSearchUnavailable}
            title={p.webSearchUnavailable} onHover={leave} onClick={() => p.onOptions((o) => ({ ...o, webSearch: !o.webSearch }))} />
          <Check_ icon={Brain} label="Memory" checked={p.options.memory} title="Let the assistant search the agents' long-term memory" onHover={leave}
            onClick={() => p.onOptions((o) => ({ ...o, memory: !o.memory }))} />
        </div>
      ) : null}
    </div>
  );
}

const MENU_BASE = 'absolute left-0 z-30 w-64 rounded-xl border border-line bg-canvas p-1.5 text-sm shadow-float dark:border-line-dark dark:bg-canvas-dark';
const ITEM = 'flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-ink outline-none hover:bg-sidebar focus-visible:bg-sidebar disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-100 dark:hover:bg-hover-dark dark:focus-visible:bg-hover-dark';
type IconT = typeof Plus;

function Sep() { return <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />; }

function Item({ icon: Icon, label, hint, onClick, onHover }: { icon: IconT; label: string; hint?: string; onClick: () => void; onHover?: () => void }) {
  return (
    <button type="button" role="menuitem" className={ITEM} onClick={onClick} onMouseEnter={onHover}>
      <Icon className="size-4 text-zinc-500" aria-hidden /><span className="flex-1">{label}</span>
      {hint ? <kbd className="muted font-sans text-xs">{hint}</kbd> : null}
    </button>
  );
}

function SubItem({ pos, icon: Icon, label, detail, open, name, onOpen, onHover, children }: {
  pos: string; icon: IconT; label: string; detail?: string | undefined; open: boolean; name: 'project' | 'plugins';
  onOpen: (s: 'project' | 'plugins', focus: boolean) => void; onHover: () => void; children: ReactNode;
}) {
  return (
    <div className="relative" onMouseEnter={onHover}>
      <button
        type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open} data-sub={name} className={ITEM}
        onClick={() => onOpen(name, true)} onKeyDown={(e) => { if (e.key === 'ArrowRight') { e.preventDefault(); onOpen(name, true); } }}
      >
        <Icon className="size-4 text-zinc-500" aria-hidden /><span className="flex-1">{label}</span>
        {detail ? <span className="muted max-w-24 truncate text-xs">{detail}</span> : null}
        <ChevronRight className="size-3.5 text-zinc-400" aria-hidden />
      </button>
      {open ? <div className={`absolute left-full z-40 pl-1 [&>[role=menu]]:static [&>[role=menu]]:m-0 ${pos}`}>{children}</div> : null}
    </div>
  );
}

/** Checkable menu item (menuitemcheckbox for toggles, menuitemradio-like for single choice). */
function Check_({ icon: Icon, label, description, checked, disabled, title, onClick, onHover }: {
  icon?: IconT; label: string; description?: string; checked: boolean; disabled?: boolean; title?: string | undefined; onClick: () => void; onHover?: () => void;
}) {
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} disabled={disabled} title={title} className={ITEM} onClick={onClick} onMouseEnter={onHover}>
      {Icon ? <Icon className="size-4 text-zinc-500" aria-hidden /> : null}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{label}</span>
        {description ? <span className="muted block text-xs">{description}</span> : null}
      </span>
      {checked ? <Check className="size-4 shrink-0 text-brand-600 dark:text-brand-400" aria-hidden /> : <span className="size-4 shrink-0" aria-hidden />}
    </button>
  );
}
