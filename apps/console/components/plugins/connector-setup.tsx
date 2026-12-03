'use client';
/**
 * Connector administration inside Plugins (formerly Administration → Integrations): set up a built-in connector type
 * (Jira, GitHub, …) and edit a connector's configuration / write-only secret. Admin only; the platform enforces it.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { DataBlock } from '@/components/ui';
import { INTEGRATION_INFO, INTEGRATION_KINDS, parseJsonObject, type IntegrationKindOption } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import { useRefreshPlugins } from './use-plugins';

function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (!d) return; if (open && !d.open) d.showModal(); if (!open && d.open) d.close(); }, [open]);
  return (
    <dialog ref={ref} aria-label={title} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }} className="modal modal-lg">
      {open ? <><div className="modal-header"><h2 className="text-title-sm font-semibold">{title}</h2></div><div className="modal-body">{children}</div></> : null}
    </dialog>
  );
}

export const isIntegrationKind = (k: string): k is IntegrationKindOption => (INTEGRATION_KINDS as readonly string[]).includes(k);

/** Set up a connector of a platform-supported type. Starts disabled: test it, then enable it from its detail panel. */
export function SetupConnectorDialog({ kind: initial, onClose, onCreated }: { kind: IntegrationKindOption | null; onClose: () => void; onCreated: (integrationId: string) => void }) {
  const refresh = useRefreshPlugins();
  const utils = trpc.useUtils();
  const [kind, setKind] = useState<IntegrationKindOption>(initial ?? 'jira');
  const [config, setConfig] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const create = trpc.admin.integrations.create.useMutation({
    onSuccess: async (r) => { await Promise.all([refresh(), utils.admin.integrations.list.invalidate()]); onCreated(r.integrationId); },
  });
  useEffect(() => {
    if (!initial) return;
    setKind(initial); setConfig(JSON.stringify(INTEGRATION_INFO[initial].configTemplate, null, 2)); setErr(null); create.reset();
  }, [initial]); // eslint-disable-line react-hooks/exhaustive-deps
  const info = INTEGRATION_INFO[kind];
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const c = parseJsonObject(config);
    if (!c.ok) { setErr(`Configuration: ${c.error}`); return; }
    setErr(null);
    const secret = String(f.get('secret') ?? '');
    create.mutate({ kind, name: String(f.get('name') ?? '').trim(), config: c.value, ...(secret ? { secret } : {}) });
  }
  return (
    <Modal open={initial !== null} title={`Set up ${info.label}`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3 text-sm" aria-label="Set up connector">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">Type
            <select value={kind} onChange={(e) => { const k = e.target.value as IntegrationKindOption; setKind(k); setConfig(JSON.stringify(INTEGRATION_INFO[k].configTemplate, null, 2)); }}>
              {INTEGRATION_KINDS.map((k) => <option key={k} value={k}>{INTEGRATION_INFO[k].category}: {INTEGRATION_INFO[k].label}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">Name <input name="name" required maxLength={120} placeholder={`${info.label} (production)`} /></label>
        </div>
        <label className="flex flex-col gap-1">Configuration <span className="muted text-xs">JSON. Do not put secrets here.</span>
          <textarea rows={6} value={config} onChange={(e) => setConfig(e.target.value)} spellCheck={false} className="font-mono text-xs" />
        </label>
        {info.secretLabel ? (
          <label className="flex flex-col gap-1">{info.secretLabel} <span className="muted text-xs">Write-only, encrypted at rest.</span>
            {kind === 'github_app' ? <textarea name="secret" rows={3} className="font-mono text-xs" autoComplete="off" /> : <input name="secret" type="password" autoComplete="new-password" />}
          </label>
        ) : <p className="muted text-xs">This type uses the credentials of its linked connector.</p>}
        {err ? <p role="alert" className="text-red-700 dark:text-red-300">{err}</p> : null}
        <p className="muted text-xs">The connector starts <strong>disabled</strong>: test it, then enable it from its detail panel.</p>
        <div className="mt-1 flex items-center justify-end gap-2">
          <MutationStatus error={create.error} pending={create.isPending} />
          <button type="button" className="btn-secondary" onClick={onClose} disabled={create.isPending}>Cancel</button>
          <button className="btn" disabled={create.isPending}>Add connector</button>
        </div>
      </form>
    </Modal>
  );
}

/** Configuration, secret status and secret rotation of one connector (detail panel, admin). */
export function ConnectorSettings({ id }: { id: string }) {
  const refresh = useRefreshPlugins();
  const utils = trpc.useUtils();
  const q = trpc.admin.integrations.list.useQuery();
  const i = q.data?.items.find((x) => x.integrationId === id);
  const [secret, setSecret] = useState('');
  const update = trpc.admin.integrations.update.useMutation({
    onSuccess: async () => { setSecret(''); await Promise.all([refresh(), utils.admin.integrations.list.invalidate()]); },
  });
  if (q.isLoading) return <p className="muted text-xs">Loading settings…</p>;
  if (q.error) return <p className="text-xs text-red-700 dark:text-red-300">Settings unavailable: {q.error.message}</p>;
  if (!i) return null;
  return (
    <section className="space-y-2">
      <h3 className="font-medium">Settings</h3>
      <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1.5">
        <dt className="muted">Secret</dt>
        <dd>{i.secretLabel ? (i.hasSecret ? `${i.secretLabel}: stored` : <span className={i.secretRequired ? 'text-amber-700 dark:text-amber-300' : ''}>{i.secretLabel}: missing{i.secretRequired ? ', needed to enable' : ''}</span>) : 'Uses linked credentials'}</dd>
        {i.health.detail ? <><dt className="muted">Last check</dt><dd className="break-words">{i.health.detail}{i.health.latencyMs !== null ? ` · ${i.health.latencyMs} ms` : ''}</dd></> : null}
        <dt className="muted">ID</dt><dd className="mono truncate">{i.integrationId}</dd>
      </dl>
      <details><summary className="muted cursor-pointer select-none">Configuration</summary><div className="mt-2"><DataBlock value={i.config} /></div></details>
      {i.secretLabel ? (
        <details><summary className="muted cursor-pointer select-none">{i.hasSecret ? 'Rotate' : 'Set'} {i.secretLabel.toLowerCase()}</summary>
          <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (secret) update.mutate({ id: i.integrationId, secret, expectedVersion: i.version }); }}>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs"><span className="sr-only">{i.secretLabel}</span>
              {i.kind === 'github_app' ? <textarea rows={2} value={secret} onChange={(e) => setSecret(e.target.value)} className="font-mono text-xs" autoComplete="off" /> : <input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder="Write-only, encrypted" />}
            </label>
            <button className="btn-secondary" disabled={!secret || update.isPending}>Save</button>
          </form>
        </details>
      ) : null}
      <MutationStatus error={update.error} pending={update.isPending} success={update.isSuccess ? 'Secret saved.' : null} />
    </section>
  );
}
