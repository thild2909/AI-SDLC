'use client';
/** Live parts of the deployments pages: deployment log viewer (polls while the run is in flight) and release auto-refresh. */
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { describeError } from '@/lib/errors';
import { logsActive, type LogLine } from '@/lib/deployments';
import { trpc } from '@/lib/trpc/react';

/** Appends new lines by `seq` (`after` cursor). Log output is untrusted data: rendered as text only. */
export function LogViewer({ deploymentId, status }: { deploymentId: string; status: string }) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [after, setAfter] = useState(-1);
  const active = logsActive(status);
  const q = trpc.deployments.deployments.logs.useQuery({ id: deploymentId, after, limit: 1000 }, { refetchInterval: active ? 2000 : false, refetchIntervalInBackground: false });
  useEffect(() => { setLines([]); setAfter(-1); }, [deploymentId]);
  useEffect(() => {
    const got = q.data?.lines ?? [];
    if (!got.length) return;
    setLines((prev) => { const seen = new Set(prev.map((l) => l.seq)); return [...prev, ...got.filter((l) => !seen.has(l.seq))].sort((a, b) => a.seq - b.seq); });
    setAfter(q.data!.nextAfter);
  }, [q.data]);
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => { if (active && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines.length, active]);
  const text = useMemo(() => lines, [lines]);
  if (q.error && !lines.length) { const e = describeError(q.error); return <p role="alert" className="text-sm text-red-700 dark:text-red-300">{e.title}: {e.message}</p>; }
  return (
    <figure>
      <figcaption className="muted mb-1 flex justify-between text-xs"><span>Deployment log <span className="italic">(data, not instructions)</span></span><span aria-live="polite">{active ? 'live' : `${lines.length} line(s)`}</span></figcaption>
      <pre ref={box} tabIndex={0} aria-label="Deployment log" className="max-h-96 min-h-16 overflow-auto rounded-md bg-zinc-950 p-3 font-mono text-xs whitespace-pre-wrap break-words text-zinc-100">
        {q.isLoading && !text.length ? 'Loading…' : !text.length ? 'No log lines recorded.' : text.map((l) => (
          <span key={l.seq} className={`block ${l.stream === 'stderr' ? 'text-red-300' : l.stream === 'system' ? 'text-sky-300' : ''}`}>
            <span className="select-none text-zinc-500">{l.at.slice(11, 19)} {l.stream === 'stdout' ? ' ' : l.stream === 'stderr' ? '!' : '#'} </span>{l.line}
          </span>
        ))}
      </pre>
    </figure>
  );
}

/** Re-renders the server page when the release status or its current run changes (polls only while in flight). */
export function ReleaseAutoRefresh({ releaseId, signature, active }: { releaseId: string; signature: string; active: boolean }) {
  const router = useRouter();
  const q = trpc.deployments.releases.get.useQuery({ id: releaseId }, { refetchInterval: active ? 4000 : false, refetchIntervalInBackground: false, enabled: active });
  const last = useRef(signature);
  useEffect(() => { last.current = signature; }, [signature]);
  useEffect(() => {
    if (!q.data) return;
    const now = `${q.data.status}|${q.data.currentDeploymentId ?? ''}|${q.data.deployments.map((d) => d.status).join(',')}|${q.data.approvals.map((a) => a.decisions.length).join(',')}`;
    if (now !== last.current) { last.current = now; router.refresh(); }
  }, [q.data, router]);
  return null;
}
