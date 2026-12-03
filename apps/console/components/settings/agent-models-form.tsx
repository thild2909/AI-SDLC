'use client';
/**
 * Agent model routing: primary + fallback model per routing tier. Saves a per-tenant routing override through
 * contextModels.models.requestChange ("Apply now" = staging path, applied at once; "Request approval" = production path,
 * an Inbox approval first). The gateway validates every change; nothing is saved when it is invalid.
 */
import { ArrowRight } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { buildTierOverride, describeTierChange, tierInfo, tierList, tierOptions } from '@/lib/model-tiers';
import { trpc } from '@/lib/trpc/react';

export interface AgentTierRow { id: string; models: string[]; base: string[]; plan: string[]; overridden: boolean; error?: string | undefined }

export function AgentModelsForm({ tiers, models, active, canEdit }: {
  tiers: AgentTierRow[]; models: string[]; active: Record<string, unknown> | null; canEdit: boolean;
}) {
  const router = useRouter();
  const [sel, setSel] = useState<Record<string, { primary: string; fallback: string }>>(
    () => Object.fromEntries(tiers.map((t) => [t.id, { primary: t.models[0] ?? '', fallback: t.models[1] ?? '' }])));
  const [mode, setMode] = useState<'now' | 'approval'>('now');
  const request = trpc.contextModels.models.requestChange.useMutation({ onSuccess: () => router.refresh() });

  const edited = useMemo(() => Object.fromEntries(tiers.map((t) => [t.id, tierList(sel[t.id]?.primary ?? '', sel[t.id]?.fallback ?? '')])), [sel, tiers]);
  const current = useMemo(() => Object.fromEntries(tiers.map((t) => [t.id, t.models])), [tiers]);
  const base = useMemo(() => Object.fromEntries(tiers.map((t) => [t.id, t.base])), [tiers]);
  const summary = describeTierChange(edited, current);
  const set = (tier: string, patch: Partial<{ primary: string; fallback: string }>) =>
    setSel((s) => ({ ...s, [tier]: { primary: s[tier]?.primary ?? '', fallback: s[tier]?.fallback ?? '', ...patch } }));

  const submit = () => request.mutate({
    environment: mode === 'now' ? 'staging' : 'production',
    override: buildTierOverride(active, edited, base),
    summary: summary || 'Agent models',
  });

  return (
    <form className="space-y-4" aria-label="Agent models per tier" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <ul className="grid gap-3 lg:grid-cols-2">
        {tiers.map((t) => {
          const info = tierInfo(t.id);
          const s = sel[t.id] ?? { primary: '', fallback: '' };
          const opts = tierOptions(models, [...t.models, ...t.base]);
          return (
            <li key={t.id} className="rounded-xl border border-line p-4 dark:border-line-dark">
              <p className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold">{info.label}</span>
                <span className="mono muted text-xs">{t.id}</span>
                {t.overridden ? <span className="rounded-full bg-sky-100 px-2 py-0.5 text-xs text-sky-800 dark:bg-sky-900/40 dark:text-sky-200">Customised</span> : null}
              </p>
              {info.roles ? <p className="muted mt-1 text-xs">Used by: {info.roles}</p> : null}
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-sm">Model
                  <select value={s.primary} disabled={!canEdit} onChange={(e) => set(t.id, { primary: e.target.value })}>
                    {opts.map((m) => <option key={m} value={m}>{m}</option>)}
                  </select></label>
                <label className="flex flex-col gap-1 text-sm">Fallback if it fails
                  <select value={s.fallback === s.primary ? '' : s.fallback} disabled={!canEdit} onChange={(e) => set(t.id, { fallback: e.target.value })}>
                    <option value="">None</option>
                    {opts.filter((m) => m !== s.primary).map((m) => <option key={m} value={m}>{m}</option>)}
                  </select></label>
              </div>
              {t.plan.length ? (
                <p className="muted mt-2 flex flex-wrap items-center gap-1 text-xs">Now:
                  {t.plan.map((d, i) => <span key={d} className="inline-flex items-center gap-1">{i > 0 ? <ArrowRight className="size-3" aria-hidden /> : null}<span className="mono">{d}</span></span>)}
                </p>
              ) : <p className="mt-2 text-xs text-red-700 dark:text-red-300">{t.error ?? 'No model can serve this tier.'}</p>}
              {canEdit && t.base.join(',') !== edited[t.id]?.join(',') ? (
                <button type="button" className="mt-1 text-xs underline" onClick={() => set(t.id, { primary: t.base[0] ?? '', fallback: t.base[1] ?? '' })}>
                  Reset to default ({t.base.join(' → ')})
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {canEdit ? (
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm">When
            <select value={mode} onChange={(e) => setMode(e.target.value as 'now' | 'approval')}>
              <option value="now">Apply now</option>
              <option value="approval">Request approval first (Inbox)</option>
            </select></label>
          <button className="btn" disabled={request.isPending || !summary}>{mode === 'now' ? 'Save agent models' : 'Request change'}</button>
          {!summary ? <span className="muted text-xs">No changes.</span> : <span className="muted text-xs">{summary}</span>}
        </div>
      ) : null}
      <MutationStatus error={request.error} pending={request.isPending}
        success={request.data && request.data.status !== 'failed' ? (request.data.status === 'applied'
          ? 'Saved. New agent runs use these models (running agents keep their current model).'
          : 'Sent for approval. It applies once approved in the Inbox.') : null} />
      {request.data?.status === 'failed' ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">Not saved: {request.data.error ?? 'the model gateway refused the change'}</p> : null}
    </form>
  );
}
