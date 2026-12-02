'use client';
/**
 * Workspace preview pane (Claude-artifact / Lovable style): the conversation stays on the left, this pane shows what
 * the SDLC produced for the conversation's work items. Header: deliverable switcher (grouped by the 7 steps), outline,
 * Records, Activity, Share / Export, expand, close. Under it the step rail; the body renders the record by its type
 * (document, diagram, canvas of screens, design system, dashboard, code).
 */
import {
  Check, ChevronDown, CircleDashed, Code2, ExternalLink, FileText, LayoutDashboard, LayoutGrid, List, ListTree, Maximize2, Minimize2, MinusCircle, Palette,
  RefreshCw, Share, TriangleAlert, Workflow, X, type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { describeError } from '@/lib/errors';
import { DELIVERABLE_TITLE, SDLC_STEPS, STATE_LABEL, progress, type DeliverableState } from '@/lib/deliverables';
import type { ExportRecord } from '@/lib/deliverable-export';
import { humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';
import { SharePopover, type ShareTarget } from './share';
import { DeliverableBody, canvasPages, codeFiles, dashTabs, viewOf, type DeliverableView } from './viewer';

type Body = 'preview' | 'records' | 'activity';
interface StepView { step: number; key?: string; title?: string; objective?: string; state?: string; items: DeliverableView[] }

const VIEW_ICON: Record<string, LucideIcon> = { document: FileText, diagram: Workflow, canvas: LayoutGrid, design_system: Palette, dashboard: LayoutDashboard, code: Code2, html: LayoutGrid, json: Code2 };

export function DeliverablesPane({ workItemIds, activity, activityCount, onClose, initialKind }: {
  workItemIds: string[]; activity?: ReactNode; activityCount?: number; onClose?: () => void; initialKind?: string | undefined;
}) {
  const [body, setBody] = useState<Body>('preview');
  const [wi, setWi] = useState<string>(workItemIds[0] ?? '');
  // the most recently mentioned work item becomes the focus when it changes (e.g. the agent just created one)
  const newest = workItemIds[0] ?? '';
  useEffect(() => { if (newest) setWi(newest); }, [newest]);

  const summary = trpc.deliverables.summary.useQuery({ workItemIds: workItemIds.slice(0, 20) }, { enabled: workItemIds.length > 0, refetchInterval: 20_000 });
  const detail = trpc.deliverables.forWorkItem.useQuery({ workItemId: wi }, { enabled: !!wi, refetchInterval: 10_000 });
  const steps: StepView[] = useMemo(() => normalise(detail.data?.steps as StepView[] | undefined), [detail.data]);

  const [kind, setKind] = useState<string | null>(initialKind ?? null);
  // a different work item resets the focus; the first render keeps `initialKind` (a shared ?kind= link)
  const shownWi = useRef(wi);
  useEffect(() => { if (shownWi.current !== wi) { shownWi.current = wi; setKind(null); } }, [wi]);
  // default focus: the furthest step that has a ready record, its first ready record
  useEffect(() => {
    if (!steps.length || (kind && steps.some((s) => s.items.some((i) => i.kind === kind)))) return;
    const furthest = [...steps].reverse().find((s) => s.items.some((i) => i.state === 'ready')) ?? steps[0]!;
    setKind((furthest.items.find((i) => i.state === 'ready') ?? furthest.items[0])?.kind ?? null);
  }, [steps, kind]);

  const step = steps.find((s) => s.items.some((i) => i.kind === kind)) ?? steps[0];
  const item = step?.items.find((i) => i.kind === kind) ?? step?.items[0];
  const pickStep = (n: number) => {
    const st = steps.find((x) => x.step === n);
    setKind((st?.items.find((i) => i.state === 'ready') ?? st?.items[0])?.kind ?? null);
    setBody('preview');
  };
  const total = steps.reduce((acc, s) => { const p = progress(s.items); return { ready: acc.ready + p.ready, applicable: acc.applicable + p.applicable }; }, { ready: 0, applicable: 0 });
  const titleOf = (id: string) => summary.data?.items.find((x: { workItemId: string }) => x.workItemId === id)?.title ?? id;

  const [expanded, setExpanded] = useState(false);
  const [outline, setOutline] = useState(true);
  const [switcher, setSwitcher] = useState(false);
  const [sharing, setSharing] = useState(false);
  const svgRef = useRef<string | null>(null);
  useEffect(() => { setSharing(false); svgRef.current = null; }, [kind, wi]);
  useEffect(() => {
    if (!expanded) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpanded(false); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [expanded]);

  const itemTitle = item ? item.title ?? DELIVERABLE_TITLE[item.kind] ?? item.kind : 'Deliverables';
  const view = item ? viewOf(item) : 'document';
  const ViewIcon = VIEW_ICON[view] ?? FileText;
  const meta = item ? [item.version ? `v${item.version}` : null, item.status ? humanize(item.status) : null, item.producedBy ? `by ${item.producedBy}` : null,
    item.updatedAt ? new Date(item.updatedAt).toLocaleString() : null].filter(Boolean).join(' · ') : '';

  const shareTarget: ShareTarget | null = item && item.state === 'ready' && item.content ? {
    workItemId: wi, kind: item.kind, title: itemTitle, view, format: item.format ?? 'markdown', content: item.content, version: item.version, meta: meta || undefined,
    screens: view === 'canvas' ? canvasPages(item).flatMap((p) => p.screens) : undefined,
    tables: view === 'dashboard' ? dashTabs(item).flatMap((t) => t.tables ?? []) : undefined,
    files: view === 'code' ? codeFiles(item).files : undefined,
    svg: svgRef.current,
  } : null;
  const allRecords = (): { title: string; records: ExportRecord[] } => ({
    title: titleOf(wi),
    records: steps.flatMap((s) => s.items.filter((i) => i.state === 'ready' && i.content).map((i) => ({
      step: s.step, stepTitle: s.title ?? SDLC_STEPS[s.step - 1]?.title ?? `Step ${s.step}`, kind: i.kind, title: i.title ?? DELIVERABLE_TITLE[i.kind] ?? i.kind,
      format: i.format ?? 'markdown', content: i.content!, screens: viewOf(i) === 'canvas' ? canvasPages(i).flatMap((p) => p.screens) : undefined,
    }))),
  });

  return (
    <section aria-label="Deliverables preview" className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas dark:bg-canvas-dark ${expanded ? 'fixed inset-0 z-40' : 'border-l border-line dark:border-line-dark'}`}>
      {/* ── header ── */}
      <div className="relative flex h-12 shrink-0 items-center gap-1 border-b border-line px-2 dark:border-line-dark">
        <div className="relative min-w-0 flex-1">
          <button type="button" onClick={() => setSwitcher((v) => !v)} aria-expanded={switcher} aria-haspopup="listbox"
            className="flex max-w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover dark:hover:bg-hover-dark">
            <ViewIcon className="size-4 shrink-0 text-brand-600 dark:text-brand-400" aria-hidden />
            <span className="min-w-0 truncate text-[15px] font-medium">{itemTitle}</span>
            <ChevronDown className="size-4 shrink-0 text-zinc-400" aria-hidden />
          </button>
          {switcher ? <Switcher steps={steps} current={item?.kind} workItemIds={workItemIds} wi={wi} titleOf={titleOf} onWi={(id) => { setWi(id); setSwitcher(false); }}
            onPick={(k) => { setKind(k); setBody('preview'); setSwitcher(false); }} onClose={() => setSwitcher(false)} /> : null}
        </div>
        {body === 'preview' && view === 'document' && item?.state === 'ready' ? (
          <IconButton label={outline ? 'Hide outline' : 'Show outline'} pressed={outline} onClick={() => setOutline((v) => !v)}><List className="size-4" aria-hidden /></IconButton>
        ) : null}
        <IconButton label="Records" pressed={body === 'records'} onClick={() => setBody((b) => (b === 'records' ? 'preview' : 'records'))}>
          <ListTree className="size-4" aria-hidden />{total.applicable ? <span className="count">{total.ready}/{total.applicable}</span> : null}
        </IconButton>
        {activity ? (
          <IconButton label="Activity" pressed={body === 'activity'} onClick={() => setBody((b) => (b === 'activity' ? 'preview' : 'activity'))}>
            <CircleDashed className="size-4" aria-hidden />{activityCount ? <span className="count">{activityCount}</span> : null}
          </IconButton>
        ) : null}
        {item?.href ? (
          /^https?:\/\//.test(item.href)
            ? <a href={item.href} target="_blank" rel="noopener noreferrer" className="btn-ghost !px-1.5" title="Open the source" aria-label="Open the source"><ExternalLink className="size-4" aria-hidden /></a>
            : item.href.startsWith('/') && !item.href.startsWith('//') ? <Link href={item.href} className="btn-ghost !px-1.5" title="Open the source" aria-label="Open the source"><ExternalLink className="size-4" aria-hidden /></Link> : null
        ) : null}
        <IconButton label="Refresh" onClick={() => { void detail.refetch(); void summary.refetch(); }}><RefreshCw className={`size-4 ${detail.isFetching ? 'animate-spin' : ''}`} aria-hidden /></IconButton>
        <div className="relative">
          <button type="button" className="btn-secondary !px-2.5 !py-1 text-[13px]" disabled={!shareTarget} onClick={() => setSharing((v) => !v)} aria-expanded={sharing}>
            <Share className="size-3.5" aria-hidden />Share
          </button>
          {sharing && shareTarget ? <SharePopover target={{ ...shareTarget, svg: svgRef.current }} all={allRecords} onClose={() => setSharing(false)} /> : null}
        </div>
        <IconButton label={expanded ? 'Exit full screen' : 'Full screen'} onClick={() => setExpanded((v) => !v)}>{expanded ? <Minimize2 className="size-4" aria-hidden /> : <Maximize2 className="size-4" aria-hidden />}</IconButton>
        {onClose && !expanded ? <IconButton label="Hide preview" onClick={onClose}><X className="size-4" aria-hidden /></IconButton> : null}
      </div>

      {body === 'activity' ? <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3 text-sm">{activity}</div> : (
        <>
          {/* ── step rail ── */}
          <ol className="scroll-thin flex shrink-0 gap-0.5 overflow-x-auto overflow-y-hidden border-b border-line px-2 dark:border-line-dark" aria-label="SDLC steps">
            {(steps.length ? steps : SDLC_STEPS.map((s) => ({ step: s.step, title: s.title, items: [] as DeliverableView[] }))).map((s) => {
              const p = progress(s.items);
              const sel = body === 'preview' && s.step === step?.step;
              const done = p.applicable > 0 && p.ready === p.applicable;
              return (
                <li key={s.step}>
                  <button type="button" onClick={() => pickStep(s.step)} aria-current={sel ? 'step' : undefined} title={SDLC_STEPS[s.step - 1]?.objective}
                    className={`flex items-center gap-1.5 border-b-2 px-2 py-2 text-[12.5px] whitespace-nowrap ${sel ? 'border-ink font-medium text-ink dark:border-zinc-100 dark:text-white' : 'border-transparent text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-white'}`}>
                    <span className={`flex size-[18px] items-center justify-center rounded-full text-[10.5px] font-semibold ${done ? 'bg-emerald-600 text-white' : p.ready ? 'bg-brand-500 text-white' : 'bg-zinc-100 text-zinc-500 dark:bg-hover-dark dark:text-zinc-400'}`}>{done ? <Check className="size-3" aria-hidden /> : s.step}</span>
                    {s.title ?? SDLC_STEPS[s.step - 1]?.title}
                    {p.applicable ? <span className="muted tabular-nums">{p.ready}/{p.applicable}</span> : null}
                  </button>
                </li>
              );
            })}
          </ol>

          {detail.error ? (
            <div role="alert" className="m-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100">
              <p className="font-semibold">{describeError(detail.error).title}</p><p>{describeError(detail.error).message}</p>
            </div>
          ) : detail.isLoading ? <p className="muted p-4 text-sm">Loading deliverables…</p> : body === 'records' ? (
            <Records steps={steps} wiLabel={`${wi} · ${humanize(String(detail.data?.status ?? ''))} · ${total.ready}/${total.applicable} ready`} onOpen={(k) => { setKind(k); setBody('preview'); }} />
          ) : step && item ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* deliverables of the step */}
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 py-2">
                {step.items.map((i) => (
                  <button key={i.kind} type="button" onClick={() => setKind(i.kind)} aria-pressed={i.kind === item.kind}
                    className={`inline-flex items-center gap-1.5 rounded-[10px] border px-2.5 py-1 text-xs ${i.kind === item.kind ? 'border-ink bg-bubble font-medium dark:border-zinc-200 dark:bg-bubble-dark' : 'border-line hover:border-zinc-300 dark:border-line-dark'}`}>
                    <StateIcon state={i.state} />{i.title ?? DELIVERABLE_TITLE[i.kind] ?? i.kind}
                  </button>
                ))}
                {meta ? <span className="muted ml-auto text-xs">{meta}</span> : null}
              </div>
              <div className="min-h-0 flex-1 overflow-hidden border-t border-line dark:border-line-dark">
                <DeliverableBody key={`${wi}:${item.kind}:${item.version ?? 0}`} d={item} title={itemTitle} meta={meta || undefined} outlineOpen={outline}
                  onSvg={(svg) => { svgRef.current = svg; }} onDownloadScreen={(s) => download(`${wi}-${item.kind}-${s.id}.html`, s.html)} />
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function IconButton({ label, pressed, onClick, children }: { label: string; pressed?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={label} aria-label={label} aria-pressed={pressed}
      className={`inline-flex items-center gap-1 rounded-lg px-1.5 py-1.5 text-zinc-600 hover:bg-hover hover:text-ink dark:text-zinc-300 dark:hover:bg-hover-dark dark:hover:text-white ${pressed ? 'bg-bubble text-ink dark:bg-bubble-dark dark:text-white' : ''}`}>
      {children}
    </button>
  );
}

function Switcher({ steps, current, workItemIds, wi, titleOf, onWi, onPick, onClose }: {
  steps: StepView[]; current?: string | undefined; workItemIds: string[]; wi: string; titleOf: (id: string) => string;
  onWi: (id: string) => void; onPick: (kind: string) => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const c = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    window.addEventListener('keydown', k);
    const t = setTimeout(() => window.addEventListener('mousedown', c), 0);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('mousedown', c); clearTimeout(t); };
  }, [onClose]);
  return (
    <div ref={ref} className="scroll-thin absolute top-full left-0 z-40 mt-1 max-h-[70vh] w-[340px] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border border-line bg-canvas p-1.5 text-[13px] shadow-[0_12px_40px_rgb(0_0_0/0.14)] dark:border-line-dark dark:bg-canvas-dark">
      {workItemIds.length > 1 ? (
        <div className="mb-1 border-b border-line pb-1.5 dark:border-line-dark">
          <p className="eyebrow px-2 py-1">Work item</p>
          {workItemIds.map((id) => (
            <button key={id} type="button" onClick={() => onWi(id)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover dark:hover:bg-hover-dark ${id === wi ? 'font-medium' : ''}`}>
              {id === wi ? <Check className="size-3.5" aria-hidden /> : <span className="w-3.5" />}<span className="min-w-0 truncate">{titleOf(id)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {steps.map((s) => (
        <div key={s.step} className="mb-1">
          <p className="eyebrow px-2 pt-1.5 pb-0.5">{s.step}. {s.title}</p>
          <ul role="listbox" aria-label={s.title}>
            {s.items.map((i) => {
              const Icon = VIEW_ICON[viewOf(i)] ?? FileText;
              return (
                <li key={i.kind} role="option" aria-selected={i.kind === current}>
                  <button type="button" onClick={() => onPick(i.kind)} className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover dark:hover:bg-hover-dark ${i.kind === current ? 'bg-bubble font-medium dark:bg-bubble-dark' : ''}`}>
                    <Icon className="size-3.5 shrink-0 text-zinc-500" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{i.title ?? DELIVERABLE_TITLE[i.kind] ?? i.kind}</span>
                    <StateIcon state={i.state} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function StateIcon({ state }: { state: string }) {
  if (state === 'ready') return <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-label="ready" />;
  if (state === 'missing') return <TriangleAlert className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-label="missing" />;
  if (state === 'not_applicable') return <MinusCircle className="size-3.5 shrink-0 text-zinc-400" aria-label="not applicable" />;
  return <CircleDashed className="size-3.5 shrink-0 text-zinc-400" aria-label="pending" />;
}

function Records({ steps, wiLabel, onOpen }: { steps: StepView[]; wiLabel: string; onOpen: (kind: string) => void }) {
  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-auto p-4">
      <p className="muted mb-2 font-mono text-xs">{wiLabel}</p>
      <table className="w-full text-left text-xs">
        <thead className="muted"><tr><th className="py-1.5 pr-2 font-medium">Deliverable</th><th className="pr-2 font-medium">State</th><th className="pr-2 font-medium">Version</th><th className="pr-2 font-medium">Produced by</th><th className="font-medium">Updated</th></tr></thead>
        {steps.map((s) => (
          <tbody key={s.step} className="border-t border-line dark:border-line-dark">
            <tr><th colSpan={5} className="pt-3 pb-1 text-[12px] font-semibold">{s.step}. {s.title}</th></tr>
            {s.items.map((i) => (
              <tr key={i.kind} className="cursor-pointer hover:bg-hover dark:hover:bg-hover-dark" onClick={() => onOpen(i.kind)}>
                <td className="py-1.5 pr-2"><span className="inline-flex items-center gap-1.5"><StateIcon state={i.state} />{i.title ?? DELIVERABLE_TITLE[i.kind] ?? i.kind}</span></td>
                <td className="pr-2">{STATE_LABEL[i.state as DeliverableState] ?? i.state}{i.reason && i.state !== 'ready' ? <span className="muted block max-w-64 truncate" title={i.reason}>{i.reason}</span> : null}</td>
                <td className="pr-2 font-mono">{i.version ? `v${i.version}` : '–'}{i.status ? <span className="muted"> {humanize(i.status)}</span> : null}</td>
                <td className="pr-2">{i.producedBy ?? '–'}</td>
                <td className="muted">{i.updatedAt ? new Date(i.updatedAt).toLocaleString() : '–'}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

function download(name: string, html: string) {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name.replace(/[^\p{L}\p{N}._-]+/gu, '-'); a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

/** Steps in catalog order; every catalog deliverable present (a platform that omits one shows it as pending). */
function normalise(steps: StepView[] | undefined): StepView[] {
  if (!steps?.length) return [];
  return SDLC_STEPS.map((meta) => {
    const s = steps.find((x) => x.step === meta.step);
    const items = meta.kinds.map((k) => s?.items.find((i) => i.kind === k) ?? { kind: k, state: 'pending' } as DeliverableView);
    const extra = (s?.items ?? []).filter((i) => !meta.kinds.includes(i.kind));
    return { ...(s ?? {}), step: meta.step, title: s?.title ?? meta.title, objective: s?.objective ?? meta.objective, items: [...items, ...extra] };
  });
}
