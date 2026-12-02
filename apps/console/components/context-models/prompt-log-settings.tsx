'use client';
/** Opt-in switch of the model gateway prompt/completion log (admin). */
import { useRouter } from 'next/navigation';
import { useState } from 'react';

export interface PromptLogSettingsInput { enabled: boolean; sampleRate: number; maxChars: number; retentionDays: number }

export function PromptLogSettingsForm({ initial }: { initial: PromptLogSettingsInput }) {
  const router = useRouter();
  const [s, setS] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function save(next: PromptLogSettingsInput) {
    if (next.enabled && !initial.enabled && !window.confirm('Store redacted prompts and completions of this tenant\'s model calls for the retention period?')) return;
    setBusy(true); setMsg(null);
    try {
      const res = await fetch('/api/prompt-logs/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(next) });
      const json = (await res.json().catch(() => ({}))) as { error?: unknown };
      setMsg(res.ok ? { ok: true, text: 'Saved' } : { ok: false, text: typeof json.error === 'string' ? json.error : `HTTP ${res.status}` });
      if (res.ok) router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally { setBusy(false); }
  }
  return (
    <form className="flex flex-wrap items-end gap-3" aria-label="Prompt log settings" onSubmit={(e) => { e.preventDefault(); void save(s); }}>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} />Log prompts and completions</label>
      <label className="flex flex-col gap-1 text-xs">Sample rate (0–1) <input type="number" step="0.05" min={0} max={1} value={s.sampleRate} onChange={(e) => setS({ ...s, sampleRate: Number(e.target.value) })} className="w-24" /></label>
      <label className="flex flex-col gap-1 text-xs">Max characters <input type="number" min={256} max={1000000} value={s.maxChars} onChange={(e) => setS({ ...s, maxChars: Number(e.target.value) })} className="w-28" /></label>
      <label className="flex flex-col gap-1 text-xs">Retention (days) <input type="number" min={1} max={365} value={s.retentionDays} onChange={(e) => setS({ ...s, retentionDays: Number(e.target.value) })} className="w-24" /></label>
      <button className="btn-secondary" disabled={busy}>Save</button>
      {msg ? <p aria-live="polite" role={msg.ok ? undefined : 'alert'} className={`text-xs ${msg.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{msg.text}</p> : null}
    </form>
  );
}
