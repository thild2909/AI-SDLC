'use client';
import { Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ASSISTANT_PROVIDER_SPECS, ASSISTANT_PROVIDERS, EFFORTS, effortFor, type AssistantProvider, type AssistantSettings, type StoredSettings } from '@/lib/settings-assistant';

const EFFORT_HINT: Record<(typeof EFFORTS)[number], string> = {
  low: 'Fast and cheap. Fine for status questions',
  medium: 'Default. Good for most requests',
  high: 'More thorough reasoning and tool use',
  xhigh: 'Deep reasoning for complex multi-step work',
  max: 'Highest quality, highest cost and latency',
};

/** `keys`: which provider credentials are present on the console server (booleans only; values never leave the server). */
export function AssistantSettingsForm({ initial, canEdit, keys }: { initial: StoredSettings; canEdit: boolean; keys: Record<AssistantProvider, { ok: boolean; source: string }> }) {
  const router = useRouter();
  const [s, setS] = useState<AssistantSettings>(initial.assistant);
  const [version, setVersion] = useState(initial.version);
  const [custom, setCustom] = useState(!ASSISTANT_PROVIDER_SPECS[initial.assistant.provider].models.some((m) => m.id === initial.assistant.model));
  const [test, setTest] = useState<{ busy: boolean; ok?: boolean; text?: string }>({ busy: false });
  const spec = ASSISTANT_PROVIDER_SPECS[s.provider];
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<AssistantSettings>(initial.assistant);
  const set = <K extends keyof AssistantSettings>(k: K, v: AssistantSettings[K]) => setS((cur) => ({ ...cur, [k]: v }));
  const dirty = JSON.stringify(s) !== JSON.stringify(saved);
  const pickProvider = (p: AssistantProvider) => {
    if (p === s.provider) return;
    const ps = ASSISTANT_PROVIDER_SPECS[p];
    setCustom(false);
    setS((cur) => ({ ...cur, provider: p, model: ps.defaultModel, effort: effortFor(p, cur.effort), refusalFallback: ps.refusalFallback ? cur.refusalFallback : false }));
    setTest({ busy: false });
  };

  async function runTest() {
    setTest({ busy: true });
    const res = await fetch('/api/settings/assistant/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) }).catch(() => null);
    const j = (await res?.json().catch(() => ({}))) as { ok?: boolean; detail?: string; latencyMs?: number; error?: string; issues?: { path: string; message: string }[] } | undefined;
    if (!res || !j) { setTest({ busy: false, ok: false, text: 'Could not reach the console server.' }); return; }
    if (!res.ok) { setTest({ busy: false, ok: false, text: j.issues?.length ? j.issues.map((i) => `${i.path}: ${i.message}`).join('; ') : j.error ?? `HTTP ${res.status}` }); return; }
    setTest({ busy: false, ok: !!j.ok, text: `${j.detail ?? ''}${j.latencyMs ? ` (${j.latencyMs} ms)` : ''}` });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const res = await fetch('/api/settings/assistant', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assistant: s, expectedVersion: version }) });
    const j = await res.json().catch(() => ({})) as Partial<StoredSettings> & { error?: string; issues?: { path: string; message: string }[] };
    setBusy(false);
    if (res.ok && j.version !== undefined) { setVersion(j.version); setSaved(s); setMsg({ ok: true, text: `Saved (version ${j.version}). Applies to the next Workspace message.` }); router.refresh(); return; }
    setMsg({ ok: false, text: res.status === 409 ? `${j.error}. Reload the page to see the latest settings.` : j.issues?.length ? j.issues.map((i) => `${i.path}: ${i.message}`).join('; ') : j.error ?? `HTTP ${res.status}` });
  }

  return (
    <form onSubmit={submit} className="panel max-w-3xl space-y-6 p-5" aria-label="Workspace assistant settings">
      <fieldset className="space-y-2" disabled={!canEdit}>
        <legend className="mb-1 font-semibold">Provider</legend>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Provider">
          {ASSISTANT_PROVIDERS.map((p) => (
            <label key={p} className={`cursor-pointer rounded-full border px-3.5 py-1.5 text-sm ${s.provider === p ? 'border-transparent bg-hover font-medium dark:bg-hover-dark' : 'border-line dark:border-line-dark'}`}>
              <input type="radio" name="provider" value={p} checked={s.provider === p} onChange={() => pickProvider(p)} className="sr-only" />{ASSISTANT_PROVIDER_SPECS[p].label}
            </label>
          ))}
        </div>
        <p className="muted text-xs">
          Both run on the same Claude Agent SDK harness{s.provider === 'deepseek' ? <> through DeepSeek&apos;s <a href={spec.docs} target="_blank" rel="noreferrer" className="underline">Anthropic-compatible API</a> (<code className="mono">{spec.defaultBase}</code>)</> : null}.
          {' '}Key: {keys[s.provider].ok ? <span className="text-emerald-700 dark:text-emerald-300">{keys[s.provider].source}</span> : <span className="text-red-700 dark:text-red-300">{keys[s.provider].source}. The Workspace chat will report &quot;not configured&quot;</span>}.
        </p>
      </fieldset>

      <fieldset className="space-y-2" disabled={!canEdit}>
        <legend className="mb-1 font-semibold">Model</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {spec.models.map((m) => (
            <label key={m.id} className={`flex cursor-pointer gap-2 rounded-xl border p-3 text-sm ${!custom && s.model === m.id ? 'border-ink ring-1 ring-ink dark:border-white dark:ring-white' : 'border-line dark:border-line-dark'}`}>
              <input type="radio" name="model" checked={!custom && s.model === m.id} onChange={() => { setCustom(false); set('model', m.id); }} className="mt-1" />
              <span><span className="font-medium">{m.label}</span><span className="mono muted block">{m.id}</span><span className="muted block text-xs">{m.note}</span></span>
            </label>
          ))}
          <label className={`flex cursor-pointer gap-2 rounded-xl border p-3 text-sm sm:col-span-2 ${custom ? 'border-ink ring-1 ring-ink dark:border-white dark:ring-white' : 'border-line dark:border-line-dark'}`}>
            <input type="radio" name="model" checked={custom} onChange={() => setCustom(true)} className="mt-1" />
            <span className="flex flex-1 flex-col gap-1">Other {spec.label} model id
              <input value={custom ? s.model : ''} onChange={(e) => { setCustom(true); set('model', e.target.value.trim()); }} placeholder={s.provider === 'anthropic' ? 'claude-…' : 'deepseek-…'} className="font-mono text-xs" />
            </span>
          </label>
        </div>
      </fieldset>

      <fieldset className="space-y-2" disabled={!canEdit}>
        <legend className="mb-1 font-semibold">Reasoning effort</legend>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Effort">
          {EFFORTS.filter((e) => spec.efforts.includes(e)).map((e) => (
            <label key={e} className={`cursor-pointer rounded-full border px-3.5 py-1.5 text-sm ${s.effort === e ? 'border-transparent bg-hover font-medium dark:bg-hover-dark' : 'border-line dark:border-line-dark'}`}>
              <input type="radio" name="effort" value={e} checked={s.effort === e} onChange={() => set('effort', e)} className="sr-only" />{e}
            </label>
          ))}
        </div>
        <p className="muted text-xs">{EFFORT_HINT[s.effort]}</p>
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2" disabled={!canEdit}>
        <legend className="mb-1 font-semibold sm:col-span-2">Agent behaviour</legend>
        <label className="flex flex-col gap-1 text-sm">Max tool-call rounds per message
          <input type="number" min={1} max={30} value={s.maxIterations} onChange={(e) => set('maxIterations', Math.max(1, Math.min(30, Number(e.target.value) || 1)))} />
          <span className="muted text-xs">Caps how many platform lookups/actions one message may trigger.</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">Default workspace mode
          <select value={s.defaultMode} onChange={(e) => set('defaultMode', e.target.value as AssistantSettings['defaultMode'])}>
            <option value="supervised">Supervised: AI proposes, a person confirms</option>
            <option value="autonomous" disabled={!s.allowAutonomous}>Autonomous: AI acts within policy</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Cost limit per message (USD)
          <input type="number" min={0} max={50} step={0.1} value={s.maxCostUsd} onChange={(e) => set('maxCostUsd', Math.max(0, Math.min(50, Number(e.target.value) || 0)))} />
          <span className="muted text-xs">The agent loop stops when one message reaches this estimated cost. 0 = no limit.{s.provider !== 'anthropic' ? ' Estimates may be missing for non-Claude models; the step limit still applies.' : ''}</span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={s.personalMemory} onChange={(e) => set('personalMemory', e.target.checked)} className="mt-1" />
          <span>Personal memory<span className="muted block text-xs">The assistant may keep short notes per user (preferences, usual project) across conversations. Secrets are refused.</span></span>
        </label>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={s.allowAutonomous} onChange={(e) => { set('allowAutonomous', e.target.checked); if (!e.target.checked) set('defaultMode', 'supervised'); }} className="mt-1" />
          <span>Allow Autonomous mode<span className="muted block text-xs">When off, a person must confirm every change the assistant proposes. Enforced on the server.</span></span>
        </label>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={s.refusalFallback} disabled={!spec.refusalFallback} onChange={(e) => set('refusalFallback', e.target.checked)} className="mt-1" />
          <span>Refusal fallback<span className="muted block text-xs">{spec.refusalFallback ? 'If the model declines a request for safety reasons, it is retried on a fallback model. Not for Haiku.' : `Not available for ${spec.label}.`}</span></span>
        </label>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3 border-t border-zinc-100 pt-4 dark:border-line-dark">
        {canEdit ? <button className="btn" disabled={busy || !dirty || !s.model}>{busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Save settings</button> : <p className="muted text-sm">Only administrators can change these settings.</p>}
        {canEdit ? <button type="button" className="btn-secondary" disabled={test.busy || !s.model} onClick={() => void runTest()}>{test.busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Test connection</button> : null}
        <span className="muted text-xs">Version {version}{initial.updatedAt ? ` · last changed ${initial.updatedAt.slice(0, 19).replace('T', ' ')}Z by ${initial.updatedBy}` : ' · defaults'}</span>
        {test.text ? <span role="status" className={`w-full text-sm ${test.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{test.ok ? 'Connection OK: ' : 'Test failed: '}{test.text}</span> : null}
        <span aria-live="polite" className={`text-sm ${msg?.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{msg?.text}</span>
      </div>
    </form>
  );
}
