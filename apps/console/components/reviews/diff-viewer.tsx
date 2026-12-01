'use client';
import { MessageSquarePlus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Time } from '@/components/ui';
import { anchorKey, filePathOf, principalLabel, splitRows, threadsByAnchor, type ReviewFile, type ReviewThread, type SideCell } from '@/lib/reviews';
import { trpc } from '@/lib/trpc/react';

type Mode = 'unified' | 'split';
interface Anchor { path: string; side: 'old' | 'new'; line: number }

const ROW_BG: Record<string, string> = {
  add: 'bg-emerald-50 dark:bg-emerald-950/40', del: 'bg-red-50 dark:bg-red-950/40', context: '',
};
const SIGN: Record<string, string> = { add: '+', del: '−', context: ' ' };

/**
 * Diff viewer: unified and side-by-side modes, syntax-neutral (text only; diff content is never rendered as HTML),
 * old/new line numbers, inline review threads anchored to (file, line, side), keyboard-accessible "comment" buttons.
 */
export function DiffViewer({ changeSetId, revision, files, threads, canComment }: { changeSetId: string; revision: number; files: ReviewFile[]; threads: ReviewThread[]; canComment: boolean }) {
  const [mode, setMode] = useState<Mode>('unified');
  const [composer, setComposer] = useState<Anchor | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => Object.fromEntries(files.map((f) => [filePathOf(f), f.hunks.reduce((n, h) => n + h.lines.length, 0) > 1500])));
  const { inline, outdated } = useMemo(() => threadsByAnchor(threads, revision), [threads, revision]);

  const lineThreads = (a: Anchor): ReactNode => {
    const ts = inline.get(anchorKey(a.path, a.side, a.line)) ?? [];
    const open = composer && composer.path === a.path && composer.side === a.side && composer.line === a.line;
    if (!ts.length && !open) return null;
    return (
      <div className="space-y-2 border-y border-zinc-200 bg-zinc-50 p-2 font-sans dark:border-zinc-800 dark:bg-zinc-950">
        {ts.map((t) => <ThreadView key={t.threadId} thread={t} canComment={canComment} />)}
        {open ? <Composer changeSetId={changeSetId} revision={revision} anchor={a} onDone={() => setComposer(null)} /> : null}
      </div>
    );
  };
  const commentButton = (a: Anchor) => (canComment ? (
    <button type="button" onClick={() => setComposer(a)} className="btn-ghost !p-0.5 opacity-40 hover:opacity-100 focus:opacity-100" aria-label={`Comment on ${a.side} line ${a.line} of ${a.path}`}>
      <MessageSquarePlus aria-hidden="true" className="size-3.5" />
    </button>
  ) : null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <nav aria-label="Files" className="flex flex-wrap gap-1 text-xs">
          {files.map((f) => <a key={filePathOf(f)} href={`#file-${encodeURIComponent(filePathOf(f))}`} className="chip">{filePathOf(f)} <span className="text-emerald-700 dark:text-emerald-300">+{f.additions}</span><span className="text-red-700 dark:text-red-300">−{f.deletions}</span></a>)}
        </nav>
        <div role="radiogroup" aria-label="Diff layout" className="flex gap-1">
          {(['unified', 'split'] as const).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} onClick={() => setMode(m)} className={mode === m ? 'btn' : 'btn-secondary'}>{m === 'unified' ? 'Unified' : 'Side by side'}</button>
          ))}
        </div>
      </div>
      {outdated.length ? (
        <details className="card"><summary className="cursor-pointer text-sm font-medium">{outdated.length} thread(s) on other revisions</summary>
          <div className="mt-2 space-y-2">{outdated.map((t) => <ThreadView key={t.threadId} thread={t} canComment={canComment} showAnchor />)}</div>
        </details>
      ) : null}
      {files.map((f) => {
        const path = filePathOf(f);
        return (
          <section key={path} id={`file-${encodeURIComponent(path)}`} aria-label={`Diff of ${path}`} className="overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-800">
            <header className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-3 py-2 text-sm dark:border-zinc-800 dark:bg-zinc-900">
              <button type="button" className="btn-ghost !px-1" aria-expanded={!collapsed[path]} onClick={() => setCollapsed((c) => ({ ...c, [path]: !c[path] }))}>{collapsed[path] ? '▸' : '▾'}</button>
              <span className="mono font-semibold">{f.status === 'renamed' ? `${f.oldPath} → ${f.newPath}` : path}</span>
              <Badge value={f.status} tone={f.status === 'deleted' ? 'bad' : f.status === 'added' ? 'ok' : 'info'} />
              <span className="mono text-emerald-700 dark:text-emerald-300">+{f.additions}</span><span className="mono text-red-700 dark:text-red-300">−{f.deletions}</span>
            </header>
            {collapsed[path] ? <p className="muted p-3 text-sm">Collapsed (large file). Expand to view.</p> : f.binary ? <p className="muted p-3 text-sm">Binary file — not shown.</p> : !f.hunks.length ? <p className="muted p-3 text-sm">No textual changes (mode or rename only).</p> : (
              <div className="overflow-x-auto" role="region" aria-label={`Lines of ${path}`} tabIndex={0}>
                <table className="w-full border-collapse font-mono text-xs leading-5">
                  <tbody>
                    {f.hunks.map((h, hi) => (
                      <Fragment key={hi}>
                        <tr className="bg-sky-50 text-sky-900 dark:bg-sky-950/50 dark:text-sky-200"><td colSpan={mode === 'unified' ? 4 : 6} className="px-2">@@ -{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@ {h.section}</td></tr>
                        {mode === 'unified' ? h.lines.map((l, li) => {
                          const a: Anchor = l.kind === 'del' ? { path, side: 'old', line: l.oldLine ?? 0 } : { path, side: 'new', line: l.newLine ?? 0 };
                          const extra = lineThreads(a);
                          return (
                            <Fragment key={li}>
                              <tr className={ROW_BG[l.kind]}>
                                <td className="w-10 select-none px-1 text-right text-zinc-500">{l.oldLine ?? ''}</td>
                                <td className="w-10 select-none px-1 text-right text-zinc-500">{l.newLine ?? ''}</td>
                                <td className="w-6 text-center">{commentButton(a)}</td>
                                <td className="whitespace-pre px-1"><span aria-hidden="true" className="select-none">{SIGN[l.kind]}</span><span className="sr-only">{l.kind === 'add' ? 'added: ' : l.kind === 'del' ? 'removed: ' : ''}</span>{l.text}</td>
                              </tr>
                              {extra ? <tr><td colSpan={4}>{extra}</td></tr> : null}
                            </Fragment>
                          );
                        }) : splitRows(h.lines).map((r, ri) => {
                          const cells = (c: SideCell | null, side: 'old' | 'new') => (c ? (
                            <>
                              <td className={`w-10 select-none px-1 text-right text-zinc-500 ${ROW_BG[c.kind]}`}>{c.line}</td>
                              <td className={`w-6 text-center ${ROW_BG[c.kind]}`}>{side === 'old' && c.kind === 'context' ? null : commentButton({ path, side, line: c.line })}</td>
                              <td className={`w-1/2 whitespace-pre px-1 ${ROW_BG[c.kind]}`}><span className="sr-only">{c.kind === 'add' ? 'added: ' : c.kind === 'del' ? 'removed: ' : ''}</span>{c.text}</td>
                            </>
                          ) : <><td className="bg-zinc-50 dark:bg-zinc-900" /><td className="bg-zinc-50 dark:bg-zinc-900" /><td className="bg-zinc-50 dark:bg-zinc-900" /></>);
                          const leftT = r.left && r.left.kind !== 'context' ? lineThreads({ path, side: 'old', line: r.left.line }) : null;
                          const rightT = r.right ? lineThreads({ path, side: 'new', line: r.right.line }) : null;
                          return (
                            <Fragment key={ri}>
                              <tr>{cells(r.left, 'old')}{cells(r.right, 'new')}</tr>
                              {leftT || rightT ? <tr><td colSpan={3} className="align-top">{leftT}</td><td colSpan={3} className="align-top">{rightT}</td></tr> : null}
                            </Fragment>
                          );
                        })}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Composer({ changeSetId, revision, anchor, onDone }: { changeSetId: string; revision: number; anchor: Anchor; onDone: () => void }) {
  const router = useRouter();
  const [body, setBody] = useState('');
  const m = trpc.reviews.openThread.useMutation({ onSuccess: () => { setBody(''); onDone(); router.refresh(); } });
  return (
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); m.mutate({ changeSetId, revision, filePath: anchor.path, line: anchor.line, side: anchor.side, body }); }}>
      <label className="flex flex-col gap-1 text-xs">Comment on {anchor.side} line {anchor.line}
        <textarea autoFocus value={body} onChange={(e) => setBody(e.target.value)} rows={3} required maxLength={20000} className="text-sm" onKeyDown={(e) => { if (e.key === 'Escape') onDone(); }} />
      </label>
      <div className="flex gap-2"><button className="btn" disabled={m.isPending || !body.trim()}>Comment</button><button type="button" className="btn-ghost" onClick={onDone}>Cancel</button></div>
      <MutationStatus error={m.error} pending={m.isPending} />
    </form>
  );
}

export function ThreadView({ thread, canComment, showAnchor }: { thread: ReviewThread; canComment: boolean; showAnchor?: boolean }) {
  const router = useRouter();
  const [reply, setReply] = useState('');
  const r = trpc.reviews.reply.useMutation({ onSuccess: () => { setReply(''); router.refresh(); } });
  const s = trpc.reviews.setThreadStatus.useMutation({ onSuccess: () => router.refresh() });
  const resolved = thread.status === 'resolved';
  return (
    <article aria-label={`Thread on ${thread.filePath}:${thread.line}`} className={`rounded-lg border p-2 text-sm ${resolved ? 'border-zinc-200 opacity-75 dark:border-zinc-800' : 'border-indigo-200 bg-white dark:border-indigo-900 dark:bg-zinc-900'}`}>
      <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
        <Badge value={thread.status} />
        {showAnchor ? <span className="mono">{thread.filePath}:{thread.side}:{thread.line} (r{thread.revision})</span> : null}
        {thread.findingId ? <Badge value="finding" tone="info" /> : null}
      </div>
      <ol className="space-y-1.5">
        {thread.comments.map((c) => (
          <li key={c.commentId}>
            <p className="text-xs"><strong>{principalLabel(c.author)}</strong> {c.authorKind === 'agent' ? <Badge value="agent" tone="info" /> : null} <span className="muted"><Time iso={c.createdAt} /></span></p>
            <p className="whitespace-pre-wrap break-words">{c.body}</p>
          </li>
        ))}
      </ol>
      {canComment ? (
        <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); r.mutate({ threadId: thread.threadId, body: reply }); }}>
          <label className="flex min-w-48 flex-1 flex-col gap-1 text-xs">Reply<input value={reply} onChange={(e) => setReply(e.target.value)} maxLength={20000} /></label>
          <button className="btn-secondary" disabled={r.isPending || !reply.trim()}>Reply</button>
          <button type="button" className="btn-ghost" disabled={s.isPending} onClick={() => s.mutate({ threadId: thread.threadId, status: resolved ? 'open' : 'resolved' })}>{resolved ? 'Reopen' : 'Resolve'}</button>
        </form>
      ) : null}
      <MutationStatus error={r.error ?? s.error} pending={r.isPending || s.isPending} />
    </article>
  );
}
