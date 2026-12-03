'use client';
/**
 * Marketplaces tab of the Plugins page: GitHub repositories in the Claude plugin format, ranked by quality score
 * (with the criteria behind it), their skills and MCP connectors ranked by item score, and the import actions:
 *   skill      → AI service draft version `<marketplace>/<skill>` (activated later by an admin / approver)
 *   connector  → platform integration (kind mcp_server, created DISABLED; token optional, write-only), then recorded
 *                on the marketplace item so updates can be detected.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, CircleAlert, ExternalLink, RefreshCw, ScrollText, Server, Star, Store, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import type { Criterion, MarketplaceItemView, MarketplaceView } from '@/lib/server/ai';
import { repoOfUrl, repoUrl } from '@/lib/plugin-directory';
import { trpc } from '@/lib/trpc/react';
import { PLUGINS_QUERY_KEY } from './use-plugins';

const KEY = ['console', 'plugins', 'marketplaces'] as const;

async function post(body: unknown): Promise<unknown> {
  const r = await fetch('/api/plugins/marketplaces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => null)) as { error?: string } | null;
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j;
}

export function useMarketplaces() {
  return useQuery({
    queryKey: KEY, staleTime: 30_000,
    queryFn: async () => {
      const r = await fetch('/api/plugins/marketplaces', { cache: 'no-store' });
      if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`);
      return (await r.json()) as { marketplaces: MarketplaceView[]; items: MarketplaceItemView[] };
    },
  });
}

function useRefresh() {
  const qc = useQueryClient();
  return () => Promise.all([qc.invalidateQueries({ queryKey: KEY }), qc.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY })]);
}

const tone = (score: number) => score >= 75 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
  : score >= 50 ? 'bg-amber-50 text-amber-800 dark:bg-amber-950 dark:text-amber-200' : 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300';

export function ScoreBadge({ score, label = 'Score' }: { score: number; label?: string }) {
  return <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ${tone(score)}`} title={`${label} ${score}/100`}>{score}</span>;
}

function Criteria({ items }: { items: Criterion[] }) {
  return (
    <ul className="grid gap-1.5 text-xs sm:grid-cols-2">
      {items.map((c) => (
        <li key={c.id} className="flex items-center gap-2">
          <span className="w-28 shrink-0">{c.label}</span>
          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800" aria-hidden>
            <span className="block h-full rounded-full bg-sky-500" style={{ width: `${c.max ? (100 * c.points) / c.max : 0}%` }} />
          </span>
          <span className="w-12 shrink-0 text-right tabular-nums">{c.points}/{c.max}</span>
          <span className="muted w-32 shrink-0 truncate" title={c.detail}>{c.detail}</span>
        </li>
      ))}
    </ul>
  );
}

const ago = (iso: string | null | undefined) => {
  if (!iso) return 'unknown';
  const d = Math.round((Date.now() - Date.parse(iso)) / 86_400_000);
  return d <= 0 ? 'today' : d === 1 ? '1 day ago' : d < 60 ? `${d} days ago` : `${Math.round(d / 30)} months ago`;
};

export function MarketplacesTab({ q, canAuthor, canManageConnectors, onAdd, onOpenPlugin }: {
  q: string; canAuthor: boolean; canManageConnectors: boolean; onAdd: () => void; onOpenPlugin: (key: string) => void;
}) {
  const m = useMarketplaces();
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [connector, setConnector] = useState<MarketplaceItemView | null>(null);
  if (m.isLoading) return <p className="muted text-sm">Loading marketplaces…</p>;
  if (m.error) return <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">Marketplaces are unavailable: {(m.error as Error).message}</p>;
  const list = m.data?.marketplaces ?? [];
  if (!list.length) {
    return (
      <div className="rounded-2xl border border-dashed border-line p-8 text-center dark:border-line-dark">
        <Store className="mx-auto size-8 text-zinc-400" aria-hidden />
        <h2 className="mt-3 text-base font-medium">No marketplaces yet</h2>
        <p className="muted mx-auto mt-1 max-w-lg text-sm">Add a GitHub repository with Claude plugins (<code className="mono">.claude-plugin/marketplace.json</code>), a single plugin, or a folder of <code className="mono">SKILL.md</code> files. Its skills and MCP connectors are scanned and scored before anything is imported.</p>
        {canAuthor ? <button type="button" className="btn mt-4" onClick={onAdd}>Add marketplace</button> : <p className="muted mt-3 text-xs">A lead or admin can add one.</p>}
      </div>
    );
  }
  const needle = q.trim().toLowerCase();
  return (
    <div className="space-y-4">
      <p className="muted text-sm">Ranked by quality score: maintenance (last push), popularity (stars), license, plugin format and the average score of its items (format, safety scan, size, scripts).</p>
      {list.map((mp, idx) => {
        const items = (m.data?.items ?? []).filter((i) => i.marketplaceId === mp.marketplaceId && (!needle || `${i.name} ${i.description} ${i.plugin}`.toLowerCase().includes(needle)));
        const expanded = open[mp.marketplaceId] ?? idx === 0;
        return (
          <MarketplaceCard key={mp.marketplaceId} mp={mp} items={items} expanded={expanded} canAuthor={canAuthor} canAdmin={canManageConnectors}
            onToggle={() => setOpen((o) => ({ ...o, [mp.marketplaceId]: !expanded }))} onImportConnector={setConnector} onOpenPlugin={onOpenPlugin} />
        );
      })}
      <ImportConnectorDialog item={connector} onClose={() => setConnector(null)} onDone={(id) => { setConnector(null); onOpenPlugin(`conn:${id}`); }} />
    </div>
  );
}

function MarketplaceCard({ mp, items, expanded, canAuthor, canAdmin, onToggle, onImportConnector, onOpenPlugin }: {
  mp: MarketplaceView; items: MarketplaceItemView[]; expanded: boolean; canAuthor: boolean; canAdmin: boolean; onToggle: () => void;
  onImportConnector: (i: MarketplaceItemView) => void; onOpenPlugin: (key: string) => void;
}) {
  const refresh = useRefresh();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [why, setWhy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  async function act(label: string, body: unknown, success: string) {
    setBusy(label); setErr(null); setDone(null);
    try { await post(body); await refresh(); setDone(success); } catch (e) { setErr(e); } finally { setBusy(null); }
  }
  const meta = mp.repoMeta;
  return (
    <section className="rounded-2xl border border-line dark:border-line-dark" aria-label={mp.name}>
      <div className="flex items-start gap-3 p-4">
        <button type="button" className="mt-1 text-zinc-500" onClick={onToggle} aria-expanded={expanded} aria-label={expanded ? 'Collapse' : 'Expand'}>
          {expanded ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
        </button>
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200" aria-hidden><Store className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <h3 className="flex flex-wrap items-center gap-2 text-base font-medium">{mp.name}<ScoreBadge score={mp.score} label="Repository score" />
            <a href={mp.sourceUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-normal text-zinc-500">{meta.fullName ?? mp.sourceUrl}{mp.ref ? `@${mp.ref}` : ''}<ExternalLink className="size-3" aria-hidden /></a></h3>
          {mp.description ? <p className="muted truncate text-sm">{mp.description}</p> : null}
          <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-zinc-500">
            <span className="inline-flex items-center gap-1"><Star className="size-3" aria-hidden />{(meta.stars ?? 0).toLocaleString('en-US')}</span>
            <span>pushed {ago(meta.pushedAt)}</span><span>{meta.license ?? 'no license'}</span><span>{mp.layout}</span>
            <span>{mp.skills} skill{mp.skills === 1 ? '' : 's'} · {mp.connectors} connector{mp.connectors === 1 ? '' : 's'} · {mp.imported} imported</span>
            <span>synced {ago(mp.syncedAt)}{mp.commitSha ? ` · ${mp.commitSha.slice(0, 7)}` : ''}</span>
            {meta.archived ? <span className="text-red-700 dark:text-red-300">archived</span> : null}
          </p>
          {mp.status === 'error' || mp.error ? <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-200"><CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />{mp.status === 'error' ? 'Last sync failed: ' : ''}{mp.error}</p> : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" className="btn-ghost text-xs" onClick={() => setWhy((v) => !v)} aria-expanded={why}>Why this score</button>
          {canAuthor ? <button type="button" className="btn-ghost px-2" title="Sync now" aria-label="Sync now" disabled={!!busy} onClick={() => void act('sync', { op: 'sync', marketplaceId: mp.marketplaceId }, 'Synced.')}><RefreshCw className={`size-4 ${busy === 'sync' ? 'animate-spin' : ''}`} aria-hidden /></button> : null}
          {canAdmin ? (confirmRemove
            ? <span className="inline-flex gap-1"><button type="button" className="btn-danger text-xs" disabled={!!busy} onClick={() => void act('remove', { op: 'remove', marketplaceId: mp.marketplaceId }, 'Removed.')}>Remove source</button><button type="button" className="btn-ghost text-xs" onClick={() => setConfirmRemove(false)}>Cancel</button></span>
            : <button type="button" className="btn-ghost px-2" title="Remove (imported skills and connectors stay)" aria-label="Remove marketplace" onClick={() => setConfirmRemove(true)}><Trash2 className="size-4" aria-hidden /></button>) : null}
        </div>
      </div>
      {why ? <div className="border-t border-line px-4 py-3 dark:border-line-dark"><Criteria items={mp.criteria} /></div> : null}
      <div className="px-4"><MutationStatus error={err} pending={!!busy} success={done} /></div>
      {expanded ? (
        <ul className="divide-y divide-line border-t border-line dark:divide-line-dark dark:border-line-dark">
          {items.length ? items.map((i) => (
            <ItemRow key={i.itemId} i={i} canImport={i.kind === 'skill' ? canAuthor : canAdmin} busy={busy === i.itemId}
              onImport={() => i.kind === 'skill'
                ? void act(i.itemId, { op: 'importSkill', marketplaceId: mp.marketplaceId, itemId: i.itemId }, `${i.name}: draft ${i.importedAs ? 'update ' : ''}created. An admin or approver activates it.`)
                : onImportConnector(i)}
              onOpen={() => i.importedAs && onOpenPlugin(i.kind === 'skill' ? `skill:${i.importedAs}` : `conn:${i.importedAs}`)} />
          )) : <li className="muted px-4 py-3 text-sm">No items{items.length === 0 && mp.skills + mp.connectors > 0 ? ' match the search' : ''}.</li>}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * Undo an import. Skill: every tenant version is deprecated (agents stop using it). Connector: the platform integration
 * is deleted. Either way the item can be imported again.
 */
function UninstallButton({ i }: { i: MarketplaceItemView }) {
  const refresh = useRefresh();
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  async function run() {
    setPending(true); setErr(null);
    try { await post({ op: 'uninstall', marketplaceId: i.marketplaceId, itemId: i.itemId }); setConfirm(false); await refresh(); }
    catch (e) { setErr(e); } finally { setPending(false); }
  }
  if (!confirm) return <button type="button" className="btn-ghost text-xs text-red-700 dark:text-red-300" onClick={() => setConfirm(true)}><Trash2 className="size-3.5" aria-hidden />Uninstall</button>;
  return (
    <span className="flex flex-col items-end gap-1">
      <span className="max-w-56 text-right text-xs text-zinc-600 dark:text-zinc-300">{i.kind === 'skill' ? 'Agents stop using this skill (all its versions are deprecated).' : 'The connector is deleted, with its stored token.'}</span>
      <span className="inline-flex gap-1">
        <button type="button" className="btn-danger text-xs" disabled={pending} onClick={() => void run()}>{pending ? 'Uninstalling…' : 'Uninstall'}</button>
        <button type="button" className="btn-ghost text-xs" disabled={pending} onClick={() => setConfirm(false)}>Cancel</button>
      </span>
      <MutationStatus error={err} pending={false} />
    </span>
  );
}

function ItemRow({ i, canImport, busy, onImport, onOpen }: { i: MarketplaceItemView; canImport: boolean; busy: boolean; onImport: () => void; onOpen: () => void }) {
  const [why, setWhy] = useState(false);
  const blocked = i.findings.filter((f) => f.startsWith('blocked'));
  const notes = i.findings.filter((f) => !f.startsWith('blocked'));
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-3">
        <span className={`grid size-8 shrink-0 place-items-center rounded-lg ${i.kind === 'skill' ? 'bg-pink-50 text-pink-700 dark:bg-pink-950 dark:text-pink-300' : 'bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-300'}`} aria-hidden>
          {i.kind === 'skill' ? <ScrollText className="size-4" /> : <Server className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">{i.name}<ScoreBadge score={i.score} label="Item score" />
            <span className="text-xs font-normal text-zinc-500">{i.kind === 'skill' ? 'Skill' : 'Connector'}{i.plugin ? ` · ${i.plugin}` : ''}</span></p>
          <p className="muted line-clamp-2 text-sm">{i.description || (i.kind === 'connector' ? i.connector?.url : '—')}</p>
          {blocked.length ? <p className="mt-1 text-xs text-red-700 dark:text-red-300">{blocked.join(' · ')}</p> : null}
          {notes.length ? <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">{notes.join(' · ')}</p> : null}
          {why ? <div className="mt-2 space-y-2"><Criteria items={i.criteria} />{i.preview ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-sidebar p-3 text-xs dark:bg-sidebar-dark">{i.preview}{i.bodyChars > i.preview.length ? '\n…' : ''}</pre> : null}</div> : null}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          {i.importedAs ? (
            <>
              <button type="button" className="text-xs text-emerald-700 hover:underline dark:text-emerald-300" onClick={onOpen}>Imported as {i.importedAs.length > 28 ? `${i.importedAs.slice(0, 26)}…` : i.importedAs}</button>
              {i.updateAvailable && i.kind === 'skill' && canImport ? <button type="button" className="btn-secondary text-xs" disabled={busy} onClick={onImport}>Import update</button> : null}
              {i.updateAvailable && i.kind === 'connector' ? <span className="text-xs text-amber-700">changed upstream</span> : null}
              {canImport ? <UninstallButton i={i} /> : null}
            </>
          ) : i.importable ? (
            <button type="button" className="btn text-xs" disabled={!canImport || busy} onClick={onImport} title={canImport ? undefined : i.kind === 'skill' ? 'Importing a skill needs the lead or admin role' : 'Importing a connector needs the admin role'}>{busy ? 'Importing…' : 'Import'}</button>
          ) : <span className="text-xs text-red-700 dark:text-red-300">Not importable</span>}
          <button type="button" className="btn-ghost text-xs" onClick={() => setWhy((v) => !v)} aria-expanded={why}>{why ? 'Hide details' : 'Details'}</button>
        </div>
      </div>
    </li>
  );
}

// ------------------------------------------------------------------ dialogs
function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (!d) return; if (open && !d.open) d.showModal(); if (!open && d.open) d.close(); }, [open]);
  return (
    <dialog ref={ref} aria-label={title} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}
      className="modal">
      {open ? <><div className="modal-header"><h2 className="text-title-sm font-semibold">{title}</h2></div><div className="modal-body">{children}</div></> : null}
    </dialog>
  );
}

export function AddMarketplaceDialog({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: () => void }) {
  const refresh = useRefresh();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { if (open) { setError(null); setPending(false); } }, [open]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const ref = String(f.get('ref') ?? '').trim();
    setPending(true); setError(null);
    try { await post({ op: 'add', url: String(f.get('url') ?? '').trim(), ...(ref ? { ref } : {}) }); await refresh(); onAdded(); }
    catch (err) { setError(err); } finally { setPending(false); }
  }
  return (
    <Modal open={open} title="Add a marketplace" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3 text-sm">
        <p className="muted text-xs">A GitHub repository in the Claude plugin format (<code className="mono">.claude-plugin/marketplace.json</code> or <code className="mono">plugin.json</code>) or any repository with <code className="mono">SKILL.md</code> files. Only Markdown and <code className="mono">.mcp.json</code> are read; scripts are never imported or run.</p>
        <label className="flex flex-col gap-1">Repository URL <input name="url" type="url" required pattern="https://github\.com/.+/.+" placeholder="https://github.com/owner/repo" /></label>
        <label className="flex flex-col gap-1">Branch or tag <span className="muted text-xs">Optional; default branch otherwise.</span><input name="ref" maxLength={200} placeholder="main" /></label>
        <div className="mt-2 flex items-center justify-end gap-2">
          <MutationStatus error={error} pending={pending} />
          <button type="button" className="btn-secondary" onClick={onClose} disabled={pending}>Cancel</button>
          <button className="btn" disabled={pending}>{pending ? 'Scanning repository…' : 'Add and scan'}</button>
        </div>
      </form>
    </Modal>
  );
}

function ImportConnectorDialog({ item, onClose, onDone }: { item: MarketplaceItemView | null; onClose: () => void; onDone: (integrationId: string) => void }) {
  const refresh = useRefresh();
  const create = trpc.admin.integrations.create.useMutation();
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => { if (item) { setError(null); create.reset(); } }, [item?.itemId]); // eslint-disable-line react-hooks/exhaustive-deps
  const needsToken = !!item?.findings.some((f) => f.includes('token'));
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!item?.connector) return;
    const f = new FormData(e.currentTarget);
    const secret = String(f.get('secret') ?? '').trim();
    setPending(true); setError(null);
    try {
      const created = await create.mutateAsync({
        kind: 'mcp_server', name: String(f.get('name') ?? '').trim(),
        config: { serverName: String(f.get('serverName') ?? '').trim(), url: item.connector.url, trust: String(f.get('trust') ?? 'low') }, ...(secret ? { secret } : {}),
      });
      await post({ op: 'markImported', marketplaceId: item.marketplaceId, itemId: item.itemId, integrationId: created.integrationId });
      await refresh();
      onDone(created.integrationId);
    } catch (err) { setError(err); } finally { setPending(false); }
  }
  return (
    <Modal open={!!item} title={`Import connector ${item?.name ?? ''}`} onClose={onClose}>
      {item?.connector ? (
        <form onSubmit={submit} className="grid gap-3 text-sm">
          <p className="muted text-xs">Creates an MCP server integration, <strong>disabled</strong>. Enable and test it from its detail panel; once enabled its tools are available to your agents (as <code className="mono">mcpt.{item.connector.serverName}.*</code>) through the tool gateway, with policy checks and audit.</p>
          <label className="flex flex-col gap-1">Server URL <input value={item.connector.url} readOnly className="mono" /></label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1">Display name <input name="name" required maxLength={80} defaultValue={item.name} /></label>
            <label className="flex flex-col gap-1">Server name <input name="serverName" required pattern="[a-z0-9_]{1,40}" className="mono" defaultValue={item.connector.serverName} /></label>
            <label className="flex flex-col gap-1">Trust level
              <select name="trust" defaultValue="low"><option value="low">Low: results treated as untrusted</option><option value="medium">Medium</option><option value="high">High</option></select></label>
            <label className="flex flex-col gap-1">Bearer token {needsToken ? <span className="text-xs text-amber-700">(this server expects one)</span> : <span className="muted text-xs">(optional)</span>}
              <input name="secret" type="password" autoComplete="off" maxLength={16384} /></label>
          </div>
          <div className="mt-2 flex items-center justify-end gap-2">
            <MutationStatus error={error} pending={pending} />
            <button type="button" className="btn-secondary" onClick={onClose} disabled={pending}>Cancel</button>
            <button className="btn" disabled={pending}>Create connector</button>
          </div>
        </form>
      ) : <p className="muted text-sm">This item has no remote URL.</p>}
    </Modal>
  );
}

// ------------------------------------------------------------------ install from the directory
/**
 * Install a directory entry: add its GitHub repository as a marketplace (scan + score), then import its skills and
 * connectors right here. `plugin` narrows a multi-plugin repository to one plugin's items.
 */
export function DirectoryInstall({ repo, plugin, canAuthor, canAdmin, onOpenPlugin }: {
  repo: string; plugin?: string | undefined; canAuthor: boolean; canAdmin: boolean; onOpenPlugin: (key: string) => void;
}) {
  const m = useMarketplaces();
  const refresh = useRefresh();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const [connector, setConnector] = useState<MarketplaceItemView | null>(null);
  const mp = (m.data?.marketplaces ?? []).find((x) => repoOfUrl(x.sourceUrl) === repo.toLowerCase()) ?? null;
  async function act(label: string, body: unknown, success: string) {
    setBusy(label); setErr(null); setDone(null);
    try { await post(body); await refresh(); setDone(success); } catch (e) { setErr(e); } finally { setBusy(null); }
  }
  if (m.isLoading) return <p className="muted text-sm">Checking your marketplaces…</p>;
  if (!mp) {
    return (
      <div className="space-y-2">
        <button type="button" className="btn w-full sm:w-auto" disabled={!canAuthor || !!busy}
          title={canAuthor ? undefined : 'Installing needs the lead or admin role'}
          onClick={() => void act('add', { op: 'add', url: repoUrl(repo) }, 'Repository scanned. Import the items below.')}>
          {busy === 'add' ? 'Scanning repository…' : 'Install'}
        </button>
        <p className="muted text-xs">{canAuthor
          ? 'Adds the repository as a marketplace: its skills and MCP connectors are scanned and scored, then you choose what to import. Scripts are never imported or run.'
          : 'A lead or admin can install it.'}</p>
        <MutationStatus error={err} pending={false} success={done} />
      </div>
    );
  }
  const want = plugin?.toLowerCase();
  const all = (m.data?.items ?? []).filter((i) => i.marketplaceId === mp.marketplaceId);
  const items = want ? all.filter((i) => (i.plugin ?? '').toLowerCase() === want || i.name.toLowerCase() === want) : all;
  const shown = items.length ? items : all;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm"><span className="font-medium text-emerald-700 dark:text-emerald-400">Installed</span><span className="muted"> · score {mp.score}/100 · synced {ago(mp.syncedAt)}</span></p>
        {canAuthor ? <button type="button" className="btn-ghost text-xs" disabled={!!busy} onClick={() => void act('sync', { op: 'sync', marketplaceId: mp.marketplaceId }, 'Synced.')}><RefreshCw className={`size-3.5 ${busy === 'sync' ? 'animate-spin' : ''}`} aria-hidden />Sync</button> : null}
      </div>
      <MutationStatus error={err} pending={!!busy && busy !== 'sync'} success={done} />
      {shown.length ? (
        <ul className="divide-y divide-line rounded-xl border border-line dark:divide-line-dark dark:border-line-dark">
          {shown.map((i) => (
            <ItemRow key={i.itemId} i={i} canImport={i.kind === 'skill' ? canAuthor : canAdmin} busy={busy === i.itemId}
              onImport={() => i.kind === 'skill'
                ? void act(i.itemId, { op: 'importSkill', marketplaceId: mp.marketplaceId, itemId: i.itemId }, `${i.name}: draft created. An admin or approver activates it.`)
                : setConnector(i)}
              onOpen={() => i.importedAs && onOpenPlugin(i.kind === 'skill' ? `skill:${i.importedAs}` : `conn:${i.importedAs}`)} />
          ))}
        </ul>
      ) : <p className="muted text-sm">No skills or connectors were found in this repository.</p>}
      <ImportConnectorDialog item={connector} onClose={() => setConnector(null)} onDone={(id) => { setConnector(null); onOpenPlugin(`conn:${id}`); }} />
    </div>
  );
}
