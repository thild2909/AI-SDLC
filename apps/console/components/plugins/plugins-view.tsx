'use client';
/**
 * Plugins page (Claude-directory style): one catalog of built-in tool groups, the tenant's connectors and skill
 * registry ("Your plugins", "Most used"), plus a directory of well-known Claude plugin / skill repositories and
 * trending ones on GitHub, browsable by category. Installing a directory entry adds its repository as a marketplace
 * (scanned + scored) and imports its items from the same sheet. Search, All / Connectors / Skills, filter + sort, Add.
 */
import { ArrowLeft, ArrowRight, BadgeCheck, ChevronDown, CircleAlert, Globe, Link2, ListFilter, MessageCircle, MoreHorizontal, Pencil, Search, Upload, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useChatOptions } from '@/components/workspace/store';
import { CATEGORY_BY_ID, matchesDirectory, rankDirectory, type CategoryId, type DirectoryItem, type TrendingRepo } from '@/lib/plugin-directory';
import { CONNECTOR_KINDS, CREATE_SKILL_PROMPT, filterPlugins, MAX_CHAT_SKILLS, mostUsed, sortPlugins, togglePlugin, type PluginEntry, type PluginSort, type PluginSourceFilter, type PluginStatusFilter, type PluginTab } from '@/lib/plugins';
import { CATEGORY_ICON, CategoryGrid, DirectorySheet, EntryGrid, TrendingGrid, useDirectory, useInstalledRepos, type DirectorySelection } from './directory';
import { AddMarketplaceDialog, MarketplacesTab } from './marketplaces';
import { LogoImg, PluginIcon } from './plugin-icon';
import { PluginDetail } from './plugin-detail';
import { isIntegrationKind, SetupConnectorDialog } from './connector-setup';
import { ConnectorDialog, SkillDialog } from './plugin-forms';
import { Switch } from './plugins-submenu';
import { usePlugins } from './use-plugins';

const TABS: { id: Exclude<PluginTab, 'marketplaces'>; label: string }[] = [{ id: 'all', label: 'All' }, { id: 'connectors', label: 'Connectors' }, { id: 'skills', label: 'Skills' }];
const SORTS: { id: PluginSort; label: string }[] = [{ id: 'most-used', label: 'Most used first' }, { id: 'recent', label: 'Recently used' }, { id: 'name', label: 'Name' }];
const YOURS_PREVIEW = 5;
const isConnectorKind = (kind: string) => /connector|mcp/i.test(kind);

export function PluginsView({ initialTab, initialCategory }: { initialTab: PluginTab; initialCategory: CategoryId | null }) {
  const router = useRouter();
  const { options, update } = useChatOptions();
  const { entries, catalog, loading, error } = usePlugins(options);
  const [tab, setTabState] = useState<PluginTab>(initialTab);
  const [category, setCategoryState] = useState<CategoryId | null>(initialCategory);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<PluginStatusFilter>('any');
  const [source, setSource] = useState<PluginSourceFilter>('any');
  const [selected, setSelected] = useState<string | null>(null);
  const [picked, setPicked] = useState<DirectorySelection | null>(null);
  const [sort, setSort] = useState<PluginSort>('most-used');
  const [showAllYours, setShowAllYours] = useState(false);
  const [dialog, setDialog] = useState<null | 'upload' | 'create' | 'connector' | 'marketplace'>(null);
  const [setupKind, setSetupKind] = useState<Parameters<typeof SetupConnectorDialog>[0]['kind']>(null);
  /** Built-in types open the setup form; a custom MCP server opens its own form. */
  const setUp = (kind: string) => { if (kind === 'mcp_server' || !isIntegrationKind(kind)) setDialog('connector'); else setSetupKind(kind); };
  const dir = useDirectory(category);
  const installed = useInstalledRepos();

  const go = (t: PluginTab, c: CategoryId | null) => {
    const p = new URLSearchParams();
    if (t !== 'all') p.set('tab', t);
    if (c) p.set('category', c);
    router.replace(p.size ? `/plugins?${p}` : '/plugins', { scroll: false });
  };
  const setTab = (t: PluginTab) => { setTabState(t); setCategoryState(null); go(t, null); };
  const setCategory = (c: CategoryId | null) => { setCategoryState(c); setPicked(null); go(tab, c); window.scrollTo({ top: 0 }); };

  const filtering = !!q.trim() || status !== 'any' || source !== 'any';
  const results = useMemo(() => sortPlugins(filterPlugins(entries, { q, tab, status, source }), sort), [entries, q, tab, status, source, sort]);
  const ranked = useMemo(() => sortPlugins(entries, sort), [entries, sort]);
  const top = useMemo(() => mostUsed(entries), [entries]);
  const current = entries.find((p) => p.key === selected) ?? null;
  const toggle = (p: PluginEntry) => update((o) => togglePlugin(o, p));
  const skillsFull = options.skills.length >= MAX_CHAT_SKILLS;

  const directory = dir.data?.items ?? [];
  const trending = dir.data?.trending ?? [];
  const dirForTab = (list: typeof directory) => tab === 'connectors' ? list.filter((e) => isConnectorKind(e.kind)) : list;
  const dirMatches = filtering && status === 'any' && source === 'any' ? dirForTab(directory).filter((e) => matchesDirectory(e, q)) : [];
  const yours = ranked.filter((p) => p.on && (tab === 'all' || (tab === 'skills' ? p.kind === 'skill' : p.kind !== 'skill')));
  const openSel = (s: DirectorySelection) => setPicked(s);
  const dirNote = dir.error ? `The directory is unavailable: ${(dir.error as Error).message}` : dir.data?.note ? `GitHub data is partial: ${dir.data.note}` : null;

  return (
    <div className="mx-auto max-w-5xl pb-10">
      <header className="mb-5 flex items-center gap-3">
        <h1 className="flex-1 text-title-lg tracking-tight">Plugins</h1>
        <Dropdown label="More" align="right" trigger={<MoreHorizontal className="size-5" aria-hidden />} triggerClass="btn-ghost px-2">
          <MenuAction onClick={() => setTab('marketplaces')}>Manage marketplaces</MenuAction>
          <MenuLink href="/agents/skills">Skill versions & activation</MenuLink>
          <MenuLink href="/agents">Skills per agent role</MenuLink>
          <MenuLink href="/context-models?tab=tools">Tool health & MCP</MenuLink>
        </Dropdown>
      </header>

      {/* ── Toolbar ── */}
      <div className="mb-8 flex flex-wrap items-center gap-2">
        <label className="flex min-w-60 flex-1 items-center gap-2 rounded-[10px] bg-bubble px-3 py-1.5 dark:bg-bubble-dark">
          <Search className="size-4 text-zinc-400" aria-hidden /><span className="sr-only">Search plugins</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" className="w-full border-0 bg-transparent p-0 text-sm shadow-none outline-none focus:shadow-none focus:ring-0" />
          {q ? <button type="button" className="text-zinc-400 hover:text-ink" onClick={() => setQ('')} aria-label="Clear search"><X className="size-4" aria-hidden /></button> : null}
        </label>
        <div role="tablist" aria-label="Plugin types" className="flex rounded-[10px] bg-bubble p-0.5 text-sm dark:bg-bubble-dark">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
              className={`rounded-lg px-3 py-1 ${tab === t.id ? 'bg-canvas font-medium shadow-sm ring-1 ring-line dark:bg-hover-dark dark:ring-line-dark' : 'text-zinc-600 hover:text-ink dark:text-zinc-300 dark:hover:text-white'}`}>{t.label}</button>
          ))}
        </div>
        <Dropdown label="Filter and sort" align="right" triggerClass={`btn-ghost px-2 ${status !== 'any' || source !== 'any' || sort !== 'most-used' ? 'text-brand-700 dark:text-brand-300' : ''}`} trigger={<ListFilter className="size-5" aria-hidden />} keepOpen>
          <p className="eyebrow px-2.5 pt-1 pb-1">Sort</p>
          {SORTS.map((o) => <Radio key={o.id} checked={sort === o.id} onClick={() => setSort(o.id)}>{o.label}</Radio>)}
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <p className="eyebrow px-2.5 pt-1 pb-1">Status</p>
          {(['any', 'on', 'off', 'attention'] as const).map((s) => <Radio key={s} checked={status === s} onClick={() => setStatus(s)}>{s === 'any' ? 'Any status' : s === 'on' ? 'On' : s === 'off' ? 'Off' : 'Needs attention'}</Radio>)}
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <p className="eyebrow px-2.5 pt-1 pb-1">Source</p>
          {(['any', 'builtin', 'organization'] as const).map((s) => <Radio key={s} checked={source === s} onClick={() => setSource(s)}>{s === 'any' ? 'Any source' : s === 'builtin' ? 'Built-in (MSN)' : 'Your organization'}</Radio>)}
        </Dropdown>
        <Dropdown label="Add" align="right" triggerClass="btn inline-flex items-center gap-1" trigger={<>Add <ChevronDown className="size-4" aria-hidden /></>}>
          <MenuButton icon={Upload} onClick={() => setDialog('upload')} disabled={!catalog?.canAuthorSkills} reason="Uploading a skill needs the lead or admin role">Upload plugin</MenuButton>
          <MenuButton icon={Link2} onClick={() => setDialog('connector')} disabled={!catalog?.canManageConnectors} reason="Adding a connector needs the admin role">Add custom connector</MenuButton>
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <MenuButton icon={Pencil} onClick={() => setDialog('create')} disabled={!catalog?.canAuthorSkills} reason="Writing a skill needs the lead or admin role">Create a plugin</MenuButton>
          <MenuButton icon={MessageCircle} onClick={() => router.push(`/workspace?q=${encodeURIComponent(CREATE_SKILL_PROMPT)}`)}>Create with the assistant</MenuButton>
          <div role="separator" className="my-1 border-t border-line dark:border-line-dark" />
          <MenuButton icon={Globe} onClick={() => setDialog('marketplace')} disabled={!catalog?.canAuthorSkills} reason="Adding a marketplace needs the lead or admin role">Add from GitHub</MenuButton>
        </Dropdown>
      </div>

      {error ? <Notice>Plugins could not be loaded: {error.message}</Notice> : null}
      {catalog?.errors.skills ? <Notice>Skills are unavailable: {catalog.errors.skills}</Notice> : null}
      {catalog?.errors.connectors ? <Notice>Connectors are unavailable: {catalog.errors.connectors}</Notice> : null}

      {/* ── Marketplaces (from the ⋯ menu) ── */}
      {tab === 'marketplaces' ? (
        <>
          <BackButton onClick={() => setTab('all')}>All plugins</BackButton>
          <h2 className="mb-4 text-lg">Marketplaces</h2>
          <MarketplacesTab q={q} canAuthor={!!catalog?.canAuthorSkills} canManageConnectors={!!catalog?.canManageConnectors} onAdd={() => setDialog('marketplace')} onOpenPlugin={setSelected} />
        </>
      ) : category ? (
        /* ── One category ── */
        <CategoryView category={category} onBack={() => setCategory(null)} loading={dir.isLoading} note={dirNote}
          items={rankDirectory(dirForTab(directory).filter((e) => matchesDirectory(e, q)))} trending={trending} installed={installed} onOpen={openSel} />
      ) : filtering ? (
        /* ── Search / filter results ── */
        <>
          <Group title={`${results.length + dirMatches.length} result${results.length + dirMatches.length === 1 ? '' : 's'}`}>
            {results.length + dirMatches.length === 0 ? <p className="muted py-6 text-sm">Nothing matches. Clear the search or the filter.</p> : null}
          </Group>
          {results.length ? <Group title="Your workspace"><Grid items={results} onOpen={setSelected} /></Group> : null}
          {dirMatches.length ? <Group title="Directory"><EntryGrid items={dirMatches} installed={installed} onOpen={openSel} /></Group> : null}
        </>
      ) : (
        <>
          {/* ── Your plugins ── */}
          <Group title={tab === 'skills' ? 'Your skills' : tab === 'connectors' ? 'Your connectors' : 'Your plugins'}
            action={yours.length > YOURS_PREVIEW ? <ShowAll onClick={() => setShowAllYours((v) => !v)}>{showAllYours ? 'Show less' : 'Show all'}</ShowAll> : null}>
            {loading ? <p className="muted py-3 text-sm">Loading…</p>
              : yours.length ? <ul className="divide-y divide-line dark:divide-line-dark">{(showAllYours ? yours : yours.slice(0, YOURS_PREVIEW)).map((p) => <li key={p.key}><YourRow p={p} onOpen={setSelected} /></li>)}</ul>
                : <p className="muted py-3 text-sm">Nothing is on yet. Pick a plugin below to install it, or turn on tools from the + menu in the Workspace.</p>}
          </Group>

          {tab === 'all' && top.length ? <Group title="Most used" action={<span className="muted text-xs">last 30 days</span>}><Grid items={top} onOpen={setSelected} /></Group> : null}

          {tab === 'connectors' ? (
            <Group title="Available connectors" action={catalog?.canManageConnectors ? null : <span className="muted text-xs">an admin sets these up</span>}>
              <ul className="grid gap-x-10 sm:grid-cols-2">
                {Object.entries(CONNECTOR_KINDS).map(([kind, k]) => (
                  <li key={kind} className="border-b border-line dark:border-line-dark">
                    <button type="button" onClick={() => setUp(kind)} disabled={!catalog?.canManageConnectors} title={catalog?.canManageConnectors ? `Set up ${k.label}` : 'Setting up a connector needs the admin role'}
                      className="group flex w-full items-start gap-3 py-3 text-left text-ink disabled:cursor-default dark:text-zinc-100">
                      <LogoImg src={k.logo} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 font-medium group-hover:underline">{k.label}<BadgeCheck className="size-4 text-zinc-400" aria-label="Supported by the platform" /></span>
                        <span className="muted block truncate text-sm">{k.description}</span>
                        <span className="text-xs text-zinc-500 dark:text-zinc-400">Connector · {entries.some((p) => p.kind === 'connector' && p.meta.kind === k.label) ? 'configured' : 'not set up'}{catalog?.canManageConnectors ? ' · Set up' : ''}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </Group>
          ) : null}

          {/* ── Directory ── */}
          {dirNote ? <Notice>{dirNote}</Notice> : null}
          <DirectorySection title={tab === 'connectors' ? 'Connector plugins' : tab === 'skills' ? 'Skill plugins' : 'Popular plugins'} loading={dir.isLoading}
            items={tab === 'skills' ? rankDirectory(dirForTab(directory)) : dirForTab(directory)} limit={tab === 'all' ? 12 : undefined} onAll={tab === 'all' ? () => setTab('skills') : undefined}
            installed={installed} onOpen={openSel} />

          {tab !== 'connectors' && trending.length ? (
            <Group title="Trending on GitHub" action={tab === 'all' ? <ShowAll onClick={() => setTab('skills')}>Show all</ShowAll> : <span className="muted text-xs">most-starred, pushed in the last 90 days</span>}>
              <TrendingGrid items={tab === 'all' ? trending.slice(0, 6) : trending} installed={installed} onOpen={openSel} />
            </Group>
          ) : null}

          <Group title="Categories"><CategoryGrid onPick={setCategory} /></Group>

          <section className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-bubble px-6 py-5 dark:bg-bubble-dark">
            <div>
              <h2 className="text-[15px]">Build your own plugin</h2>
              <p className="muted mt-0.5 text-sm">Write a skill, upload one, or add any GitHub repository in the Claude plugin format.</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-secondary" onClick={() => setDialog('marketplace')} disabled={!catalog?.canAuthorSkills}>Add from GitHub</button>
              <button type="button" className="btn" onClick={() => setDialog('create')} disabled={!catalog?.canAuthorSkills}>Create a plugin</button>
            </div>
          </section>
        </>
      )}

      {current ? (
        <PluginDetail p={current} catalog={catalog} onClose={() => setSelected(null)} onToggle={() => toggle(current)} toggleDisabled={current.kind === 'skill' && !current.on && skillsFull}
          switchEl={<Switch on={current.on} />} />
      ) : null}
      {picked ? (
        <DirectorySheet sel={picked} canAuthor={!!catalog?.canAuthorSkills} canAdmin={!!catalog?.canManageConnectors} onClose={() => setPicked(null)}
          onOpenPlugin={(key) => { setPicked(null); setSelected(key); }} onPickCategory={(c) => setCategory(c)} />
      ) : null}
      <SkillDialog open={dialog === 'upload' || dialog === 'create'} upload={dialog === 'upload'} onClose={() => setDialog(null)} onCreated={(id) => { setDialog(null); setSelected(`skill:${id}`); }} />
      <AddMarketplaceDialog open={dialog === 'marketplace'} onClose={() => setDialog(null)} onAdded={() => { setDialog(null); setTab('marketplaces'); }} />
      <SetupConnectorDialog kind={setupKind} onClose={() => setSetupKind(null)} onCreated={(id) => { setSetupKind(null); setSelected(`conn:${id}`); }} />
      <ConnectorDialog open={dialog === 'connector'} onClose={() => setDialog(null)} onCreated={(id) => { setDialog(null); setSelected(`conn:${id}`); }} />
    </div>
  );
}

function CategoryView({ category, onBack, loading, note, items, trending, installed, onOpen }: {
  category: CategoryId; onBack: () => void; loading: boolean; note: string | null; items: DirectoryItem[]; trending: TrendingRepo[];
  installed: Set<string>; onOpen: (s: DirectorySelection) => void;
}) {
  const c = CATEGORY_BY_ID.get(category)!;
  const I = CATEGORY_ICON[category];
  return (
    <>
      <BackButton onClick={onBack}>All plugins</BackButton>
      <h2 className="mb-6 flex items-center gap-2.5 text-xl"><I className="size-5 text-zinc-500" strokeWidth={1.75} aria-hidden />{c.label}</h2>
      {note ? <Notice>{note}</Notice> : null}
      <Group title="Plugins" action={<span className="muted text-xs">by GitHub stars</span>}>
        {loading ? <p className="muted py-3 text-sm">Loading…</p> : items.length ? <EntryGrid items={items} installed={installed} onOpen={onOpen} /> : <p className="muted py-3 text-sm">No curated plugin in this category yet.</p>}
      </Group>
      <Group title="Trending on GitHub" action={<span className="muted text-xs">most-starred, pushed in the last 90 days</span>}>
        {loading ? <p className="muted py-3 text-sm">Loading…</p> : trending.length ? <TrendingGrid items={trending} installed={installed} onOpen={onOpen} />
          : <p className="muted py-3 text-sm">No trending repository found for this category right now.</p>}
      </Group>
    </>
  );
}

function DirectorySection({ title, items, loading, limit, onAll, installed, onOpen }: {
  title: string; items: DirectoryItem[]; loading: boolean; limit?: number | undefined; onAll?: (() => void) | undefined; installed: Set<string>; onOpen: (s: DirectorySelection) => void;
}) {
  if (!loading && !items.length) return null;
  return (
    <Group title={title} action={onAll && limit && items.length > limit ? <ShowAll onClick={onAll}>Show all</ShowAll> : null}>
      {loading ? <p className="muted py-3 text-sm">Loading the directory…</p> : <EntryGrid items={limit ? items.slice(0, limit) : items} installed={installed} onOpen={onOpen} />}
    </Group>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return <p role="status" className="mb-4 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{children}</p>;
}

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="mb-10">
      <div className="mb-1 flex items-center justify-between gap-3"><h2 className="text-[15px] font-medium">{title}</h2>{action}</div>
      {children}
    </section>
  );
}

function ShowAll({ onClick, href, children }: { onClick?: () => void; href?: string; children: ReactNode }) {
  const cls = 'inline-flex items-center gap-1 text-sm text-ink no-underline hover:underline dark:text-zinc-100';
  return href ? <Link href={href} className={cls}>{children}<ArrowRight className="size-4" aria-hidden /></Link>
    : <button type="button" className={cls} onClick={onClick}>{children}<ArrowRight className="size-4" aria-hidden /></button>;
}

function BackButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" onClick={onClick} className="back-link -ml-2 mb-3 text-sm"><ArrowLeft className="size-4" aria-hidden />{children}</button>;
}

function Grid({ items, onOpen }: { items: PluginEntry[]; onOpen: (k: string) => void }) {
  return <ul className="grid gap-x-10 sm:grid-cols-2">{items.map((p) => <li key={p.key} className="border-b border-line dark:border-line-dark"><Row p={p} onOpen={onOpen} /></li>)}</ul>;
}

/** Workspace plugin as a directory row: logo, name, description, kind · by · uses, on/off. */
function Row({ p, onOpen }: { p: PluginEntry; onOpen: (k: string) => void }) {
  return (
    <button type="button" onClick={() => onOpen(p.key)} className="group flex w-full items-start gap-3 py-3 text-left">
      <PluginIcon icon={p.icon} logo={p.logo} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 font-medium"><span className="truncate group-hover:underline">{p.name}</span>{p.builtin ? <BadgeCheck className="size-4 shrink-0 text-zinc-400" aria-label="Built-in" /> : null}
          {p.attention ? <CircleAlert className="size-4 shrink-0 text-amber-600" aria-label={p.attention} /> : null}</span>
        <span className="muted block truncate text-sm">{p.description || '—'}</span>
        <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">{p.category} · By {p.by}{p.from ? ` · from ${p.from}` : ''}{p.uses ? ` · ${p.uses.toLocaleString('en-US')} use${p.uses === 1 ? '' : 's'}` : ''}</span>
      </span>
      <span className={`mt-1 shrink-0 rounded-full px-2 py-0.5 text-xs ${p.on ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400'}`}>{p.on ? 'On' : 'Off'}</span>
    </button>
  );
}

/** "Your plugins" list row (Claude style): logo, name + mark, "Connector · By X", ⋯ opens the detail. */
function YourRow({ p, onOpen }: { p: PluginEntry; onOpen: (k: string) => void }) {
  return (
    <div className="flex items-center gap-3 py-2.5">
      <PluginIcon icon={p.icon} logo={p.logo} />
      <button type="button" onClick={() => onOpen(p.key)} className="group min-w-0 flex-1 text-left">
        <span className="flex items-center gap-1.5"><span className="truncate font-medium group-hover:underline">{p.name}</span>{p.builtin || p.kind === 'connector' ? <BadgeCheck className="size-4 shrink-0 text-zinc-400" aria-hidden /> : null}
          {p.attention ? <CircleAlert className="size-4 shrink-0 text-amber-600" aria-label={p.attention} /> : null}</span>
        <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">{p.category} · By {p.by}</span>
      </button>
      <button type="button" className="btn-ghost px-2" onClick={() => onOpen(p.key)} aria-label={`${p.name} options`}><MoreHorizontal className="size-4" aria-hidden /></button>
    </div>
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
          className={`absolute top-full z-40 mt-2 w-60 rounded-xl border border-line bg-white p-1.5 text-sm shadow-float dark:border-line-dark dark:bg-bubble-dark ${align === 'right' ? 'right-0' : 'left-0'}`}>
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
function MenuAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" role="menuitem" className={MI} onClick={onClick}>{children}</button>;
}
function MenuLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href} role="menuitem" className={MI}>{children}</Link>;
}
function Radio({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={checked} className={MI} onClick={onClick}>
      <span className={`grid size-4 place-items-center rounded-full border ${checked ? 'border-brand-600' : 'border-zinc-300 dark:border-zinc-600'}`} aria-hidden>{checked ? <span className="size-2 rounded-full bg-brand-600" /> : null}</span>{children}
    </button>
  );
}
