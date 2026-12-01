'use client';
import { ArrowUp, Bot, FileCode, FileText, Image as ImageIcon, ShieldCheck, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ACCEPT_ATTR, formatBytes } from '@/lib/chat';
import type { AgentMode } from '@/lib/nav';
import type { PendingAttachment } from './attachments';
import { PlusMenu, type PlusMenuProps } from './composer-menu';

export function ModeToggle({ mode, onChange, compact = false, autonomousDisabled = false }: { mode: AgentMode; onChange: (m: AgentMode) => void; compact?: boolean; autonomousDisabled?: boolean }) {
  const opts: { v: AgentMode; label: string; hint: string; Icon: typeof Bot }[] = [
    { v: 'supervised', label: 'Supervised', hint: 'AI proposes, you confirm every change', Icon: ShieldCheck },
    { v: 'autonomous', label: 'Autonomous', hint: 'AI acts within platform policy; checkpoints still need humans', Icon: Bot },
  ];
  return (
    <div role="radiogroup" aria-label="Agent mode" className="inline-flex rounded-full border border-line p-0.5 dark:border-line-dark">
      {opts.map(({ v, label, hint, Icon }) => (
        <button
          key={v} type="button" role="radio" aria-checked={mode === v} title={v === 'autonomous' && autonomousDisabled ? 'Disabled by an administrator (Settings → Workspace assistant)' : hint} onClick={() => onChange(v)} disabled={v === 'autonomous' && autonomousDisabled}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${mode === v ? 'bg-hover text-ink dark:bg-hover-dark dark:text-white' : 'text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200'}`}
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
      <select value={value} onChange={(e) => onChange(e.target.value)} className="max-h-8 min-h-8 max-w-48 rounded-full py-1 pl-3 text-xs">
        <option value="">{loading ? 'Loading projects…' : 'All projects'}</option>
        {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
      </select>
    </label>
  );
}

/** Auto-growing prompt box. Enter sends, Shift+Enter adds a line. Optional "+" menu, file attachments (picker, paste, drop). */
export function Composer({ value, onChange, onSubmit, onStop, busy, placeholder, autoFocus, toolbar, large = false, attachments, onFiles, onRemoveAttachment, notice, onDismissNotice, plus }: {
  value: string; onChange: (v: string) => void; onSubmit: () => void; onStop?: (() => void) | undefined; busy?: boolean;
  placeholder: string; autoFocus?: boolean; toolbar?: ReactNode; large?: boolean;
  attachments?: PendingAttachment[] | undefined;
  onFiles?: ((files: File[]) => void) | undefined;
  onRemoveAttachment?: ((id: string) => void) | undefined;
  /** Attachment / capture errors shown above the toolbar. */
  notice?: string | null | undefined;
  onDismissNotice?: (() => void) | undefined;
  /** Render the "+" menu (needs `onFiles`). */
  plus?: Omit<PlusMenuProps, 'onPickFiles'> | undefined;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, large ? 320 : 240)}px`;
  }, [value, large]);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  const files = attachments ?? [];
  const canSend = !busy && (!!value.trim() || files.length > 0);
  const pickFiles = () => fileRef.current?.click();
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (canSend) onSubmit(); }
    if (onFiles && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') { e.preventDefault(); pickFiles(); }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onFiles) return;
    const pasted = [...e.clipboardData.files];
    if (pasted.length) { e.preventDefault(); onFiles(pasted); }
  };
  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files');
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); if (canSend) onSubmit(); }}
      onDragOver={onFiles ? (e) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true); } } : undefined}
      onDragLeave={onFiles ? (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); } : undefined}
      onDrop={onFiles ? (e) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); onFiles([...e.dataTransfer.files]); } : undefined}
      className={`relative flex flex-col gap-2 rounded-[28px] border bg-white px-4 py-3 shadow-[0_4px_16px_rgba(0,0,0,0.06)] transition-shadow focus-within:shadow-[0_6px_24px_rgba(0,0,0,0.10)] dark:bg-bubble-dark ${dragging ? 'border-sky-500 ring-2 ring-sky-500/30' : 'border-line dark:border-line-dark'} ${large ? 'px-5 py-4' : ''}`}
    >
      {dragging ? <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[28px] bg-sky-50/80 text-sm font-medium text-sky-700 dark:bg-sky-950/70 dark:text-sky-200">Drop files to attach</div> : null}
      {onFiles ? (
        <input
          ref={fileRef} type="file" multiple accept={ACCEPT_ATTR} className="hidden" tabIndex={-1} aria-hidden
          onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; if (f.length) onFiles(f); ref.current?.focus(); }}
        />
      ) : null}
      {files.length ? (
        <ul className="flex flex-wrap gap-2" aria-label="Attached files">
          {files.map((a) => <AttachmentChip key={a.id} a={a} onRemove={onRemoveAttachment ? () => onRemoveAttachment(a.id) : undefined} />)}
        </ul>
      ) : null}
      <label className="sr-only" htmlFor="composer">Message</label>
      <textarea
        id="composer" ref={ref} rows={large ? 3 : 1} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKey} onPaste={onPaste} placeholder={placeholder}
        className={`w-full resize-none rounded-none border-0 bg-transparent p-1 text-base shadow-none outline-none placeholder:text-zinc-400 focus:outline-none focus-visible:outline-none dark:bg-transparent`}
      />
      {notice ? (
        <p role="alert" className="flex items-start gap-1.5 rounded-xl bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
          <span className="flex-1 whitespace-pre-line">{notice}</span>
          {onDismissNotice ? <button type="button" onClick={onDismissNotice} className="rounded p-0.5 hover:bg-amber-100 dark:hover:bg-amber-900" aria-label="Dismiss"><X className="size-3.5" aria-hidden /></button> : null}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {plus && onFiles ? <PlusMenu {...plus} onPickFiles={pickFiles} /> : null}
        <div className="flex flex-1 flex-wrap items-center gap-2">{toolbar}</div>
        {busy && onStop ? (
          <button type="button" onClick={onStop} className="btn size-9 rounded-full p-0" aria-label="Stop generating"><Square className="size-3.5 fill-current" aria-hidden /></button>
        ) : (
          <button type="submit" disabled={!canSend} className="btn size-9 rounded-full p-0" aria-label="Send"><ArrowUp className="size-4" aria-hidden /></button>
        )}
      </div>
    </form>
  );
}

const KIND_ICON = { image: ImageIcon, pdf: FileText, text: FileCode, document: FileText } as const;

/** Short type label for a document chip (Word, Excel, PowerPoint, …). */
function docLabel(name: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (/^(docx|docm|dotx|dotm|odt|rtf)$/.test(ext)) return 'Document';
  if (/^(xlsx|xlsm|xlsb|xls|xltx|xltm|ods)$/.test(ext)) return 'Spreadsheet';
  if (/^(pptx|pptm|ppsx|ppsm|potx|odp)$/.test(ext)) return 'Presentation';
  if (ext === 'zip') return 'Archive';
  if (ext === 'epub') return 'E-book';
  return 'Document';
}

/** A file chip: thumbnail for images, icon + name + size otherwise. Used in the composer and on sent messages. */
export function AttachmentChip({ a, onRemove }: { a: Pick<PendingAttachment, 'name' | 'size' | 'kind'> & { previewUrl?: string | undefined }; onRemove?: (() => void) | undefined }) {
  const Icon = KIND_ICON[a.kind];
  return (
    <li className="group relative flex max-w-56 items-center gap-2 rounded-xl border border-line bg-sidebar py-1.5 pl-1.5 pr-3 text-xs dark:border-line-dark dark:bg-sidebar-dark">
      {a.previewUrl
        ? <img src={a.previewUrl} alt="" className="size-8 shrink-0 rounded-lg object-cover" />
        : <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-white dark:bg-bubble-dark"><Icon className="size-4 text-zinc-500" aria-hidden /></span>}
      <span className="min-w-0">
        <span className="block truncate font-medium" title={a.name}>{a.name}</span>
        <span className="muted block">{a.kind === 'pdf' ? 'PDF' : a.kind === 'image' ? 'Image' : a.kind === 'document' ? docLabel(a.name) : 'Text'} · {formatBytes(a.size)}</span>
      </span>
      {onRemove ? (
        <button type="button" onClick={onRemove} aria-label={`Remove ${a.name}`}
          className="absolute -right-1.5 -top-1.5 rounded-full border border-line bg-white p-0.5 text-zinc-500 opacity-0 shadow-sm hover:text-red-600 focus-visible:opacity-100 group-hover:opacity-100 dark:border-line-dark dark:bg-bubble-dark">
          <X className="size-3" aria-hidden />
        </button>
      ) : null}
    </li>
  );
}
