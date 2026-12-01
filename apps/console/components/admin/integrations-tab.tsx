'use client';
/** Integrations registry: cards with health + test connection (via the tool-gateway), enable/disable, write-only secrets. */
import { Plug } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, Empty, Section, Time } from '@/components/ui';
import { healthTone, INTEGRATION_INFO, INTEGRATION_KINDS, parseJsonObject, type IntegrationKindOption } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import type { RouterOutputs } from '@/lib/trpc/types';
import { ConfirmButton, QueryState } from './shared';

type Integration = RouterOutputs['admin']['integrations']['list']['items'][number];

export function IntegrationsTab() {
  const q = trpc.admin.integrations.list.useQuery();
  return (
    <div className="space-y-6">
      <CreateIntegration />
      <QueryState q={q} label="admin.integrations.list">
        {(d) => d.items.length === 0 ? <Empty>No integrations registered. The tool-gateway uses its environment configuration until a tenant integration is enabled.</Empty> : (
          <ul className="grid gap-4 lg:grid-cols-2" aria-label="Integrations">{d.items.map((i) => <li key={i.integrationId}><IntegrationCard i={i} /></li>)}</ul>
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
  return (
    <article className="card space-y-3" aria-labelledby={`h-${i.integrationId}`}>
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 id={`h-${i.integrationId}`} className="inline-flex items-center gap-2 font-semibold"><Plug className="size-4" aria-hidden="true" />{i.name}</h3>
          <p className="muted text-xs">{info?.label ?? i.kind} · {info?.category} · <span className="mono">{i.integrationId}</span></p>
        </div>
        <div className="flex flex-wrap gap-1">
          <Badge value={i.enabled ? 'active' : 'paused'} label={i.enabled ? 'Enabled' : 'Disabled'} />
          <Badge value={i.health.status} tone={healthTone(i.health.status)} label={`Health: ${i.health.status}`} />
        </div>
      </header>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="muted">Secret</dt><dd>{i.secretLabel ? (i.hasSecret ? `${i.secretLabel}: stored (encrypted, write-only)` : `${i.secretLabel}: missing${i.secretRequired ? ' — required to enable' : ''}`) : 'uses linked credentials'}</dd>
        <dt className="muted">Last check</dt><dd>{i.health.checkedAt ? <><Time iso={i.health.checkedAt} />{i.health.latencyMs !== null ? ` · ${i.health.latencyMs} ms` : ''}</> : 'never tested'}</dd>
        {i.health.detail ? <><dt className="muted">Detail</dt><dd className="break-words">{i.health.detail}</dd></> : null}
      </dl>
      <DataBlock value={i.config} label="Configuration" />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-secondary" disabled={test.isPending} onClick={() => test.mutate({ id: i.integrationId })}>{test.isPending ? 'Testing…' : 'Test connection'}</button>
        <button type="button" className={i.enabled ? 'btn-ghost' : 'btn'} disabled={toggle.isPending} onClick={() => toggle.mutate({ id: i.integrationId, enabled: !i.enabled })}>{i.enabled ? 'Disable' : 'Enable'}</button>
        {!i.enabled ? <ConfirmButton label="Delete" confirmLabel="Delete integration" onConfirm={() => del.mutate({ id: i.integrationId })} /> : null}
      </div>
      {test.data ? <p role="status" className={`text-sm ${test.data.lastTest.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{test.data.lastTest.ok ? 'Connection OK' : 'Connection failed'} — {test.data.lastTest.probe}: {test.data.lastTest.detail}</p> : null}
      {i.secretLabel ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (secret) update.mutate({ id: i.integrationId, secret, expectedVersion: i.version }); }}>
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs">{i.hasSecret ? 'Rotate' : 'Set'} {i.secretLabel.toLowerCase()}
            {i.kind === 'github_app' ? <textarea rows={2} value={secret} onChange={(e) => setSecret(e.target.value)} className="font-mono text-xs" autoComplete="off" /> : <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" />}
          </label>
          <button className="btn-secondary" disabled={!secret || update.isPending}>Save secret</button>
        </form>
      ) : null}
      <MutationStatus error={toggle.error ?? test.error ?? del.error ?? update.error} pending={toggle.isPending || del.isPending || update.isPending} />
    </article>
  );
}

function CreateIntegration() {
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
    <Section id="h-newint" title="Register an integration">
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="Register integration">
        <label className="flex flex-col gap-1">Kind
          <select value={kind} onChange={(e) => { const k = e.target.value as IntegrationKindOption; setKind(k); setConfig(JSON.stringify(INTEGRATION_INFO[k].configTemplate, null, 2)); }}>
            {INTEGRATION_KINDS.map((k) => <option key={k} value={k}>{INTEGRATION_INFO[k].category}: {INTEGRATION_INFO[k].label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Name <input name="name" required maxLength={120} placeholder={`${info.label} (production)`} /></label>
        <label className="flex flex-col gap-1 sm:col-span-2">Configuration (JSON, no secrets)
          <textarea rows={6} value={config} onChange={(e) => setConfig(e.target.value)} spellCheck={false} className="font-mono text-xs" />
        </label>
        {info.secretLabel ? (
          <label className="flex flex-col gap-1 sm:col-span-2">{info.secretLabel} (write-only, encrypted at rest)
            {kind === 'github_app' ? <textarea name="secret" rows={3} className="font-mono text-xs" autoComplete="off" /> : <input name="secret" type="password" autoComplete="new-password" />}
          </label>
        ) : <p className="muted text-sm sm:col-span-2">This kind uses the credentials of its linked integration.</p>}
        {err ? <p role="alert" className="text-sm text-red-700 sm:col-span-2 dark:text-red-300">{err}</p> : null}
        <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={create.isPending}>Register (disabled)</button><MutationStatus error={create.error} pending={create.isPending} success={create.data ? `Registered ${create.data.name} — test and enable it below` : null} /></div>
      </form>
    </Section>
  );
}
