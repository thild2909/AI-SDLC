'use client';
/**
 * Draggable divider between two panes (Claude-style): a hairline that turns into a 2px blue bar on hover or while
 * dragging, `col-resize` cursor, arrow keys (Shift = larger steps), double-click to restore the default width.
 * The width is remembered per `storageKey` in this browser.
 *
 *   const [w, setW, reset] = usePanelWidth('msn.ws.chat', 480, 360, 900);
 *   <section style={{ width: w }} />  <ResizeHandle value={w} onChange={setW} onReset={reset} min={360} max={900} />
 *
 * `grows`: which side of the handle the sized pane is on: 'left' (dragging right widens it) or 'right'.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

export function usePanelWidth(storageKey: string, initial: number, min: number, max: number): [number, (w: number) => void, () => void] {
  const [width, setWidthRaw] = useState(initial);
  const clamp = useCallback((w: number) => Math.round(Math.min(max, Math.max(min, w))), [min, max]);
  useEffect(() => {
    const saved = Number(localStorage.getItem(storageKey));
    if (Number.isFinite(saved) && saved > 0) setWidthRaw(clamp(saved));
  }, [storageKey, clamp]);
  const setWidth = useCallback((w: number) => {
    const next = clamp(w);
    setWidthRaw(next);
    try { localStorage.setItem(storageKey, String(next)); } catch { /* ignore */ }
  }, [clamp, storageKey]);
  const reset = useCallback(() => {
    setWidthRaw(initial);
    try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
  }, [initial, storageKey]);
  return [width, setWidth, reset];
}

export function ResizeHandle({ value, onChange, onReset, min, max, grows = 'left', label = 'Resize panel', className = '' }: {
  value: number; onChange: (w: number) => void; onReset?: () => void; min: number; max: number;
  grows?: 'left' | 'right'; label?: string; className?: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const sign = grows === 'left' ? 1 : -1;

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { x: e.clientX, w: value };
    setDragging(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }
  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!start.current) return;
    onChange(start.current.w + sign * (e.clientX - start.current.x));
  }
  function end(e: PointerEvent<HTMLDivElement>) {
    if (!start.current) return;
    start.current = null;
    setDragging(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === 'ArrowLeft') { e.preventDefault(); onChange(value - sign * step); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); onChange(value + sign * step); }
    else if (e.key === 'Home') { e.preventDefault(); onChange(min); }
    else if (e.key === 'End') { e.preventDefault(); onChange(max); }
    else if (e.key === 'Enter' && onReset) { e.preventDefault(); onReset(); }
  }

  return (
    <div className={`relative z-20 w-px shrink-0 bg-line dark:bg-line-dark ${className}`}>
      <div
        role="separator" aria-orientation="vertical" aria-label={label} aria-valuenow={value} aria-valuemin={min} aria-valuemax={max} tabIndex={0}
        title={onReset ? `${label} (double-click to reset)` : label}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end}
        onDoubleClick={onReset} onKeyDown={onKeyDown}
        className="group absolute inset-y-0 -left-[5px] w-[11px] cursor-col-resize touch-none outline-none"
      >
        <span aria-hidden className={`absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors duration-150 ${dragging
          ? 'bg-brand-500'
          : 'bg-transparent group-hover:bg-brand-500 group-hover:delay-150 group-focus-visible:bg-brand-500'}`} />
      </div>
    </div>
  );
}
