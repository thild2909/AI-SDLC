'use client';
import {
  Check, ChevronDown, ChevronLeft, ChevronRight, Code, Copy, Download, File, FileCode, FileCog, FileImage, FileJson, FileText, Globe, Loader2, PanelLeft, Search, X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { PreviewPane } from './preview-pane';
import { ResizeHandle, usePanelWidth } from '@/components/resize-handle';
import { ancestorsOf, browserView, childrenOf, codeLines, commentStyle, fileDownload, mergeFull, tokenize, wholeFile, type CodeLine, type Token, type TokenKind, type TreeNode } from '@/lib/code-browser';
import { formatRelative } from '@/lib/format';
import { filePathOf, principalLabel, type ReviewFile } from '@/lib/reviews';
import { trpc } from '@/lib/trpc/react';

type Listing = { type: 'file' | 'dir'; path: string }[];
const ONCE = { staleTime: Infinity, retry: false, refetchOnWindowFocus: false } as const;

export interface BrowserChangeSet { changeSetId: string; title: string; status: string; updatedAt: string; needsMyReview: boolean }
export interface BrowserCurrent { changeSetId: string; title: string; status: string; revision: number; revisions: number; author: string; url: string | null; additions: number; deletions: number }

const MAX_LINES = 5000;
const STATUS_TEXT: Record<string, string> = { open: 'Open', changes_requested: 'Changes requested', approved: 'Approved', merged: 'Merged', closed: 'Closed' };
const FILE_MARK: Record<string, { letter: string; cls: string; label: string }> = {
  added: { letter: 'A', cls: 'text-emerald-600 dark:text-emerald-400', label: 'added' },
  modified: { letter: 'M', cls: 'text-amber-600 dark:text-amber-400', label: 'modified' },
  deleted: { letter: 'D', cls: 'text-red-600 dark:text-red-400', label: 'deleted' },
  renamed: { letter: 'R', cls: 'text-sky-600 dark:text-sky-400', label: 'renamed' },
};
const TOKEN_CLS: Record<TokenKind, string> = {
  plain: '', punct: 'text-zinc-500 dark:text-zinc-400',
  keyword: 'text-blue-700 dark:text-sky-400', string: 'text-emerald-700 dark:text-emerald-400', comment: 'italic text-zinc-400 dark:text-zinc-500',
  number: 'text-orange-700 dark:text-orange-300', type: 'text-teal-700 dark:text-teal-300',
};
const ROW_CLS: Record<string, string> = { add: 'bg-emerald-50 dark:bg-emerald-950/40', del: 'bg-red-50 dark:bg-red-950/40', context: '' };

function FileIcon({ name }: { name: string }) {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const cls = 'size-4 shrink-0 text-zinc-500 dark:text-zinc-400';
  if (['json'].includes(ext)) return <FileJson aria-hidden className={cls} />;
  if (['md', 'txt', 'rst'].includes(ext)) return <FileText aria-hidden className={cls} />;
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'ico', 'webp'].includes(ext)) return <FileImage aria-hidden className={cls} />;
  if (name.startsWith('.') || ['toml', 'yml', 'yaml', 'lock', 'ini', 'env', 'config'].includes(ext) || /config\.[a-z]+$/.test(name)) return <FileCog aria-hidden className={cls} />;
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'go', 'py', 'rs', 'java', 'kt', 'cs', 'php', 'rb', 'sql', 'css', 'scss', 'html', 'sh', 'vue', 'svelte'].includes(ext)) return <FileCode aria-hidden className={cls} />;
  return <File aria-hidden className={cls} />;
}

/**
 * Code browser of one project at a change set: the repository tree at the change set's head (read through the
 * platform, folder by folder) merged with the files the change set touches, open files as tabs, and the code pane
 * with the WHOLE file, line numbers, light syntax colouring and the change marked (added lines green, removed red).
 * Without a connected GitHub repository it falls back to the change set's own files and their changed regions.
 */
export function CodeBrowser({ projectId, projectName, changeSets, current, files, initialFile, initialView, canWrite }: {
  projectId: string; projectName: string; changeSets: BrowserChangeSet[]; current: BrowserCurrent; files: ReviewFile[]; initialFile: string | null;
  initialView: string | null; canWrite: boolean;
}) {
  const [view, setView] = useState(browserView(initialView));
  const router = useRouter();
  const byPath = useMemo(() => new Map(files.map((f) => [filePathOf(f), f])), [files]);
  const paths = useMemo(() => [...byPath.keys()], [byPath]);
  const start = initialFile || (paths.find((p) => byPath.get(p)!.status !== 'deleted') ?? paths[0] ?? null);
  const scope = { id: current.changeSetId, revision: current.revision };
  const root = trpc.reviews.codeTree.useQuery({ ...scope, path: '' }, ONCE);
  const repo = root.data?.available ? root.data : null;
  const ref = repo?.ref;
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const onListing = useCallback((dir: string, entries: Listing) => setListings((l) => (l[dir] === entries ? l : { ...l, [dir]: entries })), []);
  useEffect(() => { if (repo) onListing('', repo.entries); }, [repo, onListing]);
  const known = useMemo(() => [...new Set([...paths, ...Object.values(listings).flatMap((es) => es.filter((e) => e.type === 'file').map((e) => e.path))])], [paths, listings]);

  const [query, setQuery] = useState('');
  const [tabs, setTabs] = useState<string[]>(start ? [start] : []);
  const [active, setActive] = useState<string | null>(start);
  const [line, setLine] = useState<number | null>(null);
  const [sidebar, setSidebar] = useState(false);
  const [treeW, setTreeW, resetTreeW] = usePanelWidth('msn.code.treeWidth', 288, 200, 560);
  const [copied, setCopied] = useState(false);
  // Open the folders down to the start file and every folder the change set touches (small change sets).
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([...(start ? ancestorsOf(start) : []), ...(paths.length <= 40 ? paths.flatMap(ancestorsOf) : [])]));

  // Keep the open file and the view in the URL (shareable), without a navigation.
  useEffect(() => {
    const u = new URL(window.location.href);
    if (active) u.searchParams.set('file', active); else u.searchParams.delete('file');
    if (view === 'preview') u.searchParams.set('view', 'preview'); else u.searchParams.delete('view');
    window.history.replaceState(window.history.state, '', u);
  }, [active, view]);

  const open = (p: string) => {
    setTabs((t) => (t.includes(p) ? t : [...t, p]));
    setActive(p); setLine(null); setSidebar(false);
    setExpanded((e) => new Set([...e, ...ancestorsOf(p)]));
  };
  const close = (p: string) => {
    const i = tabs.indexOf(p); const next = tabs.filter((x) => x !== p);
    setTabs(next);
    if (active === p) setActive(next[Math.min(i, next.length - 1)] ?? null);
  };
  const toggle = (p: string) => setExpanded((e) => { const n = new Set(e); if (n.has(p)) n.delete(p); else n.add(p); return n; });

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    return known.map((p) => {
      const f = byPath.get(p);
      const hits = f ? f.hunks.reduce((n, h) => n + h.lines.filter((l) => l.kind !== 'del' && l.text.toLowerCase().includes(q)).length, 0) : 0;
      return { path: p, inPath: p.toLowerCase().includes(q), hits };
    }).filter((m) => m.inPath || m.hits).sort((a, b) => Number(b.hits > 0) - Number(a.hits > 0) || a.path.localeCompare(b.path)).slice(0, 300);
  }, [query, known, byPath]);

  const diff = active ? byPath.get(active) ?? null : null;
  // The whole file, once the repository tree has settled (so unchanged files are read at the same ref).
  const content = trpc.reviews.codeFile.useQuery({ ...scope, path: active ?? '', ...(ref ? { ref } : {}) }, { ...ONCE, enabled: !!active && !root.isLoading });
  const full = content.data?.available && !content.data.binary ? content.data : null;
  const fileOut = () => (full && active ? wholeFile(active, full.content) : diff ? fileDownload(diff) : null);
  const download = () => {
    const d = fileOut();
    if (!d) return;
    const url = URL.createObjectURL(new Blob([d.text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = d.name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const copy = async () => {
    const d = fileOut();
    if (!d) return;
    try { await navigator.clipboard.writeText(d.text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard blocked */ }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas dark:bg-canvas-dark">
      {/* Top bar */}
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-2 sm:px-3 dark:border-line-dark">
        <Link href="/reviews" className="btn-ghost !p-1.5" aria-label="All projects" title="All projects"><ChevronLeft aria-hidden className="size-4" /></Link>
        <button type="button" className="btn-ghost !p-1.5 md:hidden" aria-label="Files" aria-expanded={sidebar} onClick={() => setSidebar((s) => !s)}><PanelLeft aria-hidden className="size-4" /></button>
        <span className="hidden max-w-[12rem] truncate text-sm font-medium sm:inline" title={projectName}>{projectName}</span>
        <span aria-hidden className="hidden text-zinc-300 sm:inline dark:text-zinc-600">/</span>
        <label className="sr-only" htmlFor="cs-pick">Change set</label>
        <select id="cs-pick" value={current.changeSetId} onChange={(e) => router.push(`/reviews/projects/${encodeURIComponent(projectId)}?cs=${encodeURIComponent(e.target.value)}`)}
          className="min-w-0 max-w-[28rem] flex-1 truncate rounded-lg border-0 bg-transparent py-1 pr-7 pl-2 text-sm hover:bg-hover focus:ring-2 dark:hover:bg-hover-dark sm:flex-none">
          {changeSets.map((c) => (
            <option key={c.changeSetId} value={c.changeSetId}>{c.title} · {STATUS_TEXT[c.status] ?? c.status}{c.needsMyReview ? ' · your review' : ''} · {formatRelative(c.updatedAt)}</option>
          ))}
        </select>
        <div role="tablist" aria-label="View" className="ml-1 flex rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800">
          {([['code', Code, 'Code'], ['preview', Globe, 'Preview']] as const).map(([v, Icon, label]) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)}
              className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] ${view === v ? 'bg-canvas font-medium text-ink shadow-card dark:bg-canvas-dark dark:text-white' : 'text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-white'}`}>
              <Icon aria-hidden className="size-3.5" /> <span className="hidden sm:inline">{label}</span>
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <span className="hidden text-xs text-zinc-500 lg:inline dark:text-zinc-400">
            by {principalLabel(current.author)} · r{current.revision}{current.revisions > 1 ? ` of ${current.revisions}` : ''} ·{' '}
            <span className="text-emerald-700 dark:text-emerald-400">+{current.additions}</span> <span className="text-red-700 dark:text-red-400">−{current.deletions}</span>
          </span>
          <span className="hidden rounded-md bg-zinc-100 px-2 py-0.5 text-xs text-zinc-600 sm:inline dark:bg-zinc-800 dark:text-zinc-300">{STATUS_TEXT[current.status] ?? current.status}</span>
          <Link href={`/reviews/${encodeURIComponent(current.changeSetId)}`} className="btn !py-1">Review</Link>
        </div>
      </header>

      {view === 'preview' ? <div className="min-h-0 flex-1"><PreviewPane changeSetId={current.changeSetId} canWrite={canWrite} /></div> : (
      <div className="relative flex min-h-0 flex-1">
        {/* File tree */}
        <aside aria-label="Files" style={{ ['--tree-w' as string]: `${treeW}px` }} className={`${sidebar ? 'flex' : 'hidden'} absolute inset-y-0 left-0 z-20 w-72 flex-col border-r border-line bg-canvas shadow-float md:static md:flex md:w-[min(var(--tree-w),50%)] md:border-r-0 md:shadow-none dark:border-line-dark dark:bg-canvas-dark`}>
          <div className="p-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-line px-2 focus-within:ring-2 dark:border-line-dark">
              <Search aria-hidden className="size-3.5 shrink-0 text-zinc-400" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search files and changes" aria-label="Search files and changed lines" className="min-w-0 flex-1 bg-transparent py-1.5 text-sm outline-none" />
            </div>
          </div>
          {root.data && !root.data.available ? (
            <p className="mx-2 mb-2 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              Showing only the files of this change set: {root.data.reason}.
            </p>
          ) : root.isError ? (
            <p className="mx-2 mb-2 rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">Could not read the repository: {root.error.message}. Showing the change set&apos;s files.</p>
          ) : repo ? <p className="muted mx-3 mb-1 truncate text-[11px]" title={`${repo.repo} @ ${repo.ref}`}>{repo.repo} @ {repo.ref.length === 40 ? repo.ref.slice(0, 7) : repo.ref}</p> : null}
          <nav className="min-h-0 flex-1 overflow-y-auto px-1 pb-3 text-[13px]" aria-label="File tree">
            {matches ? (
              matches.length === 0 ? <p className="muted px-3 py-2">No file or line matches.</p> : (
                <ul>{matches.map((m) => (
                  <li key={m.path}>
                    <button type="button" onClick={() => open(m.path)} aria-current={active === m.path ? 'true' : undefined}
                      className={`flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-hover dark:hover:bg-hover-dark ${active === m.path ? 'bg-hover dark:bg-hover-dark' : ''}`}>
                      <FileIcon name={m.path.split('/').pop()!} />
                      <span className="min-w-0 flex-1 truncate" title={m.path}>{m.path}</span>
                      {m.hits ? <span className="muted shrink-0 text-[11px] tabular-nums">{m.hits}</span> : null}
                    </button>
                  </li>
                ))}</ul>
              )
            ) : root.isLoading ? <p className="muted flex items-center gap-2 px-3 py-2"><Loader2 aria-hidden className="size-3.5 animate-spin" /> Loading files…</p>
              : <Tree dir="" depth={0} ctx={{ scope, repoRef: ref ?? null, changed: paths, listings, onListing, expanded, toggle, active, open, byPath }} />}
          </nav>
        </aside>
        <ResizeHandle className="hidden md:block" value={treeW} onChange={setTreeW} onReset={resetTreeW} min={200} max={560} label="Resize file tree" />
        {sidebar ? <button type="button" aria-label="Close files" className="absolute inset-0 z-10 bg-black/20 md:hidden" onClick={() => setSidebar(false)} /> : null}

        {/* Editor */}
        <section className="flex min-w-0 flex-1 flex-col" aria-label="Code">
          <div className="flex h-10 shrink-0 items-stretch border-b border-line dark:border-line-dark">
            <div role="tablist" aria-label="Open files" className="flex min-w-0 flex-1 overflow-x-auto">
              {tabs.map((t) => (
                <div key={t} className={`group flex shrink-0 items-center gap-1 border-r border-line pr-1 pl-3 text-[13px] dark:border-line-dark ${active === t ? 'bg-canvas font-medium text-ink dark:bg-canvas-dark dark:text-white' : 'bg-zinc-50 text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400'}`}>
                  <button type="button" role="tab" aria-selected={active === t} onClick={() => setActive(t)} title={t} className="max-w-[20rem] truncate py-2">{t}</button>
                  <button type="button" onClick={() => close(t)} aria-label={`Close ${t}`} className="rounded p-0.5 text-zinc-400 hover:bg-hover hover:text-ink dark:hover:bg-hover-dark dark:hover:text-white"><X aria-hidden className="size-3.5" /></button>
                </div>
              ))}
            </div>
            {fileOut() ? (
              <div className="flex shrink-0 items-center gap-1 px-2">
                <button type="button" onClick={copy} className="btn-ghost !p-1.5" aria-label={copied ? 'Copied' : 'Copy file'} title={fileOut()!.patch ? 'Copy patch' : 'Copy file'}>
                  {copied ? <Check aria-hidden className="size-4 text-emerald-600" /> : <Copy aria-hidden className="size-4" />}
                </button>
                <button type="button" onClick={download} className="btn-ghost !px-2 !py-1.5 text-[13px]" title={fileOut()!.patch ? 'Download the patch of this file' : 'Download this file'}>
                  <Download aria-hidden className="size-4" /> <span className="hidden sm:inline">Download</span>
                </button>
              </div>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {!active ? <p className="muted p-6 text-sm">Select a file to view it.</p> : (
              <CodePane key={active} path={active} diff={diff} content={content.data} loading={content.isLoading || root.isLoading} error={content.error?.message ?? null} line={line} setLine={setLine} />
            )}
          </div>
        </section>
      </div>
      )}
    </div>
  );
}

interface TreeCtx {
  scope: { id: string; revision: number }; repoRef: string | null; changed: string[]; listings: Record<string, Listing>;
  onListing: (dir: string, entries: Listing) => void; expanded: Set<string>; toggle: (p: string) => void; active: string | null; open: (p: string) => void; byPath: Map<string, ReviewFile>;
}

/** One folder level. A folder's repository listing is read when it is first expanded (cached for the session). */
function Tree({ dir, depth, ctx }: { dir: string; depth: number; ctx: TreeCtx }): ReactNode {
  const listing = trpc.reviews.codeTree.useQuery({ ...ctx.scope, path: dir, ...(ctx.repoRef ? { ref: ctx.repoRef } : {}) }, { ...ONCE, enabled: !!ctx.repoRef && dir !== '' });
  const entries = dir === '' ? ctx.listings[''] : listing.data?.available ? listing.data.entries : undefined;
  const { onListing } = ctx;
  useEffect(() => { if (dir && listing.data?.available) onListing(dir, listing.data.entries); }, [dir, listing.data, onListing]);
  const nodes = childrenOf(dir, ctx.changed, entries ?? []);
  return (
    <ul role={depth === 0 ? 'tree' : 'group'} aria-label={depth === 0 ? 'Files' : undefined} aria-busy={listing.isLoading && !!ctx.repoRef && dir !== ''}>
      {listing.isLoading && ctx.repoRef && dir !== '' && !nodes.length ? <li className="muted py-1 text-xs" style={{ paddingLeft: `${depth * 14 + 28}px` }}>Loading…</li> : null}
      {nodes.map((n: TreeNode) => {
        const pad = { paddingLeft: `${depth * 14 + 8}px` };
        if (n.kind === 'dir') {
          const isOpen = ctx.expanded.has(n.path);
          const touched = ctx.changed.some((p) => p.startsWith(`${n.path}/`));
          return (
            <li key={n.path} role="treeitem" aria-expanded={isOpen}>
              <button type="button" onClick={() => ctx.toggle(n.path)} style={pad} className="flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left hover:bg-hover dark:hover:bg-hover-dark">
                {isOpen ? <ChevronDown aria-hidden className="size-3.5 shrink-0 text-zinc-400" /> : <ChevronRight aria-hidden className="size-3.5 shrink-0 text-zinc-400" />}
                <span className="min-w-0 flex-1 truncate">{n.name}</span>
                {touched ? <span aria-label="contains changes" className="size-1.5 shrink-0 rounded-full bg-amber-500" /> : null}
              </button>
              {isOpen ? <Tree dir={n.path} depth={depth + 1} ctx={ctx} /> : null}
            </li>
          );
        }
        const f = ctx.byPath.get(n.path);
        const mark = f ? FILE_MARK[f.status] : undefined;
        const on = ctx.active === n.path;
        return (
          <li key={n.path} role="treeitem" aria-selected={on}>
            <button type="button" onClick={() => ctx.open(n.path)} style={{ paddingLeft: `${depth * 14 + 8 + 20}px` }}
              className={`flex w-full items-center gap-2 rounded-md py-1 pr-2 text-left hover:bg-hover dark:hover:bg-hover-dark ${on ? 'bg-hover font-medium dark:bg-hover-dark' : ''}`}>
              <FileIcon name={n.name} />
              <span className={`min-w-0 flex-1 truncate ${f?.status === 'deleted' ? 'text-zinc-400 line-through' : ''}`}>{n.name}</span>
              {mark ? <span className={`shrink-0 font-mono text-[11px] ${mark.cls}`} title={mark.label}><span className="sr-only">{mark.label}</span><span aria-hidden>{mark.letter}</span></span> : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

type FileData = { available: true; content: string; binary: boolean; truncated: boolean; origin: 'repo' | 'reconstructed' | 'diff'; ref: string | null } | { available: false; reason: string };

function CodePane({ path, diff, content, loading, error, line, setLine }: {
  path: string; diff: ReviewFile | null; content: FileData | undefined; loading: boolean; error: string | null; line: number | null; setLine: (n: number | null) => void;
}) {
  const whole = content?.available && !content.binary ? content : null;
  const rows = useMemo(() => {
    const lines: CodeLine[] = (whole ? (diff ? mergeFull(whole.content, diff) : mergeFull(whole.content, { status: 'unchanged', newPath: path, oldPath: path, hunks: [] })) : diff ? codeLines(diff) : []).slice(0, MAX_LINES);
    const style = commentStyle(path);
    let inBlock = false;
    return { total: whole ? whole.content.split('\n').length : 0, items: lines.map((l) => {
      if (l.kind === 'gap') { inBlock = false; return { line: l, tokens: [] as Token[] }; }
      const r = tokenize(l.text, style, inBlock); inBlock = r.inBlock;
      return { line: l, tokens: r.tokens };
    }) };
  }, [whole, diff, path]);

  if (diff?.binary || (content?.available && content.binary)) return <p className="muted p-6 text-sm">Binary file, not shown.</p>;
  if (!diff && loading) return <p className="muted flex items-center gap-2 p-6 text-sm"><Loader2 aria-hidden className="size-4 animate-spin" /> Loading {path}…</p>;
  if (!diff && !whole) return <p className="muted p-6 text-sm">Cannot show {path}: {error ?? (content && !content.available ? content.reason : 'not found')}.</p>;
  if (diff && !diff.hunks.length && !whole) return <p className="muted p-6 text-sm">{diff.status === 'renamed' ? `Renamed from ${diff.oldPath} with no content change.` : 'No text content in this change.'}</p>;
  const marked = !!diff && diff.status !== 'added';

  const banner = diff ? (
    whole ? (whole.origin === 'reconstructed' ? `Whole file, rebuilt from ${short(whole.ref)} with this change applied.` : diff.status === 'deleted' ? 'This file is deleted in this change set.' : diff.status === 'added' ? 'New file in this change set.' : diff.status === 'renamed' ? `Renamed from ${diff.oldPath}.` : 'Whole file with this change marked.')
      : loading ? 'Loading the whole file… showing the changed lines.'
      : `Showing only the changed lines: ${error ?? (content && !content.available ? content.reason : 'the whole file is not available')}.`
  ) : null;

  return (
    <>
      {banner ? (
        <p className="sticky top-0 z-[1] flex items-center gap-2 border-b border-line bg-zinc-50 px-4 py-1.5 text-xs text-zinc-500 dark:border-line-dark dark:bg-zinc-900 dark:text-zinc-400">
          {loading && !whole ? <Loader2 aria-hidden className="size-3 animate-spin" /> : null}
          <span>{banner}</span>
          {diff ? <span><span className="text-emerald-700 dark:text-emerald-400">+{diff.additions}</span> <span className="text-red-700 dark:text-red-400">−{diff.deletions}</span></span> : null}
        </p>
      ) : null}
      <table className="w-full border-collapse font-mono text-[13px] leading-6">
        <tbody>
          {rows.items.map(({ line: l, tokens }, i) => {
            if (l.kind === 'gap') {
              return <tr key={i}><td colSpan={2} className="border-y border-line bg-zinc-50 px-4 py-0.5 text-center font-sans text-xs text-zinc-500 dark:border-line-dark dark:bg-zinc-900 dark:text-zinc-400">⋯ {l.text}</td></tr>;
            }
            const selected = line === i;
            return (
              <tr key={i} className={selected ? 'bg-sky-100/70 dark:bg-sky-900/40' : marked ? ROW_CLS[l.kind] : ''}>
                <td className="w-0 select-none py-0 pr-4 pl-4 text-right align-top whitespace-nowrap text-zinc-400 tabular-nums dark:text-zinc-500">
                  <button type="button" onClick={() => setLine(selected ? null : i)} className="hover:text-ink dark:hover:text-white" aria-label={`Line ${l.num}`}>
                    {marked ? <span aria-hidden className={`mr-2 inline-block w-2 ${l.kind === 'add' ? 'text-emerald-600' : l.kind === 'del' ? 'text-red-600' : ''}`}>{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}</span> : null}
                    {l.num}
                  </button>
                </td>
                <td className="py-0 pr-6 whitespace-pre text-ink dark:text-zinc-200">
                  {tokens.length ? tokens.map((t, k) => (t.kind === 'plain' ? t.text : <span key={k} className={TOKEN_CLS[t.kind]}>{t.text}</span>)) : '\u200b'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.items.length >= MAX_LINES || (whole && whole.truncated) ? <p className="muted border-t border-line p-3 text-xs dark:border-line-dark">This file is long; only the first {MAX_LINES.toLocaleString()} lines are shown. Download it to see all of it.</p> : null}
    </>
  );
}

const short = (ref: string | null) => (!ref ? 'the base' : ref.length === 40 ? ref.slice(0, 7) : ref);
