'use client';
/** Loop C candidate actions (approve / reject, adopt, roll back the target). The AI service re-checks every invariant. */
import { useRouter } from 'next/navigation';
import { useState } from 'react';

type Msg = { ok: boolean; text: string } | null;

export function LoopCActions({ candidateId, target, approve, adopt, rollback }: { candidateId: string; target: string; approve: boolean; adopt: boolean; rollback: boolean }) {
  const router = useRouter();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  async function send(body: Record<string, unknown>, ok: string, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true); setMsg(null);
    try {
      const res = await fetch('/api/learning/loop-c', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => ({}))) as { error?: unknown };
      setMsg(res.ok ? { ok: true, text: ok } : { ok: false, text: typeof json.error === 'string' ? json.error : `HTTP ${res.status}` });
      if (res.ok) router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally { setBusy(false); }
  }
  if (!approve && !adopt && !rollback) return null;
  return (
    <div className="flex flex-wrap items-end gap-2">
      {approve ? <>
        <label className="flex flex-col gap-1 text-xs">Note <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} className="w-48" /></label>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => send({ op: 'approve', candidateId, approved: true, note }, 'Approved')}>Approve</button>
        <button type="button" className="btn-secondary" disabled={busy || note.trim().length < 3} title="A reason (3+ characters) is required to reject"
          onClick={() => send({ op: 'approve', candidateId, approved: false, note }, 'Rejected')}>Reject</button>
      </> : null}
      {adopt ? <button type="button" className="btn" disabled={busy} onClick={() => send({ op: 'adopt', candidateId }, 'Adopted', `Adopt ${candidateId} as the new active version of ${target}?`)}>Adopt</button> : null}
      {rollback ? <button type="button" className="btn-secondary" disabled={busy} onClick={() => send({ op: 'rollback', target }, 'Rolled back', `Roll ${target} back one version?`)}>Roll back target</button> : null}
      {msg ? <p aria-live="polite" role={msg.ok ? undefined : 'alert'} className={`text-xs ${msg.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{msg.text}</p> : null}
    </div>
  );
}
