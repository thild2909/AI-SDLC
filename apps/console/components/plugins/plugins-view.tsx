'use client';
/**
 * Plugins page: one catalog of built-in tool groups, the tenant's connectors and the skill registry.
 * Search, All / Connectors / Skills, a status + source filter, "Add" (upload a skill file, add an MCP connector,
 * write a skill, draft one with the assistant), and a detail sheet with the real actions of each kind.
 */
import { BadgeCheck, ChevronDown, CircleAlert, Globe, Link2, ListFilter, MessageCircle, MoreHorizontal, Pencil, Search, Upload, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useChatOptions } from '@/components/workspace/store';
import { CREATE_SKILL_PROMPT, filterPlugins, inTab, MAX_CHAT_SKILLS, mostUsed, sortPlugins, togglePlugin, type PluginEntry, type PluginSort, type PluginSourceFilter, type PluginStatusFilter, type PluginTab } from '@/lib/plugins';
import { AddMarketplaceDialog, MarketplacesTab } from './marketplaces';
import { PluginIcon } from './plugin-icon';
import { PluginDetail } from './plugin-detail';
import { ConnectorDialog, SkillDialog } from './plugin-forms';
import { Switch } from './plugins-submenu';
import { usePlugins } from './use-plugins';

const TABS: { id: PluginTab; label: string }[] = [{ id: 'all', label: 'All' }, { id: 'connectors', label: 'Connectors' }, { id: 'skills', label: 'Skills' }, { id: 'marketplaces', label: 'Marketplaces' }];
const SORTS: { id: PluginSort; label: string }[] = [{ id: 'most-used', label: 'Most used first' }, { id: 'recent', label: 'Recently used' }, { id: 'name', label: 'Name' }];
const PREVIEW = 8;

export function PluginsView({ initialTab }: { initialTab: PluginTab }) {
  const router = useRouter();
  const { options, update } = useChatOptions();
  const { entries, catalog, loading, error } = usePlugins(options);
  const [tab, setTabState] = useState<PluginTab>(initialTab);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<PluginStatusFilter>('any');
  const [source, setSource] = useState<PluginSourceFilter>('any');
  const [selected, setSelected] = useState<string | null>(null);
  const [sort, setSort] = useState<PluginSort>('most-used');
  const [dialog, setDialog] = useState<null | 'upload' | 'create' | 'connector' | 'marketplace'>(null);

  const setTab = (t: PluginTab) => { setTabState(t); router.replace(t === 'all' ? '/plugins' : `/plugins?tab=${t}`, { scroll: false }); };
  const filtering = !!q.trim() || status !== 'any' || source !== 'any';
  const results = useMemo(() => sortPlugins(filterPlugins(entries, { q, tab, status, source }), sort), [entries, q, tab, status, source, sort]);
  const ranked = useMemo(() => sortPlugins(entries, sort), [entries, sort]);
  const top = useMemo(() => mostUsed(entries), [entries]);
  const current = entries.find((p) => p.key === selected) ?? null;
  const toggle = (p: PluginEntry) => update((o) => togglePlugin(o, p));
  const skillsFull = options.skills.length >= MAX_CHAT_SKILLS;

  return (
    <div className="mx-auto max-w-5xl">
      <header className="mb-6 flex items-center gap-3">
        <h1 className="flex-1 text-3xl font-semibold tracking-tight">Plugins</h1>
        <Dropdown label="More" align="right" trigger={<MoreHorizontal className="size-5" aria-hidden />} triggerClass="btn-ghost px-2">
          <MenuLink href="/agents/skills">Skill versions & activation</MenuLink>
          <MenuLink href="/agents">Skills per agent role</MenuLink>
          <MenuLink href="/admin?tab=integrations">Integration settings (admin)</MenuLink>
          <MenuLink href="/context-models?tab=tools">Tool health & MCP</MenuLink>
        </Dropdown>
      </header>

      <div className="mb-8 flex flex-wrap items-center gap-2">
        <label className="flex min-w-60 flex-1 items-center gap-2 rounded-lg bg-bubble px-3 py-1.5 dark:bg-bubble-dark">
          <Search className="size-4 text-zinc-400" aria-hidden /><span className="sr-only">Search plugins</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" className="w-full border-0 bg-transparent p-0 text-sm shadow-none outline-none focus:ring-0" />
          {q ? <button type="button" className="text-zinc-400 hover:text-ink" onClick={() => setQ('')} aria-label="Clear search"><X className="size-4" aria-hidden /></button> : null}
        </label>
        <div role="tablist" aria-label="Plugin types" className="flex rounded-lg border border-line p-0.5 text-sm dark:border-line-dark">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
              className={`rounded-md px-3 py-1 ${tab === t.id ? 'bg-white shadow-sm ring-1 ring-line dark:bg-bubble-dark dark:ring-line-dark' : 'text-zinc-600 hover:text-ink dark:text-zinc-300'}`}>{t.label}</button>
          ))}
        </div>
        <Dropdown label="Filter and sort" align="right" triggerClass={`btn-ghost px-2 ${status !== 'any' || source !== 'any' || sort !== 'most-used' ? 'text-sky-700 dark:text-sky-300' : ''}`} trigger={<ListFilter className="size-5" aria-hidden />} keepOpen>
          <p className="eyebrow px-2.5 pb-1 pt-1">Sort</p>
          {SORTS.map((o) => <Radio key={o.id} checked={sort === o.id} onClick={() => setSort(o.id)}>{o.label}</Radio>)}
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <p className="eyebrow px-2.5 pb-1 pt-1">Status</p>
          {(['any', 'on', 'off', 'attention'] as const).map((s) => <Radio key={s} checked={status === s} onClick={() => setStatus(s)}>{s === 'any' ? 'Any status' : s === 'on' ? 'On' : s === 'off' ? 'Off' : 'Needs attention'}</Radio>)}
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <p className="eyebrow px-2.5 pb-1 pt-1">Source</p>
          {(['any', 'builtin', 'organization'] as const).map((s) => <Radio key={s} checked={source === s} onClick={() => setSource(s)}>{s === 'any' ? 'Any source' : s === 'builtin' ? 'Built-in (MSN)' : 'Your organization'}</Radio>)}
        </Dropdown>
        <Dropdown label="Add" align="right" triggerClass="btn inline-flex items-center gap-1" trigger={<>Add <ChevronDown className="size-4" aria-hidden /></>}>
          <MenuButton icon={Upload} onClick={() => setDialog('upload')} disabled={!catalog?.canAuthorSkills} reason="Uploading a skill needs the lead or admin role">Upload plugin</MenuButton>
          <MenuButton icon={Link2} onClick={() => setDialog('connector')} disabled={!catalog?.canManageConnectors} reason="Adding a connector needs the admin role">Add custom connector</MenuButton>
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <MenuButton icon={Pencil} onClick={() => setDialog('create')} disabled={!catalog?.canAuthorSkills} reason="Writing a skill needs the lead or admin role">Create a plugin</MenuButton>
          <MenuButton icon={MessageCircle} onClick={() => router.push(`/workspace?q=${encodeURIComponent(CREATE_SKILL_PROMPT)}`)}>Create with the assistant</MenuButton>
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <MenuButton icon={Globe} onClick={() => setDialog('marketplace')} disabled={!catalog?.canAuthorSkills} reason="Adding a marketplace needs the lead or admin role">Add marketplace</MenuButton>
        </Dropdown>
      </div>

      {error ? <Notice>Plugins could not be loaded: {error.message}</Notice> : null}
      {catalog?.errors.skills ? <Notice>Skills are unavailable: {catalog.errors.skills}</Notice> : null}
      {catalog?.errors.connectors ? <Notice>Connectors are unavailable: {catalog.errors.connectors}</Notice> : null}
      {loading ? <p className="muted text-sm">Loading plugins…</p> : null}

      {tab === 'marketplaces' ? <MarketplacesTab q={q} canAuthor={!!catalog?.canAuthorSkills} canManageConnectors={!!catalog?.canManageConnectors} onAdd={() => setDialog('marketplace')}
        onOpenPlugin={(key) => setSelected(key)} /> : null}

      {!loading && tab !== 'marketplaces' && (filtering || tab !== 'all') ? (
        <Group title={filtering ? `${results.length} result${results.length === 1 ? '' : 's'}` : tab === 'skills' ? 'Skills' : 'Connectors & tools'}
          action={<span className="muted text-xs">{SORTS.find((o) => o.id === sort)!.label}</span>}>
          {results.length ? <Grid items={results} onOpen={setSelected} /> : <p className="muted py-6 text-sm">Nothing matches. Clear the search or the filter.</p>}
        </Group>
      ) : null}

      {!loading && !filtering && tab === 'all' ? (
        <>
          <Group title="Your plugins">
            {ranked.some((p) => p.on) ? <ul className="divide-y divide-line dark:divide-line-dark">{ranked.filter((p) => p.on).map((p) => <li key={p.key}><Row p={p} onOpen={setSelected} /></li>)}</ul>
              : <p className="muted py-4 text-sm">Nothing is on yet. Turn on tools and skills below or from the + menu in the Workspace.</p>}
          </Group>
          {top.length ? (
            <Group title="Most used" action={<span className="muted text-xs">last 30 days · agents and the assistant</span>}>
              <Grid items={top} onOpen={setSelected} />
            </Group>
          ) : null}
          <Section title="More connectors & tools" all={() => setTab('connectors')} items={ranked.filter((p) => !p.on && inTab(p, 'connectors'))} onOpen={setSelected} />
          <Section title="Discover skills" all={() => setTab('skills')} items={ranked.filter((p) => !p.on && p.kind === 'skill')} onOpen={setSelected} />
          <Group title="From marketplaces" action={<button type="button" className="inline-flex items-center gap-1 text-sm hover:underline" onClick={() => setTab('marketplaces')}>Browse <span aria-hidden>→</span></button>}>
            <p className="muted text-sm">Add a GitHub repository in the Claude plugin format to import its skills and MCP connectors. Every repository and item is scored (maintenance, popularity, license, format, safety) before you import.</p>
          </Group>
        </>
      ) : null}

      {current ? (
        <PluginDetail p={current} catalog={catalog} onClose={() => setSelected(null)} onToggle={() => toggle(current)} toggleDisabled={current.kind === 'skill' && !current.on && skillsFull}
          switchEl={<Switch on={current.on} />} />
      ) : null}
      <SkillDialog open={dialog === 'upload' || dialog === 'create'} upload={dialog === 'upload'} onClose={() => setDialog(null)} onCreated={(id) => { setDialog(null); setSelected(`skill:${id}`); }} />
      <AddMarketplaceDialog open={dialog === 'marketplace'} onClose={() => setDialog(null)} onAdded={() => { setDialog(null); setTab('marketplaces'); }} />
      <ConnectorDialog open={dialog === 'connector'} onClose={() => setDialog(null)} onCreated={(id) => { setDialog(null); setSelected(`conn:${id}`); }} />
    </div>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p role="status" className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{children}</p>;
}

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-10">
      <div className="mb-2 flex items-center justify-between"><h2 className="text-base font-medium">{title}</h2>{action}</div>
      {children}
    </section>
  );
}

function Section({ title, items, all, onOpen }: { title: string; items: PluginEntry[]; all: () => void; onOpen: (k: string) => void }) {
  if (!items.length) return null;
  return (
    <Group title={title} action={items.length > PREVIEW ? <button type="button" className="inline-flex items-center gap-1 text-sm hover:underline" onClick={all}>Show all <span aria-hidden>→</span></button> : null}>
      <Grid items={items.slice(0, PREVIEW)} onOpen={onOpen} />
    </Group>
  );
}

function Grid({ items, onOpen }: { items: PluginEntry[]; onOpen: (k: string) => void }) {
  return <ul className="grid gap-x-10 sm:grid-cols-2">{items.map((p) => <li key={p.key} className="border-b border-line dark:border-line-dark"><Row p={p} onOpen={onOpen} /></li>)}</ul>;
}

function Row({ p, onOpen }: { p: PluginEntry; onOpen: (k: string) => void }) {
  return (
    <button type="button" onClick={() => onOpen(p.key)} className="flex w-full items-start gap-3 rounded-lg py-3 text-left hover:bg-sidebar dark:hover:bg-sidebar-dark">
      <PluginIcon icon={p.icon} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 font-medium">{p.name}{p.builtin ? <BadgeCheck className="size-4 text-zinc-400" aria-label="Built-in" /> : null}
          {p.attention ? <CircleAlert className="size-4 text-amber-600" aria-label={p.attention} /> : null}</span>
        <span className="muted block truncate text-sm">{p.description || '—'}</span>
        <span className="block text-xs text-zinc-400">{p.category} · By {p.by}{p.from ? ` · from ${p.from}` : ''}{p.uses ? <> · <span className="text-zinc-600 dark:text-zinc-300">{p.uses.toLocaleString('en-US')} use{p.uses === 1 ? '' : 's'}</span></> : null}</span>
      </span>
      <span className={`mt-1 shrink-0 rounded-full px-2 py-0.5 text-xs ${p.on ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400'}`}>{p.on ? 'On' : 'Off'}</span>
    </button>
  );
}

// ------------------------------------------------------------------ small popover menu
function Dropdown({ label, trigger, triggerClass, align, keepOpen, children }: { label: string; trigger: ReactNode; triggerClass: string; align: 'left' | 'right'; keepOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button type="button" className={triggerClass} aria-haspopup="menu" aria-expanded={open} aria-label={label} onClick={() => setOpen((v) => !v)}>{trigger}</button>
      {open ? (
        <div role="menu" aria-label={label} onClick={(e) => { if (!keepOpen && (e.target as HTMLElement).closest('button:not(:disabled),a')) setOpen(false); }}
          className={`absolute top-full z-40 mt-2 w-60 rounded-xl border border-line bg-white p-1.5 text-sm shadow-[0_8px_30px_rgba(0,0,0,0.12)] dark:border-line-dark dark:bg-bubble-dark ${align === 'right' ? 'right-0' : 'left-0'}`}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

const MI = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ink no-underline hover:bg-hover hover:no-underline disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-100 dark:hover:bg-hover-dark';

function MenuButton({ icon: Icon, onClick, disabled, reason, children }: { icon: typeof Upload; onClick: () => void; disabled?: boolean; reason?: string; children: ReactNode }) {
  return <button type="button" role="menuitem" className={MI} onClick={onClick} disabled={disabled} title={disabled ? reason : undefined}><Icon className="size-4 text-zinc-500" aria-hidden />{children}</button>;
}
function MenuLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} role="menuitem" className={MI}>{children}</Link>;
}
function Radio({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={checked} className={MI} onClick={onClick}>
      <span className={`grid size-4 place-items-center rounded-full border ${checked ? 'border-sky-600' : 'border-zinc-300 dark:border-zinc-600'}`} aria-hidden>{checked ? <span className="size-2 rounded-full bg-sky-600" /> : null}</span>{children}
    </button>
  );
}
