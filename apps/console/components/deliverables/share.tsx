'use client';
/**
 * Share / Export popover for a deliverable (Claude-artifact style). Share: the console link to this record (always the
 * latest version, visible to people with access to the project), copy the content. Export: the formats that fit the
 * deliverable's view — Word (.docx), PDF (print), Markdown, HTML, SVG / PNG / Mermaid, screens, CSV, patch, JSON — and a
 * ZIP of every record of the work item.
 */
import { Check, ChevronRight, Copy, Download, FileArchive, FileCode2, FileImage, FileJson, FileText, Link2, Printer, Share, Sheet, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { deliverablesZip, documentHtml, markdownToDocx, type ExportRecord } from '@/lib/deliverable-export';
import { downloadName } from '@/lib/deliverables';

export interface ShareTarget {
  workItemId: string; kind: string; title: string; view: string; format: string; content: string; version?: number | null | undefined;
  /** canvas screens, dashboard tables, code files */
  screens?: Array<{ id: string; name: string; html: string }> | undefined;
  tables?: Array<{ title: string; columns: string[]; rows: string[][] }> | undefined;
  files?: Array<{ path: string; diff?: string | undefined; content?: string | undefined }> | undefined;
  /** rendered diagram (SVG markup) when available */
  svg?: string | null | undefined;
  meta?: string | undefined;
}

export function SharePopover({ target, all, onClose }: { target: ShareTarget; all: () => { title: string; records: ExportRecord[] }; onClose: () => void }) {
  const [tab, setTab] = useState<'share' | 'export'>('share');
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const c = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    window.addEventListener('keydown', k);
    const t = setTimeout(() => window.addEventListener('mousedown', c), 0);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('mousedown', c); clearTimeout(t); };
  }, [onClose]);

  const link = typeof window !== 'undefined' ? `${window.location.origin}/work/${encodeURIComponent(target.workItemId)}/deliverables?kind=${encodeURIComponent(target.kind)}` : '';
  const flash = (id: string) => { setDone(id); setTimeout(() => setDone((d) => (d === id ? null : d)), 1_800); };
  const copy = async (id: string, text: string) => {
    try { await navigator.clipboard.writeText(text); flash(id); } catch { setError('The browser blocked clipboard access.'); }
  };
  const run = async (id: string, fn: () => Promise<void> | void) => {
    setBusy(id); setError(null);
    try { await fn(); flash(id); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(null); }
  };
  const base = downloadName(target.workItemId, target.kind, 'markdown', target.version).replace(/\.md$/, '');

  const exports: Array<{ id: string; icon: ReactNode; label: string; hint: string; fn: () => Promise<void> | void }> = [];
  const md = target.format === 'markdown' ? target.content : null;
  if (target.view === 'document' || target.view === 'dashboard' || target.view === 'design_system') {
    const text = md ?? target.content;
    exports.push(
      { id: 'docx', icon: <FileText className="size-5 text-sky-600" aria-hidden />, label: 'Word', hint: 'Editable .docx document', fn: async () => save(`${base}.docx`, await markdownToDocx(target.title, text)) },
      { id: 'pdf', icon: <Printer className="size-5 text-red-600" aria-hidden />, label: 'PDF', hint: 'Print or save as PDF', fn: () => printHtml(documentHtml(target.title, text, target.meta)) },
      { id: 'md', icon: <FileText className="size-5 text-zinc-600 dark:text-zinc-300" aria-hidden />, label: 'Markdown', hint: 'Plain-text .md file', fn: () => save(`${base}.md`, new Blob([text], { type: 'text/markdown;charset=utf-8' })) },
      { id: 'html', icon: <FileCode2 className="size-5 text-orange-600" aria-hidden />, label: 'HTML', hint: 'Standalone web page', fn: () => save(`${base}.html`, new Blob([documentHtml(target.title, text, target.meta)], { type: 'text/html;charset=utf-8' })) },
    );
  }
  if (target.view === 'dashboard' && target.tables?.length) {
    exports.push({ id: 'csv', icon: <Sheet className="size-5 text-emerald-600" aria-hidden />, label: 'CSV', hint: `${target.tables.length} table${target.tables.length === 1 ? '' : 's'} as .csv`, fn: () => save(`${base}.csv`, new Blob([tablesCsv(target.tables!)], { type: 'text/csv;charset=utf-8' })) });
  }
  if (target.view === 'diagram') {
    exports.push(
      { id: 'svg', icon: <FileImage className="size-5 text-violet-600" aria-hidden />, label: 'SVG', hint: 'Vector image', fn: () => { if (!target.svg) throw new Error('The diagram is still drawing.'); save(`${base}.svg`, new Blob([target.svg], { type: 'image/svg+xml' })); } },
      { id: 'png', icon: <FileImage className="size-5 text-emerald-600" aria-hidden />, label: 'PNG', hint: 'Image for slides and docs', fn: async () => { if (!target.svg) throw new Error('The diagram is still drawing.'); save(`${base}.png`, await svgToPng(target.svg)); } },
      { id: 'mmd', icon: <FileCode2 className="size-5 text-zinc-600 dark:text-zinc-300" aria-hidden />, label: 'Mermaid', hint: 'Diagram source (.mmd)', fn: () => save(`${base}.mmd`, new Blob([target.content], { type: 'text/plain;charset=utf-8' })) },
      { id: 'md', icon: <FileText className="size-5 text-zinc-600 dark:text-zinc-300" aria-hidden />, label: 'Markdown', hint: 'Mermaid block for GitHub / docs', fn: () => save(`${base}.md`, new Blob([`# ${target.title}\n\n\`\`\`mermaid\n${target.content}\n\`\`\`\n`], { type: 'text/markdown;charset=utf-8' })) },
    );
  }
  if (target.view === 'canvas') {
    if (target.format === 'html') exports.push({ id: 'proto', icon: <FileCode2 className="size-5 text-orange-600" aria-hidden />, label: 'HTML', hint: 'Clickable page with every screen', fn: () => save(`${base}.html`, new Blob([target.content], { type: 'text/html;charset=utf-8' })) });
    if (target.screens?.length) {
      exports.push({ id: 'screens', icon: <FileArchive className="size-5 text-amber-600" aria-hidden />, label: 'Screens', hint: `${target.screens.length} HTML screens (.zip)`, fn: async () => {
        const { default: JSZip } = await import('jszip');
        const zip = new JSZip();
        target.screens!.forEach((s, i) => zip.file(`${String(i + 1).padStart(2, '0')}-${s.name.replace(/[^\p{L}\p{N}._-]+/gu, '-')}.html`, s.html));
        save(`${base}-screens.zip`, await zip.generateAsync({ type: 'blob' }));
      } });
    }
  }
  if (target.view === 'code' && target.files?.length) {
    exports.push(
      { id: 'patch', icon: <FileCode2 className="size-5 text-zinc-600 dark:text-zinc-300" aria-hidden />, label: 'Patch', hint: 'Unified diff (.patch)', fn: () => save(`${base}.patch`, new Blob([target.files!.map((f) => f.diff ?? '').filter(Boolean).join('\n')], { type: 'text/x-diff;charset=utf-8' })) },
      { id: 'files', icon: <FileArchive className="size-5 text-amber-600" aria-hidden />, label: 'Files', hint: 'Every file (.zip)', fn: async () => {
        const { default: JSZip } = await import('jszip');
        const zip = new JSZip();
        for (const f of target.files!) zip.file(zipPath(f.path), f.content ?? f.diff ?? '');
        save(`${base}-files.zip`, await zip.generateAsync({ type: 'blob' }));
      } },
    );
  }
  if (!exports.some((e) => e.id === 'md') && target.format === 'markdown') {
    exports.push({ id: 'md', icon: <FileText className="size-5 text-zinc-600 dark:text-zinc-300" aria-hidden />, label: 'Markdown', hint: 'Plain-text .md file', fn: () => save(`${base}.md`, new Blob([target.content], { type: 'text/markdown;charset=utf-8' })) });
  }
  exports.push({ id: 'json', icon: <FileJson className="size-5 text-zinc-500" aria-hidden />, label: 'Source', hint: `As produced (${target.format})`, fn: () => save(downloadName(target.workItemId, target.kind, target.format, target.version), new Blob([target.content], { type: 'text/plain;charset=utf-8' })) });

  return (
    <div ref={ref} role="dialog" aria-label={`Share ${target.title}`} className="absolute top-full right-0 z-40 mt-2 w-[380px] max-w-[calc(100vw-2rem)] rounded-2xl border border-line bg-canvas p-4 text-sm shadow-[0_12px_40px_rgb(0_0_0/0.14)] dark:border-line-dark dark:bg-canvas-dark">
      <div className="mb-3 flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate font-medium">{target.title}</p>
        <button type="button" className="btn-ghost !p-1" onClick={onClose} aria-label="Close"><X className="size-4" aria-hidden /></button>
      </div>
      <div role="tablist" className="mb-3 grid grid-cols-2 rounded-[10px] bg-bubble p-0.5 dark:bg-bubble-dark">
        {(['share', 'export'] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
            className={`rounded-lg py-1.5 text-[13px] ${tab === k ? 'bg-canvas font-medium shadow-card dark:bg-canvas-dark' : 'text-zinc-500 dark:text-zinc-400'}`}>{k === 'share' ? 'Share' : 'Export'}</button>
        ))}
      </div>
      {tab === 'share' ? (
        <div className="space-y-3">
          <div className="rounded-xl bg-bubble p-3.5 dark:bg-bubble-dark">
            <p className="flex items-center gap-2 font-medium"><Share className="size-4" aria-hidden />Sending this to someone?</p>
            <p className="muted mt-1 text-xs">Unlike a file, a link always shows the latest version of this record. People with access to the project in the console can open it.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" className="btn" onClick={() => void copy('link', link)}>{done === 'link' ? <Check className="size-4" aria-hidden /> : <Link2 className="size-4" aria-hidden />}{done === 'link' ? 'Link copied' : 'Copy link'}</button>
              <button type="button" className="btn-secondary" onClick={() => void copy('content', target.content)}>{done === 'content' ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}{done === 'content' ? 'Copied' : 'Copy content'}</button>
            </div>
          </div>
          <a href={link} target="_blank" rel="noopener" className="flex items-center gap-2 rounded-lg px-2 py-2 text-inherit no-underline hover:bg-hover hover:no-underline dark:hover:bg-hover-dark">
            <span className="flex-1">Open in a new tab</span><ChevronRight className="size-4 text-zinc-400" aria-hidden />
          </a>
        </div>
      ) : (
        <ul className="-mx-1 space-y-0.5">
          {exports.map((e) => (
            <li key={e.id}>
              <button type="button" disabled={busy !== null} onClick={() => void run(e.id, e.fn)} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-hover disabled:opacity-60 dark:hover:bg-hover-dark">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas dark:border-line-dark dark:bg-canvas-dark">{e.icon}</span>
                <span className="min-w-0 flex-1"><span className="block font-medium">{e.label}</span><span className="muted block text-xs">{e.hint}</span></span>
                {done === e.id ? <Check className="size-4 text-emerald-600" aria-hidden /> : <Download className="size-4 text-zinc-400" aria-hidden />}
              </button>
            </li>
          ))}
          <li className="mt-1 border-t border-line pt-1 dark:border-line-dark">
            <button type="button" disabled={busy !== null} onClick={() => void run('all', async () => { const a = all(); save(`${target.workItemId}-deliverables.zip`, await deliverablesZip(target.workItemId, a.title, a.records)); })}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-hover disabled:opacity-60 dark:hover:bg-hover-dark">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line dark:border-line-dark"><FileArchive className="size-5 text-amber-600" aria-hidden /></span>
              <span className="min-w-0 flex-1"><span className="block font-medium">All deliverables</span><span className="muted block text-xs">Every ready record of this work item, by step (.zip)</span></span>
              {done === 'all' ? <Check className="size-4 text-emerald-600" aria-hidden /> : <Download className="size-4 text-zinc-400" aria-hidden />}
            </button>
          </li>
        </ul>
      )}
      {error ? <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">{error}</p> : null}
    </div>
  );
}

function save(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

/** Print through a new window (the browser's "Save as PDF"); the document carries no script. */
function printHtml(html: string) {
  const w = window.open('', '_blank');
  if (!w) throw new Error('The browser blocked the print window: allow pop-ups for the console.');
  w.document.open(); w.document.write(html); w.document.close();
  w.focus();
  setTimeout(() => w.print(), 250);
}

/** A zip entry path inside the archive: no leading slash, no `.` / `..` segments, no drive-letter or reserved characters. */
export function zipPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter((x) => x && x !== '.' && x !== '..').map((x) => x.replace(/[:*?"<>|]/g, '_'));
  return parts.join('/') || 'file';
}

export function tablesCsv(tables: Array<{ title: string; columns: string[]; rows: string[][] }>): string {
  // agent-authored text: a leading = + - @ (or tab / CR) would run as a formula in Excel / Sheets
  const cell = (raw: string) => { const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return tables.map((t) => [cell(t.title), t.columns.map(cell).join(','), ...t.rows.map((r) => r.map(cell).join(','))].join('\n')).join('\n\n');
}

async function svgToPng(svg: string, scale = 2): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('The diagram could not be converted to an image.')); img.src = url; });
    const w = img.naturalWidth || 1200; const h = img.naturalHeight || 800;
    const c = document.createElement('canvas');
    c.width = w * scale; c.height = h * scale;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.scale(scale, scale); ctx.drawImage(img, 0, 0, w, h);
    return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG export failed.'))), 'image/png'));
  } finally { URL.revokeObjectURL(url); }
}

