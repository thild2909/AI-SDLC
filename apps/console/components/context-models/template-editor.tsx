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

/** Neutral shades for the budget bar segments (monochrome, ChatGPT-style); the system share is the darkest. */
const SHADES = ['bg-zinc-700 dark:bg-zinc-300', 'bg-zinc-500', 'bg-zinc-400 dark:bg-zinc-500', 'bg-zinc-300 dark:bg-zinc-600', 'bg-zinc-400/70 dark:bg-zinc-500/70', 'bg-zinc-300/70 dark:bg-zinc-600/70'];
const pctOf = (v: number) => `${Math.round(v * 100)}%`;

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
  const over = total > 1;
  const disabled = !canEdit;
  const m = preview.data?.manifest as { tokens_used?: number; token_budget?: number; items?: unknown[]; dropped?: unknown[] } | undefined;
  const segments = [{ key: 'system', label: SOURCE_LABELS.system ?? 'System', share: t.system_share }, ...t.sources.filter((s) => s.enabled && s.budget_share > 0).map((s) => ({ key: s.source, label: SOURCE_LABELS[s.source] ?? s.source, share: s.budget_share }))];

  return (
    <form className="space-y-6" aria-label={`Edit ${t.template_id}`} onSubmit={(e) => { e.preventDefault(); if (!errors.length) save.mutate({ templateId: t.template_id, doc: t, baseVersion: doc.version, changeNote: note, activate }); }}>
      <section aria-labelledby="h-tpl-general" className="panel p-5">
        <h3 id="h-tpl-general" className="text-base">General</h3>
        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-sm">Title<input value={t.title} disabled={disabled} onChange={(e) => setT({ ...t, title: e.target.value })} /></label>
          <label className="flex flex-col gap-1 text-sm">Token budget
            <input type="number" min={1024} step={1024} value={t.token_budget} disabled={disabled} onChange={(e) => setT({ ...t, token_budget: Number(e.target.value) })} />
            <span className="muted text-xs">{Math.round(t.reserve_share * 100)}% is kept free for the answer.</span>
          </label>
          <label className="flex flex-col gap-1 text-sm"><span className="flex justify-between">System prompt share <span className="tabular-nums">{pctOf(t.system_share)}</span></span>
            <input type="range" min={0.02} max={0.4} step={0.01} value={t.system_share} disabled={disabled} onChange={(e) => setT({ ...t, system_share: Number(e.target.value) })} className="mt-2" />
            <span className="muted text-xs">Policy and role instructions.</span>
          </label>
        </div>

        <div className="mt-6" aria-live="polite">
          <p className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            <span className="font-medium">Budget split</span>
            <span className={over ? 'font-medium text-red-700 dark:text-red-300' : 'muted'}>{pctOf(total)} allocated{over ? ', over 100%' : ''}</span>
          </p>
          <div className="mt-2 flex h-2.5 overflow-hidden rounded-full bg-bubble dark:bg-bubble-dark" role="img" aria-label={`Budget split: ${segments.map((s) => `${s.label} ${pctOf(s.share)}`).join(', ')}`}>
            {segments.map((s, i) => <span key={s.key} className={`${over ? 'bg-red-500/80' : SHADES[i % SHADES.length]} border-r border-white last:border-r-0 dark:border-canvas-dark`} style={{ width: `${Math.min(100, (s.share / Math.max(1, total)) * 100)}%` }} title={`${s.label}: ${pctOf(s.share)}`} />)}
          </div>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {segments.map((s, i) => <li key={s.key} className="muted flex items-center gap-1.5"><span className={`size-2 rounded-full ${SHADES[i % SHADES.length]}`} aria-hidden />{s.label} <span className="tabular-nums text-ink dark:text-zinc-100">{pctOf(s.share)}</span></li>)}
          </ul>
        </div>
      </section>

      <section aria-labelledby="h-tpl-sources" className="panel overflow-hidden">
        <header className="border-b border-line px-5 py-4 dark:border-line-dark">
          <h3 id="h-tpl-sources" className="text-base">Sources</h3>
          <p className="muted mt-0.5 text-xs">What goes into the prompt. Higher priority is filled first; each source gets its share of the budget.</p>
        </header>
        <div className="overflow-x-auto" role="region" aria-label="Sources" tabIndex={0}>
          <table className="tbl">
            <thead><tr><th scope="col" className="pl-5">Source</th><th scope="col">Use</th><th scope="col">Priority</th><th scope="col">Share of budget</th><th scope="col">Ranking</th><th scope="col">Compression</th><th scope="col">Min score</th><th scope="col" className="pr-5">Max items</th></tr></thead>
            <tbody>{t.sources.map((s) => {
              const label = SOURCE_LABELS[s.source] ?? s.source;
              const set = (patch: Parameters<typeof updateSource>[2]) => setT(updateSource(t, s.source, patch));
              return (
                <tr key={s.source} className={s.enabled ? '' : 'opacity-60'}>
                  <th scope="row" className="whitespace-nowrap pl-5 text-left font-medium">{label}{s.required ? <span className="muted block text-xs font-normal">Required</span> : null}</th>
                  <td><input type="checkbox" aria-label={`${label} enabled`} checked={s.enabled} disabled={disabled || s.source === 'requirement'} onChange={(e) => set({ enabled: e.target.checked })} /></td>
                  <td><input type="number" aria-label={`${label} priority`} className="w-16" min={1} max={100} value={s.priority} disabled={disabled} onChange={(e) => set({ priority: Number(e.target.value) })} /></td>
                  <td className="min-w-56">
                    <div className="flex items-center gap-3">
                      <input type="range" aria-label={`${label} budget share`} className="flex-1" min={0} max={0.6} step={0.01} value={s.budget_share} disabled={disabled || !s.enabled} onChange={(e) => set({ budget_share: Number(e.target.value) })} />
                      <span className="w-24 shrink-0 text-right text-xs tabular-nums">{pctOf(s.budget_share)} <span className="muted">· {shareTokens(t, s.budget_share).toLocaleString('en-US')}</span></span>
                    </div>
                  </td>
                  <td><select aria-label={`${label} ranking`} value={s.ranking} disabled={disabled} onChange={(e) => set({ ranking: e.target.value })}>{RANKINGS.map((r) => <option key={r} value={r}>{r.charAt(0).toUpperCase() + r.slice(1)}</option>)}</select></td>
                  <td><select aria-label={`${label} compression`} value={s.compression} disabled={disabled || s.source === 'requirement'} onChange={(e) => set({ compression: e.target.value })}>{COMPRESSIONS.map((c) => <option key={c} value={c}>{c.charAt(0).toUpperCase() + c.slice(1)}</option>)}</select></td>
                  <td><input type="number" aria-label={`${label} min score`} className="w-20" min={0} max={1} step={0.05} value={s.min_score} disabled={disabled} onChange={(e) => set({ min_score: Number(e.target.value) })} /></td>
                  <td className="pr-5"><input type="number" aria-label={`${label} max items`} className="w-20" min={1} max={500} value={s.max_items ?? ''} placeholder="Any" disabled={disabled} onChange={(e) => set({ max_items: e.target.value ? Number(e.target.value) : null })} /></td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
        <p className="muted border-t border-line px-5 py-3 text-xs dark:border-line-dark">Share columns show the percentage and the tokens it buys at the default budget.</p>
      </section>

      {errors.length ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/50 dark:text-red-100">
          <p className="font-medium">Fix these before saving</p>
          <ul className="mt-1 list-disc pl-5">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
        </div>
      ) : null}

      {canEdit ? (
        <div className={`sticky bottom-4 z-10 flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-white/95 px-4 py-3 shadow-[0_8px_24px_rgba(0,0,0,0.08)] backdrop-blur dark:border-line-dark dark:bg-bubble-dark/95 ${dirty ? '' : 'opacity-90'}`}>
          <span className="text-sm font-medium">{dirty ? 'Unsaved changes' : 'No changes'}</span>
          <label className="flex min-w-48 flex-1 items-center gap-2 text-sm"><span className="sr-only">Change note</span>
            <input className="w-full" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="What changed and why (optional)" />
          </label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={activate} onChange={(e) => setActivate(e.target.checked)} />Make it active</label>
          <button type="button" className="btn-secondary" disabled={!dirty} onClick={() => setT(doc)}>Reset</button>
          <button className="btn" disabled={save.isPending || !dirty || errors.length > 0}>Save new version</button>
          <MutationStatus error={save.error} pending={save.isPending} success={save.data ? `Saved v${save.data.version} (${save.data.status})` : null} />
        </div>
      ) : <p className="muted text-sm">Read-only. Creating versions needs the lead or admin role.</p>}

      <section aria-labelledby="h-tpl-preview" className="panel p-5">
        <h3 id="h-tpl-preview" className="text-base">Try it on a task</h3>
        <p className="muted mt-0.5 text-xs">See what this draft would put in the prompt for a real task. Nothing is saved.</p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="flex min-w-56 flex-col gap-1 text-sm">Task id<input value={taskId} onChange={(e) => setTaskId(e.target.value)} placeholder="tsk_…" className="font-mono" /></label>
          <button type="button" className="btn-secondary" disabled={!taskId || preview.isPending || errors.length > 0} onClick={() => preview.mutate({ taskId, draft: t, persist: false })}>Preview</button>
          <MutationStatus error={preview.error} pending={preview.isPending} success={m ? `Would include ${m.items?.length ?? 0} items (${m.tokens_used ?? 0} of ${m.token_budget ?? 0} tokens) and drop ${m.dropped?.length ?? 0}.` : null} />
        </div>
      </section>
    </form>
  );
}
