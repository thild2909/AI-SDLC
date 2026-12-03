'use client';
/**
 * Per-type previews of SDLC deliverables (Claude-artifact style): document (outline + editorial page), diagram
 * (Mermaid, zoom), canvas (screens on a zoomable board, Play), design system (section nav + tokens), dashboard (tabs,
 * KPI tiles, tables, line charts) and code (file list + diff). Agent text is rendered as React text; HTML screens run in
 * sandboxed frames without scripts; style values from agents are applied only when they match a strict pattern.
 */
import {
  Box, ChevronDown, ChevronLeft, ChevronRight, Component, FileCode2, Grid2x2, ImageIcon, LayoutTemplate, List, Minus, MoveHorizontal, Palette, Play, Plus,
  RectangleHorizontal, Square, SquareDashed, Type, X,
} from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Markdown } from '@/components/markdown';
import { sectionsOf } from '@/lib/deliverable-export';
import { ResizeHandle, usePanelWidth } from '@/components/resize-handle';

// ====================================================================== document
export function DocumentView({ markdown, title, meta, outlineOpen }: { markdown: string; title: string; meta?: string | undefined; outlineOpen: boolean }) {
  const sections = useMemo(() => sectionsOf(markdown), [markdown]);
  const ref = useRef<HTMLDivElement>(null);
  const firstIsTitle = sections[0]?.level === 1;
  const go = (id: string) => ref.current?.querySelector(`#${CSS.escape(`doc-${id}`)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const outline = sections.filter((s) => s.heading && !(firstIsTitle && s === sections[0]));
  return (
    <div className="flex h-full min-h-0">
      {outlineOpen && outline.length ? (
        <nav aria-label="Outline" className="scroll-thin hidden w-56 shrink-0 overflow-y-auto border-r border-line px-3 py-5 text-[13px] lg:block dark:border-line-dark">
          <ul className="space-y-0.5">
            {outline.map((s) => (
              <li key={s.id}><button type="button" onClick={() => go(s.id!)} className={`w-full truncate rounded-md px-2 py-1 text-left text-zinc-600 hover:bg-hover hover:text-ink dark:text-zinc-300 dark:hover:bg-hover-dark ${s.level === 3 ? 'pl-5' : ''}`}>{s.heading}</button></li>
            ))}
          </ul>
        </nav>
      ) : null}
      <div ref={ref} className="scroll-thin min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[46rem] px-6 py-10 sm:px-10">
          <h1 className="text-display-sm font-semibold tracking-tight text-balance">{firstIsTitle ? sections[0]!.heading : title}</h1>
          {meta ? <p className="mt-3 inline-flex rounded-md bg-bubble px-2 py-0.5 text-xs text-zinc-600 dark:bg-bubble-dark dark:text-zinc-300">{meta}</p> : null}
          <div className="prose-reading mt-6">
            {sections.map((s, i) => {
              const H = (s.level === 1 ? 'h2' : s.level === 2 ? 'h2' : 'h3') as 'h2' | 'h3';
              return (
                <section key={`${s.id ?? 'lead'}-${i}`} id={s.id ? `doc-${s.id}` : undefined} className="scroll-mt-4">
                  {s.heading && !(firstIsTitle && i === 0) ? <H className={s.level === 3 ? 'mt-6 text-[18px]' : 'mt-9 text-[24px]'}>{s.heading}</H> : null}
                  {s.body ? <Markdown text={s.body} /> : null}
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// ====================================================================== diagram
/**
 * Mermaid emits `width="100%"` + `max-width`, which collapses inside a shrink-to-fit box (the diagram drew tiny). Give
 * the SVG its natural size from the viewBox so 100% means 1:1, and the canvas below can pan / zoom it.
 */
function sizeSvg(svg: string): { svg: string; w: number; h: number } {
  try {
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const el = doc.documentElement;
    const vb = (el.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
    const w = vb[2] ?? NaN, h = vb[3] ?? NaN;
    if (!(w > 0 && h > 0)) return { svg, w: 800, h: 600 };
    el.setAttribute('width', String(w));
    el.setAttribute('height', String(h));
    el.style.removeProperty('max-width');
    return { svg: new XMLSerializer().serializeToString(el), w, h };
  } catch {
    return { svg, w: 800, h: 600 };
  }
}

export function DiagramView({ code, caption, onSvg }: { code: string; caption?: string | undefined; onSvg?: (svg: string | null) => void }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [out, setOut] = useState<{ svg: string; w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setOut(null); setError(null); onSvg?.(null);
    void (async () => {
      try {
        const mermaid = (await import('mermaid')).default;
        const dark = document.documentElement.classList.contains('dark');
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'neutral', fontFamily: 'inherit', flowchart: { htmlLabels: false } }); // plain SVG text: PNG export needs an untainted canvas
        const r = await mermaid.render(`mmd${id}${Date.now().toString(36)}`, code);
        if (!cancelled) { const sized = sizeSvg(r.svg); setOut(sized); onSvg?.(sized.svg); }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, id]);
  const CARD_PAD = 24;
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {error ? (
        <div className="scroll-thin min-h-0 flex-1 overflow-auto p-8">
          <div className="mx-auto max-w-2xl space-y-2">
            <p className="text-xs text-amber-700 dark:text-amber-300">The diagram could not be drawn ({error.slice(0, 200)}). Its source:</p>
            <pre className="overflow-auto rounded-lg border border-line bg-canvas p-3 font-mono text-xs dark:border-line-dark dark:bg-canvas-dark">{code}</pre>
          </div>
        </div>
      ) : !out ? <p className="muted p-8 text-xs">Drawing diagram…</p> : (
        <PanZoom key={out.svg.length} w={out.w + CARD_PAD * 2} h={out.h + CARD_PAD * 2}>
          {/* mermaid's own output under securityLevel 'strict' (DOMPurify-sanitised SVG) */}
          <div className="size-full rounded-2xl border border-line bg-canvas shadow-card dark:border-line-dark dark:bg-canvas-dark [&_svg]:block" style={{ padding: CARD_PAD }}
            dangerouslySetInnerHTML={{ __html: out.svg }} />
        </PanZoom>
      )}
      {caption ? <p className="muted border-t border-line px-4 py-2 text-xs dark:border-line-dark">{caption}</p> : null}
    </div>
  );
}

const MIN_ZOOM = 0.1, MAX_ZOOM = 4;
const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

/**
 * Infinite-canvas viewer (Claude-artifact style): drag to pan, wheel / trackpad to scroll, Ctrl/⌘ + wheel or pinch to
 * zoom at the cursor, keyboard + − 0 (fit) 1 (100%). Opens readable: fit to the view, but never below 50% — a large
 * diagram starts at 50% from its top-left corner instead of shrinking to an unreadable thumbnail.
 */
function PanZoom({ w, h, children }: { w: number; h: number; children: ReactNode }) {
  const vp = useRef<HTMLDivElement>(null);
  const [t, setT] = useState({ x: 0, y: 0, k: 1 });
  const tRef = useRef(t);
  tRef.current = t;
  const [dragging, setDragging] = useState(false);
  const PAD = 32;

  const fit = (mode: 'open' | 'fit') => {
    const el = vp.current;
    if (!el) return;
    const W = el.clientWidth, H = el.clientHeight;
    const f = Math.min((W - PAD * 2) / w, (H - PAD * 2) / h);
    if (mode === 'open' && f < 0.5) { setT({ x: PAD, y: PAD, k: 0.5 }); return; }
    const k = mode === 'open' ? Math.min(f, 1) : clampZoom(f);
    setT({ x: (W - w * k) / 2, y: Math.max(PAD, (H - h * k) / 2), k });
  };
  const zoomAt = (k: number, cx?: number, cy?: number) => {
    const el = vp.current;
    const cur = tRef.current;
    const nk = clampZoom(k);
    const px = cx ?? (el ? el.clientWidth / 2 : 0), py = cy ?? (el ? el.clientHeight / 2 : 0);
    setT({ k: nk, x: px - (px - cur.x) * (nk / cur.k), y: py - (py - cur.y) * (nk / cur.k) });
  };

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { fit('open'); }, [w, h]);

  // wheel must be non-passive to stop the page from scrolling / the browser from zooming
  useEffect(() => {
    const el = vp.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const cur = tRef.current;
      if (e.ctrlKey || e.metaKey) {
        const r = el.getBoundingClientRect();
        zoomAt(cur.k * Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top);
      } else {
        setT({ ...cur, x: cur.x - (e.shiftKey ? e.deltaY : e.deltaX), y: cur.y - (e.shiftKey ? 0 : e.deltaY) });
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const drag = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={vp} tabIndex={0} role="application" aria-label="Diagram canvas. Drag or scroll to move, Ctrl and scroll to zoom, plus and minus keys to zoom, 0 to fit."
        className={`absolute inset-0 touch-none overflow-hidden bg-[radial-gradient(circle,rgb(0_0_0/0.07)_1px,transparent_1px)] [background-size:16px_16px] outline-none select-none dark:bg-[radial-gradient(circle,rgb(255_255_255/0.06)_1px,transparent_1px)] ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        style={{ backgroundPosition: `${t.x}px ${t.y}px` }}
        onPointerDown={(e) => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, tx: t.x, ty: t.y }; setDragging(true); }}
        onPointerMove={(e) => { const d = drag.current; if (d) setT((c) => ({ ...c, x: d.tx + e.clientX - d.x, y: d.ty + e.clientY - d.y })); }}
        onPointerUp={() => { drag.current = null; setDragging(false); }}
        onPointerCancel={() => { drag.current = null; setDragging(false); }}
        onKeyDown={(e) => {
          if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(t.k * 1.25); }
          else if (e.key === '-') { e.preventDefault(); zoomAt(t.k / 1.25); }
          else if (e.key === '0') { e.preventDefault(); fit('fit'); }
          else if (e.key === '1') { e.preventDefault(); zoomAt(1); }
          else if (e.key.startsWith('Arrow')) {
            e.preventDefault();
            const step = 60;
            setT((c) => ({ ...c, x: c.x + (e.key === 'ArrowLeft' ? step : e.key === 'ArrowRight' ? -step : 0), y: c.y + (e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0) }));
          }
        }}>
        <div className="absolute top-0 left-0 origin-top-left will-change-transform" style={{ width: w, height: h, transform: `translate(${t.x}px, ${t.y}px) scale(${t.k})` }}>
          {children}
        </div>
      </div>
      <CanvasZoom zoom={t.k} onZoom={(k) => zoomAt(k)} onFit={() => fit('fit')} className="absolute top-3 right-3" />
    </div>
  );
}

/** Zoom pill: − / percentage (menu: fit, 50, 100, 200 %) / +. */
function CanvasZoom({ zoom, onZoom, onFit, className = '' }: { zoom: number; onZoom: (k: number) => void; onFit: () => void; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const c = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', c); window.addEventListener('keydown', k);
    return () => { window.removeEventListener('mousedown', c); window.removeEventListener('keydown', k); };
  }, [open]);
  const pick = (f: () => void) => { f(); setOpen(false); };
  return (
    <div ref={ref} className={`z-10 ${className}`}>
      <div className="flex items-center gap-0.5 rounded-xl border border-line bg-canvas p-1 text-sm shadow-menu dark:border-line-dark dark:bg-canvas-dark">
        <button type="button" className="btn-ghost !size-7 !p-0" disabled={zoom <= MIN_ZOOM + 1e-6} onClick={() => onZoom(zoom / 1.25)} aria-label="Zoom out"><Minus className="size-3.5" aria-hidden /></button>
        <button type="button" className="btn-ghost h-7 min-w-14 !px-1.5 tabular-nums" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} aria-label={`Zoom ${Math.round(zoom * 100)}%, change`}>
          {Math.round(zoom * 100)}%<ChevronDown className="size-3 text-zinc-400" aria-hidden />
        </button>
        <button type="button" className="btn-ghost !size-7 !p-0" disabled={zoom >= MAX_ZOOM - 1e-6} onClick={() => onZoom(zoom * 1.25)} aria-label="Zoom in"><Plus className="size-3.5" aria-hidden /></button>
      </div>
      {open ? (
        <div role="menu" className="absolute right-0 mt-1 w-40 rounded-xl border border-line bg-canvas p-1 text-sm shadow-menu dark:border-line-dark dark:bg-canvas-dark">
          <button type="button" role="menuitem" className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover dark:hover:bg-hover-dark" onClick={() => pick(onFit)}>Fit to screen<span className="kbd">0</span></button>
          {[0.5, 1, 2].map((k) => (
            <button key={k} type="button" role="menuitem" className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-hover dark:hover:bg-hover-dark" onClick={() => pick(() => onZoom(k))}>
              {k * 100}%{k === 1 ? <span className="kbd">1</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ZoomControl({ zoom, onZoom, className = '', steps = [0.25, 0.3, 0.5, 0.75, 1, 1.25, 1.5, 2] }: { zoom: number; onZoom: (z: number) => void; className?: string; steps?: number[] }) {
  const i = steps.findIndex((s) => s >= zoom - 1e-6);
  return (
    <div className={`flex items-center gap-0.5 rounded-xl border border-line bg-canvas p-0.5 text-xs shadow-card dark:border-line-dark dark:bg-canvas-dark ${className}`}>
      <button type="button" className="btn-ghost !p-1" disabled={i <= 0} onClick={() => onZoom(steps[Math.max(0, i - 1)]!)} aria-label="Zoom out"><Minus className="size-3.5" aria-hidden /></button>
      <span className="w-11 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
      <button type="button" className="btn-ghost !p-1" disabled={i >= steps.length - 1} onClick={() => onZoom(steps[Math.min(steps.length - 1, i + 1)]!)} aria-label="Zoom in"><Plus className="size-3.5" aria-hidden /></button>
    </div>
  );
}

// ====================================================================== canvas
export interface Screen { id: string; name: string; group?: string | undefined; width?: number | undefined; height?: number | undefined; html: string }
export interface CanvasPage { name: string; screens: Screen[] }

export function CanvasView({ pages, playHtml, onDownloadScreen }: { pages: CanvasPage[]; playHtml?: string | null | undefined; onDownloadScreen: (s: Screen) => void }) {
  const [page, setPage] = useState(0);
  const [layout, setLayout] = useState<'grid' | 'single'>('grid');
  const [zoom, setZoom] = useState(0.3);
  const [focus, setFocus] = useState(0);
  const [playing, setPlaying] = useState<string | null>(null);
  const p = pages[Math.min(page, pages.length - 1)];
  const screens = p?.screens ?? [];
  const groups = useMemo(() => {
    const m = new Map<string, Screen[]>();
    for (const s of screens) { const g = s.group ?? ''; m.set(g, [...(m.get(g) ?? []), s]); }
    return [...m.entries()];
  }, [screens]);
  if (!p) return <p className="muted p-6 text-sm">No screens.</p>;
  const one = screens[Math.min(focus, screens.length - 1)];
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-1.5 text-[13px] dark:border-line-dark">
        {pages.length > 1 ? (
          <select value={page} onChange={(e) => { setPage(Number(e.target.value)); setFocus(0); }} className="rounded-lg border border-line bg-canvas px-2 py-1 dark:border-line-dark dark:bg-canvas-dark" aria-label="Page">
            {pages.map((x, i) => <option key={i} value={i}>{x.name}</option>)}
          </select>
        ) : <span className="font-medium">{p.name}</span>}
        <div className="flex rounded-lg border border-line p-0.5 dark:border-line-dark" role="group" aria-label="Layout">
          <button type="button" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')} className={`rounded-md p-1 ${layout === 'grid' ? 'bg-bubble dark:bg-bubble-dark' : ''}`} title="All screens"><Grid2x2 className="size-4" aria-hidden /></button>
          <button type="button" aria-pressed={layout === 'single'} onClick={() => setLayout('single')} className={`rounded-md p-1 ${layout === 'single' ? 'bg-bubble dark:bg-bubble-dark' : ''}`} title="One screen"><Square className="size-4" aria-hidden /></button>
        </div>
        <span className="muted text-xs">{screens.length} screen{screens.length === 1 ? '' : 's'}</span>
        <span className="flex-1" />
        {playHtml ? <button type="button" className="btn-secondary !py-1 text-xs" onClick={() => setPlaying(playHtml)}><Play className="size-3.5" aria-hidden />Play prototype</button> : null}
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-auto bg-zinc-100/70 p-6 dark:bg-black/20">
        {layout === 'grid' ? groups.map(([g, list]) => (
          <div key={g || '_'} className="mb-8">
            {g ? <h3 className="mb-4 text-[22px] font-semibold">{g}</h3> : null}
            <div className="flex flex-wrap gap-6">
              {list.map((s) => <ScreenCard key={s.id} s={s} zoom={zoom} onPlay={() => setPlaying(s.html)} onDownload={() => onDownloadScreen(s)} onOpen={() => { setFocus(screens.indexOf(s)); setLayout('single'); }} />)}
            </div>
          </div>
        )) : one ? (
          <div className="flex flex-col items-center gap-3">
            <div className="flex items-center gap-2 text-sm">
              <button type="button" className="btn-ghost" disabled={focus <= 0} onClick={() => setFocus((f) => f - 1)} aria-label="Previous screen"><ChevronLeft className="size-4" aria-hidden /></button>
              <span className="font-medium">{one.name}</span><span className="muted text-xs">{focus + 1}/{screens.length}</span>
              <button type="button" className="btn-ghost" disabled={focus >= screens.length - 1} onClick={() => setFocus((f) => f + 1)} aria-label="Next screen"><ChevronRight className="size-4" aria-hidden /></button>
            </div>
            <ScreenCard s={one} zoom={Math.max(zoom, 0.6)} onPlay={() => setPlaying(one.html)} onDownload={() => onDownloadScreen(one)} />
          </div>
        ) : null}
      </div>
      <ZoomControl zoom={zoom} onZoom={setZoom} className="absolute right-4 bottom-4" />
      {playing ? <PlayOverlay html={playing} onClose={() => setPlaying(null)} /> : null}
    </div>
  );
}

function ScreenCard({ s, zoom, onPlay, onDownload, onOpen }: { s: Screen; zoom: number; onPlay: () => void; onDownload: () => void; onOpen?: () => void }) {
  const w = clampDim(s.width, 1280); const h = clampDim(s.height, 800);
  return (
    <figure className="m-0">
      <figcaption className="mb-1.5 flex items-center gap-2 text-[13px] text-zinc-600 dark:text-zinc-300" style={{ width: w * zoom }}>
        <button type="button" onClick={onOpen} className="min-w-0 flex-1 truncate text-left hover:text-ink dark:hover:text-white" disabled={!onOpen}>{s.name}</button>
        <button type="button" className="btn-ghost !p-1" onClick={onDownload} title="Download screen (HTML)" aria-label={`Download ${s.name}`}><FileCode2 className="size-3.5" aria-hidden /></button>
        <button type="button" onClick={onPlay} className="inline-flex items-center gap-1 rounded-md border border-line px-1.5 py-0.5 text-[11px] hover:bg-hover dark:border-line-dark dark:hover:bg-hover-dark" aria-label={`Play ${s.name}`}><Play className="size-3" aria-hidden />PLAY</button>
      </figcaption>
      <div className="overflow-hidden rounded-md bg-white shadow-card ring-1 ring-line dark:ring-line-dark" style={{ width: w * zoom, height: h * zoom }}>
        <iframe title={s.name} sandbox="" srcDoc={s.html} tabIndex={-1} className="pointer-events-none origin-top-left border-0 bg-white" style={{ width: w, height: h, transform: `scale(${zoom})` }} />
      </div>
    </figure>
  );
}

const clampDim = (v: number | undefined, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, 240), 2560) : d);

function PlayOverlay({ html, onClose }: { html: string; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label="Prototype" className="fixed inset-0 z-50 flex flex-col bg-black/70 p-4 backdrop-blur-sm">
      <div className="mb-2 flex items-center justify-between text-sm text-white">
        <span className="inline-flex items-center gap-1.5"><Play className="size-4" aria-hidden />Prototype · click through the screens</span>
        <button type="button" onClick={onClose} className="rounded-lg p-1.5 hover:bg-white/10" aria-label="Close prototype"><X className="size-5" aria-hidden /></button>
      </div>
      {/* the prototype navigates with in-page anchors + :target, so no script is needed in the sandbox */}
      <iframe title="Prototype" sandbox="" srcDoc={html} className="min-h-0 flex-1 rounded-xl border-0 bg-white" />
    </div>
  );
}

// ====================================================================== design system
export interface Token { name: string; value: string; description?: string | undefined }
export interface DsSection { key: string; title: string; markdown?: string | undefined; tokens?: Token[] | undefined }

const DS_ICON: Record<string, typeof Palette> = {
  overview: LayoutTemplate, colors: Palette, typography: Type, spacing: MoveHorizontal, radius: SquareDashed, shadows: Box, components: Component, assets: ImageIcon,
};
const COLOR_RE = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]+\)|hsla?\([\d\s.,%/deg]+\)|oklch\([\d\s.,%/]+\))$/i;
const LENGTH_RE = /^\d+(\.\d+)?(px|rem|em)$/;
const SHADOW_RE = /^[-\d\s.,%a-z()#]+$/i;
const FONT_RE = /^[\p{L}\p{N}\s,'"-]+$/u;

export function DesignSystemView({ sections, title }: { sections: DsSection[]; title: string }) {
  const [key, setKey] = useState(sections[0]?.key ?? 'overview');
  const s = sections.find((x) => x.key === key) ?? sections[0];
  return (
    <div className="flex h-full min-h-0">
      <nav aria-label="Design system" className="scroll-thin w-52 shrink-0 overflow-y-auto border-r border-line p-2 text-[13px] dark:border-line-dark">
        <ul className="space-y-0.5">
          {sections.map((x) => {
            const Icon = DS_ICON[x.key] ?? List;
            return (
              <li key={x.key}>
                <button type="button" onClick={() => setKey(x.key)} aria-current={x.key === s?.key ? 'true' : undefined}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left ${x.key === s?.key ? 'bg-bubble font-medium text-ink dark:bg-bubble-dark dark:text-white' : 'text-zinc-600 hover:bg-hover dark:text-zinc-300 dark:hover:bg-hover-dark'}`}>
                  <Icon className="size-4 shrink-0" aria-hidden />{x.title}{x.tokens?.length ? <span className="count ml-auto">{x.tokens.length}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="scroll-thin min-w-0 flex-1 overflow-y-auto">
        {s?.key === 'overview' ? (
          <div className="flex h-40 items-end bg-gradient-to-br from-zinc-800 to-zinc-950 px-8 pb-6 text-white">
            <h2 className="text-display-sm font-semibold tracking-tight">{title}</h2>
          </div>
        ) : null}
        <div className="max-w-4xl px-8 py-6">
          {s?.key !== 'overview' ? <h2 className="mb-4 text-[22px] font-semibold">{s?.title}</h2> : null}
          {s?.markdown ? <div className="prose-reading mb-6"><Markdown text={s.markdown} /></div> : null}
          {s?.tokens?.length ? <Tokens kind={s.key} tokens={s.tokens} /> : null}
          {!s?.markdown && !s?.tokens?.length ? <p className="muted text-sm">Nothing defined in this section yet.</p> : null}
        </div>
      </div>
    </div>
  );
}

function Tokens({ kind, tokens }: { kind: string; tokens: Token[] }) {
  if (kind === 'colors') {
    return (
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-4">
        {tokens.map((t) => (
          <li key={t.name} className="overflow-hidden rounded-xl border border-line dark:border-line-dark">
            <div className="h-20" style={COLOR_RE.test(t.value.trim()) ? { background: t.value.trim() } : undefined} aria-hidden>{COLOR_RE.test(t.value.trim()) ? null : <span className="muted flex h-full items-center justify-center text-xs">no preview</span>}</div>
            <div className="p-2.5 text-xs"><p className="font-medium">{t.name}</p><p className="muted font-mono">{t.value}</p>{t.description ? <p className="muted mt-1">{t.description}</p> : null}</div>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul className="divide-y divide-line rounded-xl border border-line dark:divide-line-dark dark:border-line-dark">
      {tokens.map((t) => {
        const v = t.value.trim();
        let sample: ReactNode = null;
        if (kind === 'typography') sample = <span style={{ ...(FONT_RE.test(v) ? { fontFamily: v } : {}), ...(LENGTH_RE.test(v) ? { fontSize: v } : {}) }} className="text-[20px]">The quick brown fox</span>;
        else if (kind === 'spacing' && LENGTH_RE.test(v)) sample = <span className="block h-3 rounded-sm bg-brand-500/70" style={{ width: v }} />;
        else if (kind === 'radius' && LENGTH_RE.test(v)) sample = <span className="block size-12 border-2 border-zinc-400" style={{ borderRadius: v }} />;
        else if (kind === 'shadows' && SHADOW_RE.test(v) && !/url\(/i.test(v)) sample = <span className="block h-12 w-20 rounded-lg bg-canvas dark:bg-canvas-dark" style={{ boxShadow: v }} />;
        return (
          <li key={t.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-4 px-4 py-3 text-sm">
            <span><span className="font-medium">{t.name}</span>{t.description ? <span className="muted block text-xs">{t.description}</span> : null}</span>
            <span className="muted font-mono text-xs break-all">{t.value}</span>
            <span className="flex min-w-24 justify-end">{sample}</span>
          </li>
        );
      })}
    </ul>
  );
}

// ====================================================================== dashboard
export interface Tile { label: string; value: string; note?: string | undefined; tone?: 'ok' | 'warn' | 'bad' | 'info' | undefined }
export interface DashTable { title: string; columns: string[]; rows: string[][] }
export interface Series { title: string; unit?: string | undefined; points: Array<{ x: string; y: number }> }
export interface DashTab { key: string; title: string; tiles?: Tile[] | undefined; tables?: DashTable[] | undefined; series?: Series[] | undefined }

const TONE_TEXT: Record<string, string> = { ok: 'text-emerald-700 dark:text-emerald-400', warn: 'text-amber-700 dark:text-amber-400', bad: 'text-red-700 dark:text-red-400', info: '' };
const TONE_WORD: Record<string, string> = { ok: 'Good', warn: 'Warning', bad: 'Failing', info: '' };

export function DashboardView({ tabs, title, meta }: { tabs: DashTab[]; title: string; meta?: string | undefined }) {
  const [key, setKey] = useState(tabs[0]?.key ?? '');
  const t = tabs.find((x) => x.key === key) ?? tabs[0];
  return (
    <div className="scroll-thin h-full overflow-y-auto">
      <div className="px-6 py-6">
        <h2 className="text-title-lg font-semibold">{title}</h2>
        {meta ? <p className="muted mt-1 text-xs">{meta}</p> : null}
        {tabs.length > 1 ? (
          <div role="tablist" aria-label="Sections" className="mt-5 flex gap-1 overflow-x-auto border-b border-line dark:border-line-dark">
            {tabs.map((x) => <button key={x.key} type="button" role="tab" aria-selected={x.key === t?.key} onClick={() => setKey(x.key)} className="tab">{x.title}</button>)}
          </div>
        ) : null}
        {t ? (
          <div className="mt-5 space-y-8">
            {t.tiles?.length ? (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-3">
                {t.tiles.map((x, i) => (
                  <li key={i} className="rounded-xl border border-line bg-canvas p-4 dark:border-line-dark dark:bg-canvas-dark">
                    <p className="muted text-xs">{x.label}</p>
                    <p className={`mt-1.5 text-[26px] leading-none font-semibold tabular-nums ${TONE_TEXT[x.tone ?? 'info'] ?? ''}`}>{x.value}</p>
                    {x.note || (x.tone && TONE_WORD[x.tone]) ? <p className="muted mt-2 text-xs">{[x.tone && x.tone !== 'info' ? TONE_WORD[x.tone] : null, x.note].filter(Boolean).join(' · ')}</p> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {t.series?.map((s, i) => <LineChart key={i} s={s} />)}
            {t.tables?.map((tb, i) => (
              <section key={i}>
                <h3 className="mb-2 text-[15px] font-semibold">{tb.title}</h3>
                <div className="overflow-x-auto rounded-xl border border-line dark:border-line-dark">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-sidebar dark:bg-sidebar-dark"><tr>{tb.columns.map((c, ci) => <th key={ci} className="px-3 py-2 font-medium">{c}</th>)}</tr></thead>
                    <tbody>{tb.rows.map((r, ri) => <tr key={ri} className="border-t border-line dark:border-line-dark">{r.map((c, ci) => <td key={ci} className="px-3 py-1.5 align-top">{c}</td>)}</tr>)}</tbody>
                  </table>
                </div>
                {tb.rows.length === 0 ? <p className="muted mt-1 text-xs">No rows.</p> : null}
              </section>
            ))}
          </div>
        ) : <p className="muted mt-4 text-sm">No data yet.</p>}
      </div>
    </div>
  );
}

/** Single-series line chart: 2px line, 8px markers, recessive grid, crosshair + tooltip on hover, table fallback. */
function LineChart({ s }: { s: Series }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720; const H = 240; const P = { l: 48, r: 16, t: 16, b: 32 };
  const pts = s.points.filter((p) => Number.isFinite(p.y));
  if (!pts.length) return null;
  const max = Math.max(...pts.map((p) => p.y)); const min = Math.min(0, ...pts.map((p) => p.y));
  const span = max - min || 1;
  const x = (i: number) => P.l + (pts.length === 1 ? (W - P.l - P.r) / 2 : (i * (W - P.l - P.r)) / (pts.length - 1));
  const y = (v: number) => P.t + (H - P.t - P.b) * (1 - (v - min) / span);
  const fmt = (v: number) => `${Number.isInteger(v) ? v : v.toFixed(2)}${s.unit ?? ''}`;
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => min + span * f);
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    pts.forEach((_, i) => { if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i; });
    setHover(best);
  };
  return (
    <figure className="m-0">
      <figcaption className="mb-2 text-[15px] font-semibold">{s.title}</figcaption>
      <div className="relative rounded-xl border border-line bg-canvas p-3 dark:border-line-dark dark:bg-canvas-dark">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`${s.title}: ${pts.map((p) => `${p.x} ${fmt(p.y)}`).join(', ')}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          {grid.map((g, i) => (
            <g key={i}>
              <line x1={P.l} x2={W - P.r} y1={y(g)} y2={y(g)} className="stroke-zinc-200 dark:stroke-zinc-700" strokeWidth={1} strokeDasharray={i ? '3 4' : undefined} />
              <text x={P.l - 8} y={y(g) + 4} textAnchor="end" className="fill-zinc-500 text-[11px] dark:fill-zinc-400">{fmt(Number(g.toFixed(2)))}</text>
            </g>
          ))}
          {pts.map((p, i) => (i % Math.ceil(pts.length / 8) === 0 || i === pts.length - 1 ? <text key={i} x={x(i)} y={H - 10} textAnchor="middle" className="fill-zinc-500 text-[11px] dark:fill-zinc-400">{p.x}</text> : null))}
          <polyline points={pts.map((p, i) => `${x(i)},${y(p.y)}`).join(' ')} fill="none" className="stroke-brand-600 dark:stroke-brand-400" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {hover !== null ? <line x1={x(hover)} x2={x(hover)} y1={P.t} y2={H - P.b} className="stroke-zinc-400" strokeWidth={1} /> : null}
          {pts.map((p, i) => <circle key={i} cx={x(i)} cy={y(p.y)} r={4} className="fill-brand-600 stroke-canvas dark:fill-brand-400 dark:stroke-canvas-dark" strokeWidth={2} opacity={hover === null || hover === i ? 1 : 0.5} />)}
          <text x={x(pts.length - 1)} y={y(pts[pts.length - 1]!.y) - 10} textAnchor="end" className="fill-ink text-[11px] font-semibold dark:fill-zinc-100">{fmt(pts[pts.length - 1]!.y)}</text>
        </svg>
        {hover !== null ? (
          <div className="pointer-events-none absolute top-2 rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-xs shadow-card dark:border-line-dark dark:bg-canvas-dark" style={{ left: `${(x(hover) / W) * 100}%`, transform: 'translateX(-50%)' }}>
            <p className="muted">{pts[hover]!.x}</p><p className="font-semibold tabular-nums">{fmt(pts[hover]!.y)}</p>
          </div>
        ) : null}
      </div>
      <details className="mt-1 text-xs"><summary className="muted cursor-pointer">Table view</summary>
        <table className="mt-1 text-left"><tbody>{pts.map((p, i) => <tr key={i}><td className="pr-4">{p.x}</td><td className="tabular-nums">{fmt(p.y)}</td></tr>)}</tbody></table>
      </details>
    </figure>
  );
}

// ====================================================================== code
export interface CodeFile { path: string; language?: string | undefined; status?: 'added' | 'modified' | 'deleted' | undefined; diff?: string | undefined; content?: string | undefined }

const STATUS_MARK: Record<string, { t: string; c: string }> = { added: { t: 'A', c: 'text-emerald-600' }, modified: { t: 'M', c: 'text-amber-600' }, deleted: { t: 'D', c: 'text-red-600' } };

export function CodeView({ files, summary }: { files: CodeFile[]; summary?: string | undefined }) {
  const [sel, setSel] = useState(0);
  const [listW, setListW, resetListW] = usePanelWidth('msn.deliverables.fileListWidth', 256, 180, 560);
  const f = files[Math.min(sel, files.length - 1)];
  if (!files.length) return <div className="p-6"><p className="muted text-sm">{summary ?? 'No files.'}</p></div>;
  return (
    <div className="flex h-full min-h-0">
      <nav aria-label="Files" style={{ width: listW }} className="scroll-thin max-w-[60%] shrink-0 overflow-y-auto py-2 font-mono text-[12px]">
        {summary ? <p className="muted mb-2 px-3 font-sans text-xs">{summary}</p> : null}
        <ul>
          {files.map((x, i) => (
            <li key={x.path}>
              <button type="button" onClick={() => setSel(i)} aria-current={i === sel ? 'true' : undefined} title={x.path}
                className={`flex w-full items-center gap-2 px-3 py-1 text-left ${i === sel ? 'bg-bubble dark:bg-bubble-dark' : 'hover:bg-hover dark:hover:bg-hover-dark'}`}>
                <span className={`w-3 shrink-0 font-semibold ${STATUS_MARK[x.status ?? '']?.c ?? 'text-zinc-400'}`}>{STATUS_MARK[x.status ?? '']?.t ?? '·'}</span>
                <span className="min-w-0 truncate [direction:rtl] text-left">{x.path}</span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <ResizeHandle value={listW} onChange={setListW} onReset={resetListW} min={180} max={560} label="Resize file list" />
      <div className="scroll-thin min-w-0 flex-1 overflow-auto">
        {f ? (
          <>
            <div className="sticky top-0 flex items-center gap-2 border-b border-line bg-canvas px-4 py-2 font-mono text-xs dark:border-line-dark dark:bg-canvas-dark"><RectangleHorizontal className="size-3.5" aria-hidden />{f.path}</div>
            <pre className="p-0 font-mono text-[12px] leading-5">
              {(f.diff ?? f.content ?? '').split('\n').map((line, i) => {
                const cls = f.diff ? (line.startsWith('+') && !line.startsWith('+++') ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200'
                  : line.startsWith('-') && !line.startsWith('---') ? 'bg-red-50 text-red-900 dark:bg-red-950/40 dark:text-red-200'
                  : line.startsWith('@@') ? 'text-sky-700 dark:text-sky-300' : '') : '';
                return <div key={i} className={`flex ${cls}`}><span className="w-12 shrink-0 pr-3 text-right text-zinc-400 select-none">{i + 1}</span><span className="pr-4 whitespace-pre">{line}</span></div>;
              })}
            </pre>
          </>
        ) : null}
      </div>
    </div>
  );
}
