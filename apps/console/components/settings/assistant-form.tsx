'use client';
import { Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ASSISTANT_MODELS, EFFORTS, type AssistantSettings, type StoredSettings } from '@/lib/settings-assistant';

const EFFORT_HINT: Record<(typeof EFFORTS)[number], string> = {
  low: 'Fast and cheap — fine for status questions',
  medium: 'Default — good for most workspace requests',
  high: 'More thorough reasoning and tool use',
  xhigh: 'Deep reasoning for complex multi-step work',
  max: 'Highest quality, highest cost and latency',
};

export function AssistantSettingsForm({ initial, canEdit }: { initial: StoredSettings; canEdit: boolean }) {
  const router = useRouter();
  const [s, setS] = useState<AssistantSettings>(initial.assistant);
  const [version, setVersion] = useState(initial.version);
  const [custom, setCustom] = useState(!ASSISTANT_MODELS.some((m) => m.id === initial.assistant.model));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<AssistantSettings>(initial.assistant);
  const set = <K extends keyof AssistantSettings>(k: K, v: AssistantSettings[K]) => setS((cur) => ({ ...cur, [k]: v }));
  const dirty = JSON.stringify(s) !== JSON.stringify(saved);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const res = await fetch('/api/settings/assistant', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assistant: s, expectedVersion: version }) });
    const j = await res.json().catch(() => ({})) as Partial<StoredSettings> & { error?: string; issues?: { path: string; message: string }[] };
    setBusy(false);
    if (res.ok && j.version !== undefined) { setVersion(j.version); setSaved(s); setMsg({ ok: true, text: `Saved (version ${j.version}). Applies to the next Workspace message.` }); router.refresh(); return; }
    setMsg({ ok: false, text: res.status === 409 ? `${j.error} — reload the page to see the latest settings.` : j.issues?.length ? j.issues.map((i) => `${i.path}: ${i.message}`).join('; ') : j.error ?? `HTTP ${res.status}` });
  }

  return (
    <form onSubmit={submit} className="panel max-w-3xl space-y-6 p-5" aria-label="Workspace assistant settings">
      <fieldset className="space-y-2" disabled={!canEdit}>
        <legend className="mb-1 font-semibold">Model</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {ASSISTANT_MODELS.map((m) => (
            <label key={m.id} className={`flex cursor-pointer gap-2 rounded-xl border p-3 text-sm ${!custom && s.model === m.id ? 'border-brand-500 bg-brand-50/60 dark:bg-brand-950/40' : 'border-zinc-200 dark:border-zinc-800'}`}>
              <input type="radio" name="model" checked={!custom && s.model === m.id} onChange={() => { setCustom(false); set('model', m.id); }} className="mt-1" />
              <span><span className="font-medium">{m.label}</span><span className="mono muted block">{m.id}</span><span className="muted block text-xs">{m.note}</span></span>
            </label>
          ))}
          <label className={`flex cursor-pointer gap-2 rounded-xl border p-3 text-sm sm:col-span-2 ${custom ? 'border-brand-500' : 'border-zinc-200 dark:border-zinc-800'}`}>
            <input type="radio" name="model" checked={custom} onChange={() => setCustom(true)} className="mt-1" />
            <span className="flex flex-1 flex-col gap-1">Other Claude model id
              <input value={custom ? s.model : ''} onChange={(e) => { setCustom(true); set('model', e.target.value.trim()); }} placeholder="claude-…" className="font-mono text-xs" />
            </span>
          </label>
        </div>
      </fieldset>

      <fieldset className="space-y-2" disabled={!canEdit}>
        <legend className="mb-1 font-semibold">Reasoning effort</legend>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Effort">
          {EFFORTS.map((e) => (
            <label key={e} className={`cursor-pointer rounded-lg border px-3 py-1.5 text-sm ${s.effort === e ? 'border-brand-500 bg-brand-50/60 font-medium dark:bg-brand-950/40' : 'border-zinc-200 dark:border-zinc-800'}`}>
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
            <option value="supervised">Supervised — AI proposes, a human confirms</option>
            <option value="autonomous" disabled={!s.allowAutonomous}>Autonomous — AI acts within policy</option>
          </select>
        </label>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={s.allowAutonomous} onChange={(e) => { set('allowAutonomous', e.target.checked); if (!e.target.checked) set('defaultMode', 'supervised'); }} className="mt-1" />
          <span>Allow Autonomous mode<span className="muted block text-xs">When off, every write the assistant wants to make is a proposal a human must confirm — enforced on the server, whatever the browser sends.</span></span>
        </label>
        <label className="flex items-start gap-2 text-sm sm:col-span-2">
          <input type="checkbox" checked={s.refusalFallback} onChange={(e) => set('refusalFallback', e.target.checked)} className="mt-1" />
          <span>Server-side refusal fallback<span className="muted block text-xs">If the model declines a request on safety grounds, the API retries it on a fallback model. Not available for Haiku models (ignored there).</span></span>
        </label>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3 border-t border-zinc-100 pt-4 dark:border-zinc-800">
        {canEdit ? <button className="btn" disabled={busy || !dirty || !s.model}>{busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Save settings</button> : <p className="muted text-sm">Only administrators can change these settings.</p>}
        <span className="muted text-xs">Version {version}{initial.updatedAt ? ` · last changed ${initial.updatedAt.slice(0, 19).replace('T', ' ')}Z by ${initial.updatedBy}` : ' · defaults'}</span>
        <span aria-live="polite" className={`text-sm ${msg?.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{msg?.text}</span>
      </div>
    </form>
  );
}
