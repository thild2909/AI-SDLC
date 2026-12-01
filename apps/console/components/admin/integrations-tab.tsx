'use client';
/** Integrations registry: cards with health + test connection (via the tool-gateway), enable/disable, write-only secrets. */
import { Plug, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, Empty, Time } from '@/components/ui';
import { INTEGRATION_INFO, INTEGRATION_KINDS, parseJsonObject, type IntegrationKindOption } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import type { RouterOutputs } from '@/lib/trpc/types';
import { ConfirmButton, Drawer, QueryState } from './shared';

type Integration = RouterOutputs['admin']['integrations']['list']['items'][number];

export function IntegrationsTab() {
  const q = trpc.admin.integrations.list.useQuery();
  const [adding, setAdding] = useState(false);
  const items = q.data?.items ?? [];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="muted text-sm">{q.data ? `${items.length} connected · ${items.filter((i) => i.enabled).length} enabled · ${items.filter((i) => i.health.status === 'unhealthy').length} failing` : ''}</p>
        {!adding ? <button type="button" className="btn" onClick={() => setAdding(true)}><Plus className="size-4" aria-hidden />Add integration</button> : null}
      </div>
      {adding ? <CreateIntegration onClose={() => setAdding(false)} /> : null}
      <QueryState q={q} label="admin.integrations.list">
        {(d) => d.items.length === 0 ? <Empty>No integrations yet. The tool gateway uses its defaults until you add one.</Empty> : (
          <ul className="grid gap-4 xl:grid-cols-2" aria-label="Integrations">{d.items.map((i) => <li key={i.integrationId}><IntegrationCard i={i} /></li>)}</ul>
        )}
      </QueryState>
    </div>
  );
}

function IntegrationCard({ i }: { i: Integration }) {
  const utils = trpc.useUtils();
  const done = () => void utils.admin.integrations.list.invalidate();
  const toggle = trpc.admin.integrations.setEnabled.useMutation({ onSuccess: done });
  const test = trpc.admin.integrations.test.useMutation({ onSuccess: done });
  const del = trpc.admin.integrations.delete.useMutation({ onSuccess: done });
  const update = trpc.admin.integrations.update.useMutation({ onSuccess: () => { done(); setSecret(''); } });
  const [secret, setSecret] = useState('');
  const info = INTEGRATION_INFO[i.kind as IntegrationKindOption];
  const dot = i.health.status === 'healthy' ? 'bg-emerald-500' : i.health.status === 'unhealthy' ? 'bg-red-500' : 'bg-amber-400';
  return (
    <article className="panel flex h-full flex-col" aria-labelledby={`h-${i.integrationId}`}>
      <header className="flex items-start gap-3 p-5 pb-4">
        <span className="icon-tile"><Plug className="size-[18px]" strokeWidth={1.75} aria-hidden="true" /></span>
        <div className="min-w-0 flex-1">
          <h3 id={`h-${i.integrationId}`} className="truncate text-base">{i.name}</h3>
          <p className="muted truncate text-xs">{info?.label ?? i.kind}{info?.category ? ` · ${info.category}` : ''}</p>
        </div>
        <Badge value={i.enabled ? 'active' : 'paused'} label={i.enabled ? 'Enabled' : 'Disabled'} />
      </header>
      <dl className="mx-5 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 rounded-lg bg-sidebar p-3 text-xs dark:bg-sidebar-dark">
        <dt className="muted">Health</dt>
        <dd className="flex items-center gap-1.5"><span aria-hidden className={`size-2 rounded-full ${dot}`} />{i.health.status}{i.health.checkedAt ? <span className="muted">· <Time iso={i.health.checkedAt} />{i.health.latencyMs !== null ? ` · ${i.health.latencyMs} ms` : ''}</span> : <span className="muted">· never tested</span>}</dd>
        <dt className="muted">Secret</dt>
        <dd>{i.secretLabel ? (i.hasSecret ? `${i.secretLabel}: stored` : <span className={i.secretRequired ? 'text-amber-700 dark:text-amber-300' : ''}>{i.secretLabel}: missing{i.secretRequired ? ', needed to enable' : ''}</span>) : 'Uses linked credentials'}</dd>
        {i.health.detail ? <><dt className="muted">Detail</dt><dd className="break-words">{i.health.detail}</dd></> : null}
        <dt className="muted">ID</dt><dd className="mono truncate">{i.integrationId}</dd>
      </dl>
      {test.data ? <p role="status" className={`mx-5 mt-3 text-sm ${test.data.lastTest.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{test.data.lastTest.ok ? 'Connection OK' : 'Connection failed'} · {test.data.lastTest.probe}: {test.data.lastTest.detail}</p> : null}
      <div className="mx-5 mb-4 mt-3 space-y-2">
        <details className="text-sm"><summary className="muted cursor-pointer select-none">Configuration</summary><div className="mt-2"><DataBlock value={i.config} /></div></details>
        {i.secretLabel ? (
          <details className="text-sm"><summary className="muted cursor-pointer select-none">{i.hasSecret ? 'Rotate' : 'Set'} {i.secretLabel.toLowerCase()}</summary>
            <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (secret) update.mutate({ id: i.integrationId, secret, expectedVersion: i.version }); }}>
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs"><span className="sr-only">{i.secretLabel}</span>
                {i.kind === 'github_app' ? <textarea rows={2} value={secret} onChange={(e) => setSecret(e.target.value)} className="font-mono text-xs" autoComplete="off" /> : <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder="Write-only, encrypted" />}
              </label>
              <button className="btn-secondary" disabled={!secret || update.isPending}>Save</button>
            </form>
          </details>
        ) : null}
      </div>
      <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-line px-5 py-3 dark:border-line-dark">
        <button type="button" className="btn-secondary" disabled={test.isPending} onClick={() => test.mutate({ id: i.integrationId })}>{test.isPending ? 'Testing…' : 'Test connection'}</button>
        <button type="button" className={i.enabled ? 'btn-ghost' : 'btn'} disabled={toggle.isPending} onClick={() => toggle.mutate({ id: i.integrationId, enabled: !i.enabled })}>{i.enabled ? 'Disable' : 'Enable'}</button>
        <span className="ml-auto">{!i.enabled ? <ConfirmButton label="Delete" confirmLabel="Delete integration" onConfirm={() => del.mutate({ id: i.integrationId })} /> : null}</span>
      </div>
      <div className="px-5 empty:hidden"><MutationStatus error={toggle.error ?? test.error ?? del.error ?? update.error} pending={toggle.isPending || del.isPending || update.isPending} /></div>
    </article>
  );
}

function CreateIntegration({ onClose }: { onClose: () => void }) {
  const utils = trpc.useUtils();
  const [kind, setKind] = useState<IntegrationKindOption>('jira');
  const [config, setConfig] = useState(JSON.stringify(INTEGRATION_INFO.jira.configTemplate, null, 2));
  const [err, setErr] = useState<string | null>(null);
  const create = trpc.admin.integrations.create.useMutation({ onSuccess: () => { void utils.admin.integrations.list.invalidate(); } });
  const info = INTEGRATION_INFO[kind];
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const c = parseJsonObject(config);
    if (!c.ok) { setErr(`Configuration: ${c.error}`); return; }
    setErr(null);
    const secret = String(f.get('secret') ?? '');
    create.mutate({ kind, name: String(f.get('name') ?? ''), config: c.value, ...(secret ? { secret } : {}) });
  }
  return (
    <Drawer open title="Add an integration" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2" aria-label="Register integration">
        <label className="flex flex-col gap-1 text-sm">Type
          <select value={kind} onChange={(e) => { const k = e.target.value as IntegrationKindOption; setKind(k); setConfig(JSON.stringify(INTEGRATION_INFO[k].configTemplate, null, 2)); }}>
            {INTEGRATION_KINDS.map((k) => <option key={k} value={k}>{INTEGRATION_INFO[k].category}: {INTEGRATION_INFO[k].label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Name <input name="name" required maxLength={120} placeholder={`${info.label} (production)`} /></label>
        <label className="flex flex-col gap-1 text-sm sm:col-span-2">Configuration <span className="muted text-xs">JSON. Do not put secrets here.</span>
          <textarea rows={6} value={config} onChange={(e) => setConfig(e.target.value)} spellCheck={false} className="font-mono text-xs" />
        </label>
        {info.secretLabel ? (
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">{info.secretLabel} <span className="muted text-xs">Write-only, encrypted at rest.</span>
            {kind === 'github_app' ? <textarea name="secret" rows={3} className="font-mono text-xs" autoComplete="off" /> : <input name="secret" type="password" autoComplete="new-password" />}
          </label>
        ) : <p className="muted text-sm sm:col-span-2">This type uses the credentials of its linked integration.</p>}
        {err ? <p role="alert" className="text-sm text-red-700 sm:col-span-2 dark:text-red-300">{err}</p> : null}
        <div className="flex flex-wrap items-center gap-3 sm:col-span-2"><button className="btn" disabled={create.isPending}>Add (starts disabled)</button><MutationStatus error={create.error} pending={create.isPending} success={create.data ? `Added ${create.data.name}. Test it, then enable it.` : null} /></div>
      </form>
    </Drawer>
  );
}
