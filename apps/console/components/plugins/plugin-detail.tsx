'use client';
/** Detail sheet of one plugin with the actions its kind really has (toggle for me, activate / deprecate, enable / test). */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, CircleAlert, X } from 'lucide-react';
import Link from 'next/link';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Markdown } from '@/components/markdown';
import { MutationStatus } from '@/components/mutation-status';
import type { PluginCatalog, PluginEntry } from '@/lib/plugins';
import type { SkillView } from '@/lib/server/ai';
import { trpc } from '@/lib/trpc/react';
import { ConnectorSettings } from './connector-setup';
import { PluginIcon } from './plugin-icon';
import { useRefreshPlugins } from './use-plugins';

export function PluginDetail({ p, catalog, onClose, onToggle, toggleDisabled, switchEl }: {
  p: PluginEntry; catalog: PluginCatalog | undefined; onClose: () => void; onToggle: () => void; toggleDisabled: boolean; switchEl: ReactNode;
}) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/20" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside role="dialog" aria-modal="true" aria-label={p.name} className="scroll-thin flex h-full w-full max-w-xl flex-col overflow-y-auto bg-canvas shadow-xl dark:bg-canvas-dark">
        <div className="flex items-start gap-4 border-b border-line p-6 dark:border-line-dark">
          <PluginIcon icon={p.icon} logo={p.logo} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-1.5 text-xl font-semibold">{p.name}{p.builtin ? <BadgeCheck className="size-5 text-zinc-400" aria-label="Built-in" /> : null}</h2>
            <p className="muted text-sm">{p.category} · By {p.by}</p>
          </div>
          <button type="button" className="btn-ghost px-2" onClick={onClose} aria-label="Close"><X className="size-5" aria-hidden /></button>
        </div>
        <div className="space-y-6 p-6 text-sm">
          {p.description ? <p>{p.description}</p> : null}
          {p.attention ? <p className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-amber-900 dark:bg-amber-950 dark:text-amber-200"><CircleAlert className="size-4" aria-hidden />{p.attention}</p> : null}
          {p.selfToggle ? (
            <button type="button" role="switch" aria-checked={p.on} disabled={toggleDisabled} onClick={onToggle}
              className="flex w-full items-center gap-3 rounded-xl border border-line p-3 text-left disabled:opacity-50 dark:border-line-dark" title={toggleDisabled ? 'Turn another skill off first' : undefined}>
              <span className="flex-1"><span className="block font-medium">Use in the Workspace assistant</span>
                <span className="muted block text-xs">{p.kind === 'skill' ? 'The assistant follows this skill when your request matches it. Saved in this browser.' : 'Gives the assistant these platform tools. Saved in this browser.'}</span></span>
              {switchEl}
            </button>
          ) : null}
          {p.kind === 'tools' ? <ToolsBody p={p} /> : p.kind === 'skill' ? <SkillBody p={p} catalog={catalog} /> : <ConnectorBody p={p} catalog={catalog} onRemoved={onClose} />}
        </div>
      </aside>
    </div>
  );
}

function Facts({ items }: { items: [string, ReactNode][] }) {
  return <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1.5">{items.map(([k, v]) => <Fragment key={k}><dt className="muted">{k}</dt><dd className="min-w-0 break-words">{v}</dd></Fragment>)}</dl>;
}

function ToolsBody({ p }: { p: PluginEntry }) {
  return (
    <section>
      <h3 className="mb-2 font-medium">Tools</h3>
      <ul className="flex flex-wrap gap-1.5">{(p.meta.tools ?? '').split(', ').map((t) => <li key={t} className="chip mono text-xs">{t}</li>)}</ul>
      <p className="muted mt-3 text-xs">Built into the console. Reads always respect your roles; writes follow the Workspace mode (Supervised = you confirm each change).</p>
    </section>
  );
}

// ------------------------------------------------------------------ skills
async function post(body: unknown) {
  const r = await fetch('/api/agents/skills', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => null)) as { error?: string } | null;
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j;
}

function SkillBody({ p, catalog }: { p: PluginEntry; catalog: PluginCatalog | undefined }) {
  const refresh = useRefreshPlugins();
  const q = useQuery({
    queryKey: ['console', 'plugins', 'skill', p.id],
    queryFn: async () => { const r = await fetch(`/api/plugins/skill?id=${encodeURIComponent(p.id)}`); if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`); return (await r.json()) as SkillView; },
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  async function act(op: 'activate' | 'deprecate', version: string) {
    setBusy(true); setErr(null); setDone(null);
    try { await post({ op, skillId: p.id, version }); setDone(op === 'activate' ? `Version ${version} is now active.` : `Version ${version} deprecated.`); await Promise.all([q.refetch(), refresh()]); }
    catch (e) { setErr(e); } finally { setBusy(false); }
  }
  const s = q.data;
  const installed = (s?.versions ?? []).filter((v) => v.source === 'tenant' && v.status !== 'deprecated');
  /** Uninstall = deprecate every tenant version: agents stop using it, the marketplace offers it again. */
  async function uninstall() {
    setBusy(true); setErr(null); setDone(null);
    try {
      for (const v of installed) await post({ op: 'deprecate', skillId: p.id, version: v.version });
      setDone(s?.builtin ? 'Uninstalled. The built-in version of this skill is used again.' : 'Uninstalled. Agents no longer use this skill.');
      setConfirmUninstall(false);
      await Promise.all([q.refetch(), refresh()]);
    } catch (e) { setErr(e); } finally { setBusy(false); }
  }
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  return (
    <>
      <Facts items={[['Skill id', <span key="i" className="mono">{p.id}</span>], ['Active version', p.meta.version ?? '-'], ['Agent roles', p.meta.roles ?? 'none'], ['Triggers', p.meta.keywords || <span key="t" className="muted">summary only</span>]]} />
      {q.isLoading ? <p className="muted">Loading versions…</p> : null}
      {q.error ? <p className="text-red-700 dark:text-red-300">{(q.error as Error).message}</p> : null}
      {s ? (
        <section>
          <h3 className="mb-2 font-medium">Versions</h3>
          <ul className="divide-y divide-line rounded-xl border border-line dark:divide-line-dark dark:border-line-dark">
            {[...(s.builtin && !s.versions.some((v) => v.source === 'builtin') ? [s.builtin] : []), ...s.versions].reverse().map((v) => (
              <li key={`${v.source}-${v.version}`} className="flex items-center gap-3 px-3 py-2">
                <span className="mono w-16">{v.version}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs ${v.status === 'active' ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' : v.status === 'draft' ? 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200' : 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800'}`}>{v.status}</span>
                <span className="muted min-w-0 flex-1 truncate text-xs" title={v.changeNote}>{v.source === 'builtin' ? 'built-in' : `by ${v.createdBy}`}{v.changeNote ? ` · ${v.changeNote}` : ''}</span>
                {catalog?.canActivateSkills && v.status === 'draft' ? <button type="button" className="btn-secondary text-xs" disabled={busy} onClick={() => void act('activate', v.version)}>Activate</button> : null}
                {catalog?.canActivateSkills && v.status === 'active' && v.source === 'tenant' ? <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={() => void act('deprecate', v.version)}>Deprecate</button> : null}
              </li>
            ))}
          </ul>
          {catalog?.canActivateSkills && installed.length ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {confirmUninstall ? (
                <>
                  <span className="text-xs text-zinc-600 dark:text-zinc-300">Deprecate {installed.length === 1 ? 'its version' : `all ${installed.length} versions`}? Agents stop using it; you can import or reactivate it later.</span>
                  <button type="button" className="btn-danger text-xs" disabled={busy} onClick={() => void uninstall()}>Uninstall</button>
                  <button type="button" className="btn-ghost text-xs" disabled={busy} onClick={() => setConfirmUninstall(false)}>Cancel</button>
                </>
              ) : <button type="button" className="btn-ghost text-xs text-red-700 dark:text-red-300" onClick={() => setConfirmUninstall(true)}>Uninstall skill</button>}
            </div>
          ) : null}
          <div className="mt-2"><MutationStatus error={err} pending={busy} success={done} /></div>
          {!catalog?.canActivateSkills && s.versions.some((v) => v.status === 'draft') ? <p className="muted mt-2 text-xs">A draft is activated by an admin or approver{' '}(another person than its author when four-eyes is on).</p> : null}
          {s.effective ? (
            <details className="mt-4" open>
              <summary className="cursor-pointer font-medium">Instructions (v{s.effective.version})</summary>
              <div className="prose-sm mt-2 max-h-[28rem] overflow-y-auto rounded-xl bg-sidebar p-4 dark:bg-sidebar-dark"><Markdown text={s.effective.body || s.effective.summary} /></div>
            </details>
          ) : null}
          <p className="mt-4 text-xs"><Link href="/agents/skills">Manage versions and role bindings →</Link></p>
        </section>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------ connectors
function ConnectorBody({ p, catalog, onRemoved }: { p: PluginEntry; catalog: PluginCatalog | undefined; onRemoved: () => void }) {
  const refresh = useRefreshPlugins();
  const qc = useQueryClient();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const remove = trpc.admin.integrations.delete.useMutation({
    onSuccess: async () => {
      // the marketplace item it came from becomes importable again
      await fetch('/api/plugins/marketplaces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'forgetConnector', integrationId: p.id }) }).catch(() => undefined);
      await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ['console', 'plugins', 'marketplaces'] })]);
      onRemoved();
    },
  });
  const setEnabled = trpc.admin.integrations.setEnabled.useMutation({ onSuccess: () => void refresh() });
  const test = trpc.admin.integrations.test.useMutation({ onSuccess: () => void refresh() });
  const health = p.meta.health ?? 'unknown';
  return (
    <>
      <Facts items={[['Type', p.meta.kind ?? '-'], ['Status', p.on ? 'Enabled for the agents' : 'Disabled'], ['Health', <span key="h" className={health === 'healthy' ? 'text-emerald-700 dark:text-emerald-300' : health === 'unhealthy' ? 'text-red-700 dark:text-red-300' : 'muted'}>{health}</span>], ['Updated', p.meta.updated ? new Date(p.meta.updated).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '-']]} />
      <p className="muted text-xs">Connectors are used by the agents through the tool gateway (every call is policy-checked and audited). The Workspace assistant does not call them directly.</p>
      {catalog?.canManageConnectors ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={p.on ? 'btn-secondary' : 'btn'} disabled={setEnabled.isPending} onClick={() => setEnabled.mutate({ id: p.id, enabled: !p.on })}>{p.on ? 'Disable' : 'Enable'}</button>
          <button type="button" className="btn-secondary" disabled={test.isPending} onClick={() => test.mutate({ id: p.id })}>Test connection</button>
          {confirmRemove ? (
            <span className="inline-flex items-center gap-1">
              <button type="button" className="btn-danger" disabled={remove.isPending} onClick={() => remove.mutate({ id: p.id })}>{remove.isPending ? 'Removing…' : 'Remove connector'}</button>
              <button type="button" className="btn-ghost" disabled={remove.isPending} onClick={() => setConfirmRemove(false)}>Cancel</button>
            </span>
          ) : <button type="button" className="btn-ghost text-red-700 dark:text-red-300" onClick={() => setConfirmRemove(true)}>Uninstall</button>}
          <MutationStatus error={setEnabled.error ?? test.error ?? remove.error} pending={setEnabled.isPending || test.isPending || remove.isPending}
            success={test.data ? `Test: ${test.data.health.status}${test.data.health.detail ? ` (${test.data.health.detail})` : ''}` : null} />
        </div>
      ) : <p className="muted text-xs">Only an admin can enable, test or change connectors.</p>}
      {catalog?.canManageConnectors ? <ConnectorSettings id={p.id} /> : null}
    </>
  );
}
