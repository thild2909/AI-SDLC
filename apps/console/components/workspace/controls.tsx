'use client';
import { ArrowUp, Bot, ShieldCheck, Square } from 'lucide-react';
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { AgentMode } from '@/lib/nav';

export function ModeToggle({ mode, onChange, compact = false, autonomousDisabled = false }: { mode: AgentMode; onChange: (m: AgentMode) => void; compact?: boolean; autonomousDisabled?: boolean }) {
  const opts: { v: AgentMode; label: string; hint: string; Icon: typeof Bot }[] = [
    { v: 'supervised', label: 'Supervised', hint: 'AI proposes, you confirm every change', Icon: ShieldCheck },
    { v: 'autonomous', label: 'Autonomous', hint: 'AI acts within platform policy; checkpoints still need humans', Icon: Bot },
  ];
  return (
    <div role="radiogroup" aria-label="Agent mode" className="inline-flex rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800">
      {opts.map(({ v, label, hint, Icon }) => (
        <button
          key={v} type="button" role="radio" aria-checked={mode === v} title={v === 'autonomous' && autonomousDisabled ? 'Disabled by an administrator (Settings → Workspace assistant)' : hint} onClick={() => onChange(v)} disabled={v === 'autonomous' && autonomousDisabled}
          className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40${mode === v ? 'bg-white text-zinc-900 shadow-xs dark:bg-zinc-950 dark:text-white' : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200'}`}
        >
          <Icon className={`size-3.5 ${mode === v ? (v === 'autonomous' ? 'text-amber-600' : 'text-emerald-600') : ''}`} aria-hidden />
          {compact ? <span className="sr-only sm:not-sr-only">{label}</span> : label}
        </button>
      ))}
    </div>
  );
}

export function ProjectSelect({ projects, value, onChange, loading }: { projects: { projectId: string; name: string }[]; value: string; onChange: (v: string) => void; loading?: boolean }) {
  return (
    <label className="inline-flex items-center gap-1 text-xs">
      <span className="sr-only">Project</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className="max-w-48 border-zinc-200 py-1 text-xs dark:border-zinc-700">
        <option value="">{loading ? 'Loading projects…' : 'All projects'}</option>
        {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
      </select>
    </label>
  );
}

/** Auto-growing prompt box. Enter sends, Shift+Enter adds a line. */
export function Composer({ value, onChange, onSubmit, onStop, busy, placeholder, autoFocus, toolbar, large = false }: {
  value: string; onChange: (v: string) => void; onSubmit: () => void; onStop?: (() => void) | undefined; busy?: boolean;
  placeholder: string; autoFocus?: boolean; toolbar?: ReactNode; large?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, large ? 320 : 240)}px`;
  }, [value, large]);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!busy && value.trim()) onSubmit(); }
  };
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); if (!busy && value.trim()) onSubmit(); }}
      className={`panel flex flex-col gap-2 p-3 focus-within:ring-2 focus-within:ring-brand-500/40 ${large ? 'rounded-3xl p-4 shadow-lg shadow-brand-900/5' : ''}`}
    >
      <label className="sr-only" htmlFor="composer">Message</label>
      <textarea
        id="composer" ref={ref} rows={large ? 3 : 1} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKey} placeholder={placeholder}
        className={`w-full resize-none border-0 bg-transparent p-1 shadow-none outline-none focus:outline-none focus-visible:outline-none ${large ? 'text-base' : 'text-sm'}`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-1 flex-wrap items-center gap-2">{toolbar}</div>
        {busy && onStop ? (
          <button type="button" onClick={onStop} className="btn-secondary size-9 rounded-full p-0" aria-label="Stop generating"><Square className="size-3.5 fill-current" aria-hidden /></button>
        ) : (
          <button type="submit" disabled={!value.trim() || busy} className="btn size-9 rounded-full p-0" aria-label="Send"><ArrowUp className="size-4" aria-hidden /></button>
        )}
      </div>
    </form>
  );
}
