'use client';
import { Check, CircleAlert, ExternalLink, Loader2, Monitor, Play, RotateCw, Smartphone, Square, Tablet } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { previewOrigin, PREVIEW_STEPS, previewStepIndex, previewIsActive, type PreviewDevice } from '@/lib/code-browser';
import { formatRelative } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';

const DEVICE_WIDTH: Record<PreviewDevice, string> = { desktop: '100%', tablet: '820px', mobile: '390px' };

/**
 * Live preview of a change set: the platform's preview runner builds and runs the change set's head commit in a
 * sandbox and serves it on its own origin; this pane starts / stops it, shows build progress and logs, and frames
 * the running app with an address bar and device widths.
 */
export function PreviewPane({ changeSetId, canWrite }: { changeSetId: string; canWrite: boolean }) {
  const utils = trpc.useUtils();
  const state = trpc.reviews.preview.useQuery({ id: changeSetId }, {
    refetchOnWindowFocus: false,
    refetchInterval: (q) => (previewIsActive(q.state.data?.preview?.status) && q.state.data?.preview?.status !== 'ready' ? 2000 : q.state.data?.preview?.status === 'ready' ? 60_000 : false),
  });
  const p = state.data?.preview ?? null;
  const building = previewIsActive(p?.status) && p?.status !== 'ready';
  const [showLogs, setShowLogs] = useState(false);
  const logs = trpc.reviews.previewLogs.useQuery({ id: changeSetId }, { enabled: !!p && (building || showLogs || p.status === 'failed'), refetchInterval: building ? 2500 : false, refetchOnWindowFocus: false });
  const done = (d: unknown) => { utils.reviews.preview.setData({ id: changeSetId }, d as never); void utils.reviews.previewLogs.invalidate({ id: changeSetId }); };
  const start = trpc.reviews.startPreview.useMutation({ onSuccess: done });
  const stop = trpc.reviews.stopPreview.useMutation({ onSuccess: done });

  if (state.isLoading) return <Centered><Loader2 aria-hidden className="size-5 animate-spin text-zinc-400" /></Centered>;
  if (state.isError) return <Centered><p className="text-sm text-red-700 dark:text-red-400">Could not load the preview: {state.error.message}</p></Centered>;
  const s = state.data!;

  const external = s.externalUrl ? (
    <p className="muted mt-3 text-xs">This project also has a staging environment: <a href={s.externalUrl} target="_blank" rel="noreferrer noopener">{s.externalUrl}</a></p>
  ) : null;

  if (!s.canRun) {
    return (
      <Centered>
        <CircleAlert aria-hidden className="mx-auto mb-2 size-6 text-zinc-400" />
        <h2 className="text-base font-medium">Preview not available</h2>
        <p className="muted mt-1 max-w-md text-sm">{s.reason}.</p>
        {external}
      </Centered>
    );
  }

  if (p?.status === 'ready' && s.accessUrl) return <RunningApp accessUrl={s.accessUrl} preview={p} canWrite={canWrite} onStop={() => stop.mutate({ id: changeSetId })} stopping={stop.isPending} external={s.externalUrl} />;

  if (building && p) {
    const at = previewStepIndex(p.status);
    return (
      <div className="mx-auto w-full max-w-2xl p-6">
        <div className="mb-4 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-medium">Building the preview</h2>
            <p className="muted text-xs">Commit <span className="mono">{p.commit.slice(0, 7)}</span>{p.framework ? ` · ${p.framework}` : ''} · started {formatRelative(p.createdAt)}</p>
          </div>
          {canWrite ? <button type="button" className="btn-secondary" onClick={() => stop.mutate({ id: changeSetId })} disabled={stop.isPending}><Square aria-hidden className="size-3.5" /> Stop</button> : null}
        </div>
        <ol className="mb-4 grid grid-cols-4 gap-2" aria-label="Preview steps">
          {PREVIEW_STEPS.map((st, i) => (
            <li key={st.key} aria-current={i === at ? 'step' : undefined} className={`rounded-lg border px-3 py-2 text-xs ${i < at ? 'border-emerald-300 text-emerald-800 dark:border-emerald-800 dark:text-emerald-300' : i === at ? 'border-ink font-medium dark:border-white' : 'border-line text-zinc-400 dark:border-line-dark'}`}>
              <span className="flex items-center gap-1.5">
                {i < at ? <Check aria-hidden className="size-3.5" /> : i === at ? <Loader2 aria-hidden className="size-3.5 animate-spin" /> : null}{st.label}
              </span>
            </li>
          ))}
        </ol>
        <Logs text={logs.data?.logs ?? ''} />
        <MutationStatus error={stop.error} />
      </div>
    );
  }

  // nothing running: never started, stopped, or failed
  return (
    <Centered>
      {p?.status === 'failed' ? (
        <div className="mb-4 w-full max-w-2xl text-left">
          <p className="mb-2 flex items-center gap-2 text-sm font-medium text-red-700 dark:text-red-400"><CircleAlert aria-hidden className="size-4" /> The preview failed: {p.error}</p>
          <Logs text={logs.data?.logs ?? ''} />
        </div>
      ) : (
        <>
          <Monitor aria-hidden className="mx-auto mb-2 size-7 text-zinc-400" />
          <h2 className="text-base font-medium">See the app running</h2>
          <p className="muted mt-1 max-w-md text-sm">
            Builds commit <span className="mono">{s.commit?.slice(0, 7)}</span> in an isolated sandbox and opens it here. It stops on its own after a while without use.
            {p?.status === 'stopped' && p.error ? ` Last preview: ${p.error}.` : ''}
          </p>
        </>
      )}
      {canWrite ? (
        <button type="button" className="btn mt-4" onClick={() => start.mutate({ id: changeSetId })} disabled={start.isPending}>
          {start.isPending ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <Play aria-hidden className="size-4" />} {p ? 'Run again' : 'Run preview'}
        </button>
      ) : <p className="muted mt-3 text-xs">Ask a project member to run the preview.</p>}
      <MutationStatus error={start.error} />
      {external}
    </Centered>
  );
}

function RunningApp({ accessUrl, preview, canWrite, onStop, stopping, external }: {
  accessUrl: string; preview: { id: string; commit: string; framework: string | null; expiresAt: string | null }; canWrite: boolean; onStop: () => void; stopping: boolean; external: string | null;
}) {
  const origin = useMemo(() => previewOrigin(accessUrl), [accessUrl]);
  // first load goes through the signed link (sets the preview cookie); later navigation uses plain paths
  const [src, setSrc] = useState(accessUrl);
  const [path, setPath] = useState('/');
  const [reload, setReload] = useState(0);
  const [device, setDevice] = useState<PreviewDevice>('desktop');
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => { setSrc(accessUrl); }, [preview.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = (e: FormEvent) => {
    e.preventDefault();
    const clean = `/${path.trim().replace(/^\/+/, '')}`;
    setSrc(`${origin}${clean}`); setReload((n) => n + 1);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-2 py-1.5 dark:border-line-dark">
        <button type="button" className="btn-ghost !p-1.5" aria-label="Reload" title="Reload" onClick={() => setReload((n) => n + 1)}><RotateCw aria-hidden className="size-4" /></button>
        <form onSubmit={go} className="flex min-w-0 flex-1 items-center rounded-lg border border-line bg-sidebar px-2 dark:border-line-dark dark:bg-sidebar-dark">
          <span className="muted hidden shrink-0 text-xs sm:inline">{origin.replace(/^https:\/\//, '')}</span>
          <label className="sr-only" htmlFor="pv-path">Path</label>
          <input id="pv-path" value={path} onChange={(e) => setPath(e.target.value)} className="min-w-0 flex-1 bg-transparent py-1 text-sm outline-none" spellCheck={false} />
        </form>
        <div role="radiogroup" aria-label="Device width" className="flex">
          {([['desktop', Monitor], ['tablet', Tablet], ['mobile', Smartphone]] as const).map(([d, Icon]) => (
            <button key={d} type="button" role="radio" aria-checked={device === d} aria-label={d} title={d} onClick={() => setDevice(d)}
              className={`btn-ghost !p-1.5 ${device === d ? 'bg-hover text-ink dark:bg-hover-dark dark:text-white' : ''}`}><Icon aria-hidden className="size-4" /></button>
          ))}
        </div>
        <a href={accessUrl} target="_blank" rel="noreferrer noopener" className="btn-ghost !p-1.5" aria-label="Open in a new tab" title="Open in a new tab"><ExternalLink aria-hidden className="size-4" /></a>
        {canWrite ? <button type="button" className="btn-ghost !px-2 !py-1.5 text-[13px]" onClick={onStop} disabled={stopping}><Square aria-hidden className="size-3.5" /> Stop</button> : null}
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-zinc-100 dark:bg-zinc-900">
        <iframe key={reload} ref={frame} src={src} title="App preview" style={{ width: DEVICE_WIDTH[device] }}
          className={`mx-auto block h-full border-0 bg-white ${device === 'desktop' ? '' : 'my-0 shadow-float'}`}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads" />
      </div>
      <p className="muted shrink-0 border-t border-line px-3 py-1 text-[11px] dark:border-line-dark">
        Commit <span className="mono">{preview.commit.slice(0, 7)}</span>{preview.framework ? ` · ${preview.framework}` : ''}
        {preview.expiresAt ? ` · stops ${formatRelative(preview.expiresAt)} if unused` : ''}
        {external ? <> · staging: <a href={external} target="_blank" rel="noreferrer noopener">{external}</a></> : null}
      </p>
    </div>
  );
}

function Logs({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [text]);
  return (
    <pre ref={ref} aria-label="Build logs" className="max-h-80 min-h-32 overflow-auto rounded-lg bg-zinc-950 p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-zinc-200">
      {text.replace(/::msn-preview-phase::(\w+)/g, '── $1 ──').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') || 'Waiting for output…'}
    </pre>
  );
}

const Centered = ({ children }: { children: React.ReactNode }) => <div className="flex h-full flex-col items-center justify-center overflow-auto p-6 text-center">{children}</div>;
