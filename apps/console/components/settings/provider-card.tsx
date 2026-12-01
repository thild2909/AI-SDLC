'use client';
/**
 * One AI provider: status from the platform registry + a write-only credential form.
 *  - "Test key" checks a typed key once via /api/settings/test-provider (works without the storage backend).
 *  - "Save" / "Remove" / "Test saved credential" call contextModels.providers.* — enabled when the platform has them.
 * The typed key lives only in this component's state and is cleared after a save.
 */
import { CheckCircle2, CircleDashed, ExternalLink, Eye, EyeOff, KeyRound, Loader2, PlugZap, Trash2, XCircle } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Badge, Time } from '@/components/ui';
import { checkApiBase, maskKey, type ProviderSecret, type ProviderSpec, type ProviderView } from '@/lib/settings-providers';
import { callProcedure } from '@/lib/settings-trpc';

interface TestOutcome { ok: boolean; detail: string; latencyMs: number | null; masked?: string | undefined }

export function ProviderCard({ spec, view, backend, canEdit }: { spec: ProviderSpec; view: ProviderView | null; backend: boolean; canEdit: boolean }) {
  const router = useRouter();
  const [apiBase, setApiBase] = useState(view?.apiBase ?? '');
  const [region, setRegion] = useState(view?.region ?? '');
  const [enabled, setEnabled] = useState(view?.enabled ?? true);
  const [key, setKey] = useState('');
  const [awsId, setAwsId] = useState('');
  const [awsSecret, setAwsSecret] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState<null | 'test' | 'save' | 'clear' | 'stest'>(null);
  const [outcome, setOutcome] = useState<TestOutcome | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'bad' | 'warn'; text: string } | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const providerId = view?.providerId ?? spec.kind;
  const baseCheck = spec.kind === 'bedrock' ? { ok: true as const } : checkApiBase(spec.kind, apiBase);
  const hasTyped = spec.secret === 'none' || (spec.secret === 'aws' ? !!(awsId && awsSecret) : key.trim().length > 0);
  const configured = !!view?.hasCredential || (spec.secret === 'none' && !!view);

  async function testTyped() {
    setBusy('test'); setOutcome(null); setMessage(null);
    try {
      const res = await fetch('/api/settings/test-provider', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: spec.kind, apiKey: key, ...(apiBase ? { apiBase } : {}) }) });
      const j = await res.json().catch(() => ({})) as { ok?: boolean; detail?: string; latencyMs?: number; error?: string };
      setOutcome(res.ok ? { ok: !!j.ok, detail: j.detail ?? '', latencyMs: j.latencyMs ?? null, masked: key ? maskKey(key.trim()) : undefined } : { ok: false, detail: j.error ?? `HTTP ${res.status}`, latencyMs: null });
    } catch { setOutcome({ ok: false, detail: 'request failed', latencyMs: null }); } finally { setBusy(null); }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!backend) return;
    const secret: ProviderSecret | undefined = spec.secret === 'aws' ? { accessKeyId: awsId.trim(), secretAccessKey: awsSecret.trim() } : spec.secret === 'apiKey' ? key.trim() : undefined;
    setBusy('save'); setMessage(null);
    const r = await callProcedure<ProviderView>('contextModels.providers.setCredential', {
      providerId, kind: spec.kind, enabled, ...(apiBase ? { apiBase } : {}), ...(region ? { region } : {}), ...(secret !== undefined ? { secret } : {}),
    }, 'mutation');
    setBusy(null);
    if (!r.ok) { setMessage({ tone: 'bad', text: r.unavailable ? 'The platform does not offer credential storage yet.' : `${r.code}: ${r.message}` }); return; }
    setKey(''); setAwsId(''); setAwsSecret(''); setReveal(false);
    setMessage(r.data?.pendingApproval ? { tone: 'warn', text: `Saved for approval: an approver must accept it in the Inbox (${r.data.pendingApproval.inboxItemId}).` } : { tone: 'ok', text: 'Credential saved. The key is stored encrypted and can no longer be viewed.' });
    router.refresh();
  }

  async function clear() {
    if (!backend) return;
    if (!confirmClear) { setConfirmClear(true); return; } // two-step inline confirmation (no blocking dialog)
    setConfirmClear(false);
    setBusy('clear'); setMessage(null);
    const r = await callProcedure<ProviderView>('contextModels.providers.clearCredential', { providerId }, 'mutation');
    setBusy(null);
    if (!r.ok) { setMessage({ tone: 'bad', text: `${r.code}: ${r.message}` }); return; }
    setMessage(r.data?.pendingApproval ? { tone: 'warn', text: 'Removal waits for an approval in the Inbox.' } : { tone: 'ok', text: 'Credential removed.' });
    router.refresh();
  }

  async function testSaved() {
    setBusy('stest'); setMessage(null);
    // The platform answers with the updated ProviderView (result in `lastTest`).
    const r = await callProcedure<ProviderView>('contextModels.providers.test', { providerId }, 'mutation');
    setBusy(null);
    if (!r.ok) { setMessage({ tone: 'bad', text: `${r.code}: ${r.message}` }); return; }
    const t = r.data?.lastTest;
    setOutcome(t ? { ok: t.ok, detail: t.detail ?? (t.ok ? 'Credential works.' : 'Test failed.'), latencyMs: t.latencyMs ?? null } : { ok: false, detail: 'No test result returned.', latencyMs: null });
    router.refresh();
  }

  const status = view?.pendingApproval ? { v: 'awaiting_approval', l: 'Awaiting approval' }
    : configured ? (view?.enabled ? { v: 'active', l: 'Configured' } : { v: 'paused', l: 'Configured · disabled' })
      : { v: 'missing', l: backend ? 'Not configured' : 'Not configured (storage pending)' };

  return (
    <article className="panel flex flex-col p-5" aria-labelledby={`p-${spec.kind}`}>
      <header className="mb-3 flex flex-wrap items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-zinc-900 text-sm font-bold text-white dark:bg-white dark:text-zinc-900" aria-hidden>{spec.label.slice(0, 2)}</span>
        <div className="min-w-0 flex-1">
          <h2 id={`p-${spec.kind}`} className="flex flex-wrap items-center gap-2">{spec.label} <span className="muted text-xs font-normal">{spec.vendor}</span></h2>
          <p className="muted text-xs">{spec.models}</p>
        </div>
        <Badge value={status.v} label={status.l} />
      </header>

      {view ? (
        <dl className="mb-3 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-xs">
          <dt className="muted">Provider id</dt><dd className="mono">{view.providerId}</dd>
          {view.credentialUpdatedAt ? <><dt className="muted">Key updated</dt><dd><Time iso={view.credentialUpdatedAt} /></dd></> : null}
          {view.lastTest ? <><dt className="muted">Last test</dt><dd className={view.lastTest.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}>{view.lastTest.ok ? 'passed' : 'failed'}{view.lastTest.latencyMs != null ? ` · ${view.lastTest.latencyMs} ms` : ''}{view.lastTest.detail ? ` · ${view.lastTest.detail}` : ''}</dd></> : null}
        </dl>
      ) : null}

      <form onSubmit={save} className="mt-auto space-y-3" aria-label={`${spec.label} credential`}>
        {spec.kind !== 'bedrock' ? (
          <label className="flex flex-col gap-1 text-xs">API base URL{spec.baseRequired ? ' (required)' : ''}
            <input value={apiBase} onChange={(e) => setApiBase(e.target.value)} placeholder={spec.defaultBase ?? 'https://<resource>.openai.azure.com'} disabled={!canEdit} className="font-mono text-xs" aria-invalid={!baseCheck.ok && !!apiBase} />
            {!baseCheck.ok && (apiBase || spec.baseRequired) ? <span className="text-red-700 dark:text-red-300">{baseCheck.error}</span> : null}
          </label>
        ) : null}
        {spec.regionRequired ? (
          <label className="flex flex-col gap-1 text-xs">AWS region (required)<input value={region} onChange={(e) => setRegion(e.target.value)} placeholder="us-east-1" disabled={!canEdit} className="font-mono text-xs" /></label>
        ) : null}

        {spec.secret === 'apiKey' ? (
          <label className="flex flex-col gap-1 text-xs">
            <span className="flex items-center gap-1"><KeyRound className="size-3.5" aria-hidden />API key {configured ? <span className="muted">(leave empty to keep the saved key)</span> : null}</span>
            <span className="flex gap-1">
              <input type={reveal ? 'text' : 'password'} value={key} onChange={(e) => setKey(e.target.value)} placeholder={configured ? '•••••••• saved' : spec.keyHint} autoComplete="off" spellCheck={false} disabled={!canEdit} className="flex-1 font-mono text-xs" />
              <button type="button" className="btn-ghost" onClick={() => setReveal((v) => !v)} disabled={!key} aria-label={reveal ? 'Hide key' : 'Show key'}>{reveal ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}</button>
            </span>
          </label>
        ) : spec.secret === 'aws' ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs">Access key id<input value={awsId} onChange={(e) => setAwsId(e.target.value)} placeholder={configured ? '•••• saved' : spec.keyHint} autoComplete="off" disabled={!canEdit} className="font-mono text-xs" /></label>
            <label className="flex flex-col gap-1 text-xs">Secret access key<input type="password" value={awsSecret} onChange={(e) => setAwsSecret(e.target.value)} autoComplete="off" disabled={!canEdit} className="font-mono text-xs" /></label>
          </div>
        ) : <p className="muted text-xs">No API key: the console server and model gateway must be able to reach this endpoint.</p>}

        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={!canEdit} /> Enabled for routing</label>

        {canEdit ? (
          <div className="flex flex-wrap items-center gap-2">
            {spec.test !== 'none' ? (
              <button type="button" className="btn-secondary" onClick={() => void testTyped()} disabled={!!busy || !baseCheck.ok || (spec.secret === 'apiKey' && !key.trim())} title={spec.secret === 'apiKey' && !key.trim() ? 'Type a key to test it' : 'One read-only call; the key is not stored'}>
                {busy === 'test' ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <PlugZap className="size-3.5" aria-hidden />}Test key
              </button>
            ) : null}
            <button className="btn" disabled={!backend || !!busy || !baseCheck.ok || (!configured && !hasTyped) || (spec.regionRequired && !region.trim())} title={backend ? undefined : 'Credential storage is being added to the platform (Context & Models)'}>
              {busy === 'save' ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Save
            </button>
            {configured ? (
              <>
                <button type="button" className="btn-secondary" onClick={() => void testSaved()} disabled={!backend || !!busy}>{busy === 'stest' ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Test saved</button>
                <button type="button" className={confirmClear ? 'btn-danger' : 'btn-ghost text-red-700 dark:text-red-300'} onClick={() => void clear()} onBlur={() => setConfirmClear(false)} disabled={!backend || !!busy}
                  title={confirmClear ? 'Agents using this provider fail over or stop until a new key is saved' : undefined}>
                  {busy === 'clear' ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}{confirmClear ? 'Confirm remove' : 'Remove'}
                </button>
              </>
            ) : null}
            <a href={spec.docs} target="_blank" rel="noopener noreferrer" className="ml-auto inline-flex items-center gap-1 text-xs">Docs<ExternalLink className="size-3" aria-hidden /></a>
          </div>
        ) : <p className="muted text-xs">Only administrators can change provider credentials.</p>}

        <div aria-live="polite" className="space-y-1 text-xs">
          {outcome ? (
            <p className={`flex items-start gap-1.5 ${outcome.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>
              {outcome.ok ? <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden /> : <XCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />}
              <span>{outcome.masked ? <span className="mono">{outcome.masked}: </span> : null}{outcome.detail}{outcome.latencyMs ? ` (${outcome.latencyMs} ms)` : ''}</span>
            </p>
          ) : null}
          {message ? <p className={message.tone === 'ok' ? 'text-emerald-700 dark:text-emerald-300' : message.tone === 'warn' ? 'text-amber-700 dark:text-amber-300' : 'text-red-700 dark:text-red-300'}>{message.text}</p> : null}
          {!backend && canEdit ? <p className="muted flex items-center gap-1"><CircleDashed className="size-3" aria-hidden />Saving keys turns on automatically when the platform's credential store is deployed.</p> : null}
        </div>
      </form>
    </article>
  );
}
