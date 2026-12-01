'use client';
/**
 * Context template editor: per-source enable, priority, budget share (slider), ranking, compression and min score, with
 * immediate client-side checks; saves a NEW version (optionally activating it) and can preview the draft against a task.
 * The platform (zod mirror) and the Python model re-validate; their errors are shown verbatim.
 */
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { COMPRESSIONS, editorErrors, RANKINGS, shareTokens, SOURCE_LABELS, totalShare, updateSource, type EditorTemplate } from '@/lib/context-models';
import { trpc } from '@/lib/trpc/react';

export function TemplateEditor({ doc, canEdit, previewTaskId }: { doc: EditorTemplate; canEdit: boolean; previewTaskId?: string | null }) {
  const router = useRouter();
  const [t, setT] = useState<EditorTemplate>(doc);
  const [note, setNote] = useState('');
  const [activate, setActivate] = useState(false);
  const [taskId, setTaskId] = useState(previewTaskId ?? '');
  const errors = useMemo(() => editorErrors(t), [t]);
  const dirty = JSON.stringify(t) !== JSON.stringify(doc);
  const save = trpc.contextModels.templates.createVersion.useMutation({ onSuccess: () => router.refresh() });
  const preview = trpc.contextModels.manifests.preview.useMutation();
  const total = totalShare(t);
  const disabled = !canEdit;
  const m = preview.data?.manifest as { tokens_used?: number; token_budget?: number; items?: unknown[]; dropped?: unknown[] } | undefined;
  return (
    <form className="space-y-4" aria-label={`Edit ${t.template_id}`} onSubmit={(e) => { e.preventDefault(); if (!errors.length) save.mutate({ templateId: t.template_id, doc: t, baseVersion: doc.version, changeNote: note, activate }); }}>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm">Title<input value={t.title} disabled={disabled} onChange={(e) => setT({ ...t, title: e.target.value })} /></label>
        <label className="flex flex-col gap-1 text-sm">Default token budget<input type="number" min={1024} step={1024} value={t.token_budget} disabled={disabled} onChange={(e) => setT({ ...t, token_budget: Number(e.target.value) })} /></label>
        <label className="flex flex-col gap-1 text-sm">System share (policy + role): {Math.round(t.system_share * 100)}%
          <input type="range" min={0.02} max={0.4} step={0.01} value={t.system_share} disabled={disabled} onChange={(e) => setT({ ...t, system_share: Number(e.target.value) })} /></label>
      </div>
      <p className="text-sm" aria-live="polite">Budget in use: <strong className={total > 1 ? 'text-red-700 dark:text-red-300' : ''}>{Math.round(total * 100)}%</strong> of the post-reserve budget (reserve {Math.round(t.reserve_share * 100)}%).</p>
      <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Sources" tabIndex={0}>
        <table className="tbl">
          <thead><tr><th scope="col">Source</th><th scope="col">On</th><th scope="col">Priority</th><th scope="col">Budget share</th><th scope="col">Ranking</th><th scope="col">Compression</th><th scope="col">Min score</th><th scope="col">Max items</th></tr></thead>
          <tbody>{t.sources.map((s) => {
            const label = SOURCE_LABELS[s.source] ?? s.source;
            const set = (patch: Parameters<typeof updateSource>[2]) => setT(updateSource(t, s.source, patch));
            return (
              <tr key={s.source}>
                <th scope="row" className="text-left">{label}{s.required ? <span className="muted text-xs"> · required</span> : null}</th>
                <td><input type="checkbox" aria-label={`${label} enabled`} checked={s.enabled} disabled={disabled || s.source === 'requirement'} onChange={(e) => set({ enabled: e.target.checked })} /></td>
                <td><input type="number" aria-label={`${label} priority`} className="w-16" min={1} max={100} value={s.priority} disabled={disabled} onChange={(e) => set({ priority: Number(e.target.value) })} /></td>
                <td className="min-w-48">
                  <input type="range" aria-label={`${label} budget share`} min={0} max={0.6} step={0.01} value={s.budget_share} disabled={disabled || !s.enabled} onChange={(e) => set({ budget_share: Number(e.target.value) })} />
                  <span className="ml-2 text-xs tabular-nums">{Math.round(s.budget_share * 100)}% · ~{shareTokens(t, s.budget_share)} tok</span>
                </td>
                <td><select aria-label={`${label} ranking`} value={s.ranking} disabled={disabled} onChange={(e) => set({ ranking: e.target.value })}>{RANKINGS.map((r) => <option key={r}>{r}</option>)}</select></td>
                <td><select aria-label={`${label} compression`} value={s.compression} disabled={disabled || s.source === 'requirement'} onChange={(e) => set({ compression: e.target.value })}>{COMPRESSIONS.map((c) => <option key={c}>{c}</option>)}</select></td>
                <td><input type="number" aria-label={`${label} min score`} className="w-20" min={0} max={1} step={0.05} value={s.min_score} disabled={disabled} onChange={(e) => set({ min_score: Number(e.target.value) })} /></td>
                <td><input type="number" aria-label={`${label} max items`} className="w-20" min={1} max={500} value={s.max_items ?? ''} disabled={disabled} onChange={(e) => set({ max_items: e.target.value ? Number(e.target.value) : null })} /></td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      {errors.length ? <ul role="alert" className="list-disc pl-5 text-sm text-red-700 dark:text-red-300">{errors.map((e) => <li key={e}>{e}</li>)}</ul> : null}
      {canEdit ? (
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-sm">Change note<input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="why this change" /></label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={activate} onChange={(e) => setActivate(e.target.checked)} />Activate immediately</label>
          <button className="btn" disabled={save.isPending || !dirty || errors.length > 0}>Save as new version</button>
          <button type="button" className="btn-secondary" disabled={!dirty} onClick={() => setT(doc)}>Reset</button>
          <MutationStatus error={save.error} pending={save.isPending} success={save.data ? `Saved v${save.data.version} (${save.data.status})` : null} />
        </div>
      ) : <p className="muted text-sm">Read-only — creating versions requires the lead or admin role.</p>}
      <fieldset className="flex flex-wrap items-end gap-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
        <legend className="text-sm font-semibold">Preview this draft against a task</legend>
        <label className="flex flex-col gap-1 text-sm">Task id<input value={taskId} onChange={(e) => setTaskId(e.target.value)} placeholder="task id" /></label>
        <button type="button" className="btn-secondary" disabled={!taskId || preview.isPending || errors.length > 0} onClick={() => preview.mutate({ taskId, draft: t, persist: false })}>Preview context</button>
        <MutationStatus error={preview.error} pending={preview.isPending} success={m ? `Would inject ${m.items?.length ?? 0} items (${m.tokens_used ?? 0}/${m.token_budget ?? 0} tokens), drop ${m.dropped?.length ?? 0}` : null} />
      </fieldset>
    </form>
  );
}
