'use client';
/** The signed-in user's own assistant notes (personal memory): view and delete. */
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { MemoryNote } from '@/lib/assistant-memory';

export function PersonalMemory({ initial, enabled }: { initial: MemoryNote[]; enabled: boolean }) {
  const [notes, setNotes] = useState(initial);
  const [err, setErr] = useState<string | null>(null);
  async function del(id: string) {
    setErr(null);
    const res = await fetch(`/api/assistant/memory?id=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
    const j = (await res?.json().catch(() => null)) as { notes?: MemoryNote[]; error?: string } | null;
    if (res?.ok && j?.notes) setNotes(j.notes); else setErr(j?.error ?? 'Could not delete the note.');
  }
  return (
    <section aria-labelledby="h-personal-memory">
      <div className="flex items-end justify-between gap-2">
        <div>
          <h2 id="h-personal-memory">Your memory <span className="muted text-sm font-normal tabular-nums">{notes.length}</span></h2>
          <p className="muted text-xs">Notes the assistant keeps about you across conversations (only you see them). {enabled ? 'Ask it to remember or forget something in the Workspace, or delete notes here.' : 'Personal memory is turned off by an administrator: these notes are not used.'}</p>
        </div>
        {notes.length ? <button type="button" className="btn-ghost shrink-0 text-xs text-red-700 dark:text-red-300" onClick={() => void del('all')}>Forget everything</button> : null}
      </div>
      {notes.length === 0 ? <p className="muted mt-3 rounded-xl border border-line px-4 py-6 text-center text-sm dark:border-line-dark">Nothing remembered yet.</p> : (
        <ul className="mt-3 divide-y divide-line rounded-xl border border-line text-sm dark:divide-line-dark dark:border-line-dark">{notes.map((n) => (
          <li key={n.id} className="flex items-start justify-between gap-3 px-4 py-2.5">
            <span className="min-w-0">{n.text}<span className="muted block text-[11px]">{n.createdAt.slice(0, 16).replace('T', ' ')}Z</span></span>
            <button type="button" className="btn-ghost px-1" aria-label={`Forget: ${n.text}`} onClick={() => void del(n.id)}><Trash2 className="size-3.5" aria-hidden /></button>
          </li>
        ))}</ul>
      )}
      {err ? <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{err}</p> : null}
    </section>
  );
}
