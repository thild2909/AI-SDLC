'use client';
/**
 * Composer "+" → Plugins: search, built-in tool groups (switches), connectors summary, skills for the assistant
 * (check = the skill's instructions are added to the assistant prompt), "Manage plugins" → /plugins.
 */
import { ArrowUpRight, Check, Plug, Search } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import type { ChatOptions } from '@/lib/chat';
import { filterPlugins, MAX_CHAT_SKILLS, sortPlugins, togglePlugin, type PluginEntry } from '@/lib/plugins';
import { PluginIcon } from './plugin-icon';
import { usePlugins } from './use-plugins';

const ROW = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ink outline-none hover:bg-hover focus-visible:bg-hover disabled:cursor-not-allowed disabled:opacity-40 dark:text-zinc-100 dark:hover:bg-hover-dark dark:focus-visible:bg-hover-dark';

export function Switch({ on }: { on: boolean }) {
  return (
    <span aria-hidden className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${on ? 'bg-sky-600' : 'bg-zinc-300 dark:bg-zinc-600'}`}>
      <span className={`inline-block size-4 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
    </span>
  );
}

export function PluginsSubmenu({ menuClass, options, onOptions, onNavigate }: { menuClass: string; options: ChatOptions; onOptions: (fn: (o: ChatOptions) => ChatOptions) => void; onNavigate: () => void }) {
  const [q, setQ] = useState('');
  const { entries, loading, catalog } = usePlugins(options);
  const shown = filterPlugins(entries, { q });
  const tools = shown.filter((p) => p.kind === 'tools');
  // most used first (agents + assistant, 30 days), then on, then name
  const skills = sortPlugins(shown.filter((p) => p.kind === 'skill' && p.selfToggle));
  const connectors = entries.filter((p) => p.kind === 'connector');
  const activeConnectors = connectors.filter((p) => p.on).length;
  const full = options.skills.length >= MAX_CHAT_SKILLS;
  const toggle = (p: PluginEntry) => onOptions((o) => togglePlugin(o, p));

  return (
    <div role="menu" data-menu="plugins" aria-label="Plugins" className={`${menuClass} flex w-80! flex-col p-0!`}>
      <label className="flex items-center gap-2 border-b border-line px-3 py-2.5 dark:border-line-dark">
        <Search className="size-4 text-zinc-400" aria-hidden />
        <span className="sr-only">Search plugins</span>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search plugins" autoComplete="off"
          className="w-full border-0 bg-transparent p-0 text-sm shadow-none outline-none ring-0 placeholder:text-zinc-400 focus:ring-0" />
      </label>
      <div className="scroll-thin max-h-80 overflow-y-auto p-1.5">
        {tools.map((p) => (
          <button key={p.key} type="button" role="menuitemcheckbox" aria-checked={p.on} className={ROW} onClick={() => toggle(p)} title={p.description}>
            <PluginIcon icon={p.icon} logo={p.logo} size="sm" /><span className="min-w-0 flex-1 truncate">{p.name}</span><Switch on={p.on} />
          </button>
        ))}
        {!q || connectors.some((c) => filterPlugins([c], { q }).length) ? (
          <Link href="/plugins?tab=connectors" role="menuitem" className={`${ROW} no-underline hover:no-underline`} onClick={onNavigate}>
            <Plug className="size-[18px] shrink-0 text-zinc-500" strokeWidth={1.75} aria-hidden />
            <span className="min-w-0 flex-1 leading-tight"><span className="block">Connectors</span><span className="muted block text-xs">{catalog ? `${activeConnectors} active for your agents` : 'Loading…'}</span></span>
          </Link>
        ) : null}
        <div role="separator" className="mx-2.5 my-1.5 border-t border-line dark:border-line-dark" />
        <p className="eyebrow px-2.5 pb-1 pt-0.5">Skills for the assistant{options.skills.length ? ` · ${options.skills.length}/${MAX_CHAT_SKILLS}` : ''}</p>
        {loading ? <p className="muted px-2.5 py-1.5 text-xs">Loading skills…</p> : null}
        {catalog?.errors.skills ? <p className="muted px-2.5 py-1.5 text-xs">Skills unavailable: {catalog.errors.skills}</p> : null}
        {!loading && !catalog?.errors.skills && !skills.length ? <p className="muted px-2.5 py-1.5 text-xs">{q ? 'No matching skills.' : 'No active skills yet.'}</p> : null}
        {skills.map((p) => (
          <button key={p.key} type="button" role="menuitemcheckbox" aria-checked={p.on} disabled={!p.on && full} className={ROW} onClick={() => toggle(p)}
            title={!p.on && full ? `At most ${MAX_CHAT_SKILLS} skills at once` : p.description}>
            <PluginIcon icon="skill" size="sm" /><span className="min-w-0 flex-1 truncate">{p.id}</span>
            {p.on ? <Check className="size-4 shrink-0 text-sky-600" aria-hidden /> : <span className="size-4 shrink-0" aria-hidden />}
          </button>
        ))}
      </div>
      <div className="border-t border-line p-1.5 dark:border-line-dark">
        <Link href="/plugins" role="menuitem" className={`${ROW} no-underline hover:no-underline`} onClick={onNavigate}>
          <Plug className="size-[18px] shrink-0 text-zinc-500" strokeWidth={1.75} aria-hidden /><span className="flex-1">Manage plugins</span><ArrowUpRight className="size-4 text-zinc-400" aria-hidden />
        </Link>
      </div>
    </div>
  );
}
