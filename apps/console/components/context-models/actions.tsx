'use client';
/** Small mutation buttons for the Context & Models page (activate a template version, preview, routing changes). */
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmButton } from '@/components/admin/shared';
import { MutationStatus } from '@/components/mutation-status';
import { parseOverride } from '@/lib/context-models';
import { trpc } from '@/lib/trpc/react';

export function ActivateVersion({ templateId, version, label }: { templateId: string; version: number; label: string }) {
  const router = useRouter();
  const m = trpc.contextModels.templates.activate.useMutation({ onSuccess: () => router.refresh() });
  return <span className="inline-flex items-center gap-2"><ConfirmButton danger={false} label={label} confirmLabel={`Activate v${version} for all new agent runs`} disabled={m.isPending} onConfirm={() => m.mutate({ templateId, version })} /><MutationStatus error={m.error} pending={m.isPending} /></span>;
}

export function PreviewTask({ taskId, canPreview }: { taskId: string; canPreview: boolean }) {
  const router = useRouter();
  const m = trpc.contextModels.manifests.preview.useMutation({ onSuccess: () => router.refresh() });
  if (!canPreview) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <button type="button" className="btn" disabled={m.isPending} onClick={() => m.mutate({ taskId, persist: true })}>Build context now</button>
      <MutationStatus error={m.error} pending={m.isPending} success={m.data ? 'Recorded. See below.' : null} />
    </span>
  );
}

export function RoutingChangeForm({ initial }: { initial: string }) {
  const router = useRouter();
  const [text, setText] = useState(initial);
  const [env, setEnv] = useState<'production' | 'staging'>('production');
  const [summary, setSummary] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const validate = trpc.contextModels.models.validate.useMutation();
  const request = trpc.contextModels.models.requestChange.useMutation({ onSuccess: () => router.refresh() });
  const parsed = () => { const p = parseOverride(text); if (!p.ok) { setErr(p.error); return null; } setErr(null); return p.value; };
  const v = validate.data;
  return (
    <form className="space-y-2" aria-label="Request a routing change" onSubmit={(e) => { e.preventDefault(); const o = parsed(); if (o) request.mutate({ environment: env, override: o, summary }); }}>
      <label className="flex flex-col gap-1 text-sm">Override (JSON)
        <textarea rows={10} spellCheck={false} className="font-mono text-xs" value={text} onChange={(e) => setText(e.target.value)} aria-invalid={!!err} /></label>
      {err ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">{err}</p> : null}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">Environment
          <select value={env} onChange={(e) => setEnv(e.target.value as 'production' | 'staging')}><option value="production">Production (needs approval)</option><option value="staging">Staging (applies now)</option></select></label>
        <label className="flex flex-col gap-1 text-sm">Summary<input required minLength={3} maxLength={300} value={summary} onChange={(e) => setSummary(e.target.value)} /></label>
        <button type="button" className="btn-secondary" disabled={validate.isPending} onClick={() => { const o = parsed(); if (o) validate.mutate({ override: o }); }}>Validate</button>
        <button className="btn" disabled={request.isPending || summary.length < 3}>Request change</button>
      </div>
      <MutationStatus error={validate.error ?? request.error} pending={validate.isPending || request.isPending}
        success={request.data ? `Change ${request.data.changeId}: ${request.data.status.replace('_', ' ')}` : v ? (v.ok ? `Valid${v.warnings.length ? `, with warnings: ${v.warnings.join('; ')}` : ''}` : null) : null} />
      {v && !v.ok ? <ul role="alert" className="list-disc pl-5 text-sm text-red-700 dark:text-red-300">{v.errors.map((e) => <li key={e}>{e}</li>)}</ul> : null}
    </form>
  );
}

export function ChangeActions({ changeId, status }: { changeId: string; status: string }) {
  const router = useRouter();
  const apply = trpc.contextModels.models.applyChange.useMutation({ onSuccess: () => router.refresh() });
  const cancel = trpc.contextModels.models.cancelChange.useMutation({ onSuccess: () => router.refresh() });
  if (status !== 'pending_approval' && status !== 'approved') return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <ConfirmButton danger={false} label="Apply" confirmLabel="Apply routing change now" disabled={apply.isPending} onConfirm={() => apply.mutate({ changeId })} />
      <ConfirmButton label="Cancel" confirmLabel="Cancel this change" disabled={cancel.isPending} onConfirm={() => cancel.mutate({ changeId })} />
      <MutationStatus error={apply.error ?? cancel.error} pending={apply.isPending || cancel.isPending} />
    </span>
  );
}
