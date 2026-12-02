'use client';
/** Requirement sources of a work item: list, add (documents, e-mail, meeting notes), view extracted text, download, remove. */
import { useRouter } from 'next/navigation';
import { useState, type ChangeEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { ATTACHMENT_ACCEPT, SOURCE_KINDS, SOURCE_KIND_LABEL, attachmentProblem, defaultSourceKind, formatBytes, type SourceKind } from '@/lib/backlog';
import { trpc } from '@/lib/trpc/react';
import { prepareAttachment, uploadInput } from './prepare-attachment';

export interface AttachmentRow {
  attachmentId: string; filename: string; contentType: string; sourceKind: string; sizeBytes: number; textExtracted: boolean; textSource: string | null;
  extractedChars: number; extractionNote: string | null; uploadedBy: string; createdAt: string;
}

export function AttachmentsPanel({ workItemId, attachments, canWrite, hint }: { workItemId: string; attachments: AttachmentRow[]; canWrite: boolean; hint?: string | null }) {
  const router = useRouter();
  const utils = trpc.useUtils();
  const [kind, setKind] = useState<SourceKind | ''>('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; text: string | null } | null>(null);
  const upload = trpc.backlog.attachments.upload.useMutation();
  const remove = trpc.backlog.attachments.remove.useMutation({ onSuccess: () => router.refresh() });

  async function onFiles(e: ChangeEvent<HTMLInputElement>) {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!files.length) return;
    setMsg(null); setErr(null);
    const problems = files.map(attachmentProblem).filter((p): p is string => !!p);
    if (problems.length) { setErr(problems.join('; ')); return; }
    setBusy(true);
    const warnings: string[] = [];
    try {
      for (const f of files) {
        const prepared = await prepareAttachment(f, kind || defaultSourceKind(f.name));
        if (prepared.warning) warnings.push(prepared.warning);
        await upload.mutateAsync({ workItemId, attachment: uploadInput(prepared) });
      }
      setMsg(`${files.length} file${files.length === 1 ? '' : 's'} attached.${warnings.length ? ` ${warnings.join('; ')}` : ''}`);
      router.refresh();
    } catch (x) {
      setErr(x instanceof Error ? x.message : 'upload failed');
    } finally { setBusy(false); }
  }

  async function show(id: string) {
    if (open?.id === id) { setOpen(null); return; }
    const a = await utils.backlog.attachments.get.fetch({ id });
    setOpen({ id, text: a.extractedText });
  }

  async function download(id: string) {
    const c = await utils.backlog.attachments.content.fetch({ id });
    const bin = atob(c.contentBase64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: c.contentType }));
    const a = document.createElement('a'); a.href = url; a.download = c.filename; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  return (
    <div className="space-y-3">
      {hint ? <p className="muted text-sm">{hint}</p> : null}
      {attachments.length === 0 ? <p className="muted text-sm">No requirement sources attached.</p> : (
        <ul className="panel divide-y divide-line overflow-hidden text-sm dark:divide-line-dark">
          {attachments.map((a) => (
            <li key={a.attachmentId} className="px-4 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="min-w-0">
                  <span className="font-medium">{a.filename}</span>
                  <span className="muted ml-2 text-xs">{SOURCE_KIND_LABEL[a.sourceKind as SourceKind] ?? a.sourceKind} · {formatBytes(a.sizeBytes)} · {a.textExtracted ? `${a.extractedChars.toLocaleString('en-US')} chars of text${a.textSource === 'client' ? ' (extracted by the console)' : ''}` : 'no text extracted'}</span>
                </div>
                <span className="flex gap-2 text-xs">
                  {a.textExtracted ? <button type="button" className="underline underline-offset-2" onClick={() => void show(a.attachmentId)}>{open?.id === a.attachmentId ? 'Hide text' : 'View text'}</button> : null}
                  <button type="button" className="underline underline-offset-2" onClick={() => void download(a.attachmentId)}>Download</button>
                  {canWrite ? <button type="button" className="underline underline-offset-2 text-red-700 dark:text-red-400" disabled={remove.isPending} onClick={() => { if (confirm(`Remove ${a.filename}?`)) remove.mutate({ id: a.attachmentId }); }}>Remove</button> : null}
                </span>
              </div>
              {a.extractionNote ? <p className="muted mt-1 text-xs">{a.extractionNote}</p> : null}
              {open?.id === a.attachmentId ? <pre className="mt-2 max-h-80 overflow-auto rounded bg-zinc-50 p-3 text-xs whitespace-pre-wrap dark:bg-hover-dark">{open.text ?? '(no text)'}</pre> : null}
            </li>
          ))}
        </ul>
      )}
      {canWrite ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">Source
            <select value={kind} onChange={(e) => setKind(e.target.value as SourceKind | '')}>
              <option value="">Detect from file</option>
              {SOURCE_KINDS.map((k) => <option key={k} value={k}>{SOURCE_KIND_LABEL[k]}</option>)}
            </select>
          </label>
          <label className="btn-secondary cursor-pointer">
            {busy ? 'Uploading…' : 'Attach files'}
            <input type="file" multiple accept={ATTACHMENT_ACCEPT} className="sr-only" disabled={busy} onChange={(e) => void onFiles(e)} />
          </label>
          <MutationStatus error={upload.error ?? remove.error} pending={busy || remove.isPending} success={msg} />
          {err ? <span className="text-sm text-red-700 dark:text-red-400" role="alert">{err}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
