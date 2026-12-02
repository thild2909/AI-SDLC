'use client';
/**
 * Body of one SDLC deliverable record (docs/superpowers/plans/2026-12-02-sdlc-deliverables.md), chosen by its `view`:
 * document · diagram · canvas · design_system · dashboard · code. Records without a `view` (older platform answers)
 * fall back by `format`. The header (switcher, Share / Export, expand) lives in the pane.
 */
import { FileText } from 'lucide-react';
import { STATE_LABEL, type DeliverableState } from '@/lib/deliverables';
import { CanvasView, CodeView, DashboardView, DesignSystemView, DiagramView, DocumentView, type CanvasPage, type CodeFile, type DashTab, type DsSection, type Screen } from './views';

export interface DeliverableView {
  kind: string; title?: string | null | undefined; state: DeliverableState | string; reason?: string | null | undefined;
  view?: string | null | undefined; viewData?: unknown;
  format?: string | null | undefined; content?: string | null | undefined; data?: unknown;
  version?: number | null | undefined; status?: string | null | undefined; producedBy?: string | null | undefined;
  source?: string | null | undefined; updatedAt?: string | null | undefined; href?: string | null | undefined;
  /** shown but not counted (discovery brief, clarifications) */ supporting?: boolean | null | undefined;
  /** rebuilt from a cut evidence summary (runs before full capture): may be incomplete */ truncated?: boolean | null | undefined;
}

export type ViewKind = 'document' | 'diagram' | 'canvas' | 'design_system' | 'dashboard' | 'code' | 'html' | 'json';

export function viewOf(d: DeliverableView): ViewKind {
  const v = d.view ?? '';
  if (['document', 'diagram', 'canvas', 'design_system', 'dashboard', 'code'].includes(v)) return v as ViewKind;
  if (d.format === 'mermaid') return 'diagram';
  if (d.format === 'html') return 'html';
  if (d.format === 'json') return 'json';
  return 'document';
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const s = (v: unknown, d = ''): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : d);

/** Typed, defensive readers of `viewData` (the platform's JSON). */
export function canvasPages(d: DeliverableView): CanvasPage[] {
  return arr(rec(d.viewData).pages).map((p, pi) => ({
    name: s(rec(p).name, `Page ${pi + 1}`),
    screens: arr(rec(p).screens).map((x, i): Screen => {
      const o = rec(x);
      return { id: s(o.id, `screen-${i + 1}`), name: s(o.name, `Screen ${i + 1}`), group: s(o.group) || undefined,
        width: typeof o.width === 'number' ? o.width : undefined, height: typeof o.height === 'number' ? o.height : undefined, html: s(o.html) };
    }).filter((x) => x.html),
  })).filter((p) => p.screens.length);
}
export function dsSections(d: DeliverableView): DsSection[] {
  return arr(rec(d.viewData).sections).map((x) => {
    const o = rec(x);
    return { key: s(o.key, 'overview'), title: s(o.title, s(o.key, 'Section')), markdown: s(o.markdown) || undefined,
      tokens: arr(o.tokens).map((t) => ({ name: s(rec(t).name), value: s(rec(t).value), description: s(rec(t).description) || undefined })).filter((t) => t.name || t.value) };
  });
}
export function dashTabs(d: DeliverableView): DashTab[] {
  return arr(rec(d.viewData).tabs).map((x, i) => {
    const o = rec(x);
    return {
      key: s(o.key, `tab-${i}`), title: s(o.title, `Tab ${i + 1}`),
      tiles: arr(o.tiles).map((t) => { const r = rec(t); const tone = s(r.tone); return { label: s(r.label), value: s(r.value), note: s(r.note) || undefined, tone: (['ok', 'warn', 'bad', 'info'].includes(tone) ? tone : undefined) as 'ok' | undefined }; }),
      tables: arr(o.tables).map((t) => ({ title: s(rec(t).title), columns: arr(rec(t).columns).map((c) => s(c)), rows: arr(rec(t).rows).map((r) => arr(r).map((c) => s(c))) })),
      series: arr(o.series).map((t) => ({ title: s(rec(t).title), unit: s(rec(t).unit) || undefined, points: arr(rec(t).points).map((p) => ({ x: s(rec(p).x), y: Number(rec(p).y) })).filter((p) => Number.isFinite(p.y)) })),
    };
  });
}
export function codeFiles(d: DeliverableView): { files: CodeFile[]; summary?: string | undefined } {
  const o = rec(d.viewData);
  return {
    summary: s(o.summary) || undefined,
    files: arr(o.files).map((f) => { const r = rec(f); const st = s(r.status); return { path: s(r.path, 'file'), language: s(r.language) || undefined, status: (['added', 'modified', 'deleted'].includes(st) ? st : undefined) as 'added' | undefined, diff: s(r.diff) || undefined, content: s(r.content) || undefined }; }),
  };
}

export function DeliverableBody({ d, title, meta, outlineOpen, onSvg, onDownloadScreen }: {
  d: DeliverableView; title: string; meta?: string | undefined; outlineOpen: boolean;
  onSvg?: (svg: string | null) => void; onDownloadScreen: (s: Screen) => void;
}) {
  if (d.state !== 'ready') return <Empty d={d} />;
  if (d.truncated) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p role="note" className="shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">Rebuilt from a shortened record of an earlier run: parts may be missing. New runs store the full output.</p>
        <div className="min-h-0 flex-1"><DeliverableBody d={{ ...d, truncated: false }} title={title} meta={meta} outlineOpen={outlineOpen} onSvg={onSvg} onDownloadScreen={onDownloadScreen} /></div>
      </div>
    );
  }
  const content = d.content ?? '';
  switch (viewOf(d)) {
    case 'diagram': return content ? <DiagramView code={content} caption={s(rec(d.viewData).caption) || undefined} onSvg={onSvg} /> : <Empty d={d} />;
    case 'canvas': {
      const pages = canvasPages(d);
      if (!pages.length && d.format === 'html' && content) return <CanvasView pages={[{ name: title, screens: [{ id: d.kind, name: title, html: content }] }]} playHtml={content} onDownloadScreen={onDownloadScreen} />;
      return pages.length ? <CanvasView pages={pages} playHtml={d.format === 'html' && content ? content : null} onDownloadScreen={onDownloadScreen} /> : <Empty d={d} />;
    }
    case 'design_system': {
      const sections = dsSections(d);
      return sections.length ? <DesignSystemView sections={sections} title={title} /> : <DocumentView markdown={content} title={title} meta={meta} outlineOpen={outlineOpen} />;
    }
    case 'dashboard': {
      const tabs = dashTabs(d);
      return tabs.length ? <DashboardView tabs={tabs} title={title} meta={meta} /> : <DocumentView markdown={content} title={title} meta={meta} outlineOpen={outlineOpen} />;
    }
    case 'code': { const c = codeFiles(d); return <CodeView files={c.files} summary={c.summary ?? (content || undefined)} />; }
    case 'html': return <CanvasView pages={[{ name: title, screens: [{ id: d.kind, name: title, html: content }] }]} playHtml={content} onDownloadScreen={onDownloadScreen} />;
    case 'json': return <pre className="scroll-thin h-full overflow-auto p-5 font-mono text-xs whitespace-pre-wrap">{pretty(content)}</pre>;
    default: return <DocumentView markdown={content} title={title} meta={meta} outlineOpen={outlineOpen} />;
  }
}

function Empty({ d }: { d: DeliverableView }) {
  const label = STATE_LABEL[d.state as DeliverableState] ?? d.state;
  return (
    <div className="flex h-full min-h-48 flex-col items-center justify-center gap-2 px-6 text-center">
      <FileText className="size-8 text-zinc-300 dark:text-zinc-600" aria-hidden />
      <p className="text-sm font-medium">{label}</p>
      <p className="muted max-w-sm text-xs">{d.reason ?? (d.state === 'pending' ? 'This step has not run yet for this work item.' : 'No record was produced.')}</p>
    </div>
  );
}

function pretty(x: string): string {
  try { return JSON.stringify(JSON.parse(x), null, 2); } catch { return x; }
}
