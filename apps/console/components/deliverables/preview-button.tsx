'use client';
import { Loader2, Play, SquareArrowOutUpRight, TriangleAlert } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { previewButtonState, previewPollMs, type ResultPreviewState } from '@/lib/result-preview';
import { trpc } from '@/lib/trpc/react';

/**
 * Preview of the work item's running app (SDLC step 5): opens it in a NEW TAB. When it is not running yet (stopped
 * after 30 min unused, failed, runner restarted) a click starts it and the tab opened by the click shows the app as
 * soon as it is up (the tab is opened synchronously, so popup blockers allow it).
 */
export function PreviewButton({ workItemId }: { workItemId: string }) {
  const utils = trpc.useUtils();
  const q = trpc.reviews.workItemPreview.useQuery({ workItemId }, {
    refetchOnWindowFocus: true,
    refetchInterval: (query) => previewPollMs(query.state.data as ResultPreviewState | undefined),
  });
  const data = q.data as ResultPreviewState | undefined;
  const state = previewButtonState(data);
  const pending = useRef<Window | null>(null);
  const start = trpc.reviews.startPreview.useMutation({
    onSuccess: () => { void utils.reviews.workItemPreview.invalidate({ workItemId }); },
    onError: (e) => { const w = pending.current; pending.current = null; if (w && !w.closed) w.document.body.textContent = `The preview could not start: ${e.message}`; },
  });

  // the tab opened by the click navigates to the app once it runs (or tells why it did not)
  useEffect(() => {
    const w = pending.current;
    if (!w) return;
    if (w.closed) { pending.current = null; return; }
    if (state.kind === 'open') { w.location.href = state.url; pending.current = null; }
    else if (data?.preview?.status === 'failed') { w.document.body.textContent = `The app did not build or start: ${data.preview.error ?? 'unknown error'}.`; pending.current = null; }
  }, [state, data]);

  if (state.kind === 'hidden') return null;

  const waitingTab = () => {
    const w = window.open('', '_blank');
    if (!w) return null;
    w.opener = null;
    w.document.title = 'Starting the preview…';
    w.document.body.style.font = '15px system-ui, sans-serif';
    w.document.body.style.padding = '48px';
    w.document.body.textContent = 'Building and starting the app… this tab opens it as soon as it runs (usually 1–3 minutes).';
    return w;
  };

  if (state.kind === 'open') {
    return (
      <a href={state.url} target="_blank" rel="noopener noreferrer" title={state.title} className="btn-brand !px-2.5 !py-1 text-[13px]">
        <SquareArrowOutUpRight className="size-3.5" aria-hidden />{state.label}
      </a>
    );
  }
  if (state.kind === 'building') {
    return (
      <button type="button" title={state.title} className="btn-secondary !px-2.5 !py-1 text-[13px]"
        onClick={() => { if (!pending.current || pending.current.closed) pending.current = waitingTab(); }}>
        <Loader2 className="size-3.5 animate-spin" aria-hidden />{state.label}
      </button>
    );
  }
  if (state.kind === 'unavailable') {
    return (
      <button type="button" disabled title={state.title} className="btn-secondary !px-2.5 !py-1 text-[13px]">
        <TriangleAlert className="size-3.5" aria-hidden />{state.label}
      </button>
    );
  }
  return (
    <button type="button" title={state.title} disabled={start.isPending || !data?.changeSetId}
      className={`${state.again ? 'btn-secondary' : 'btn-brand'} !px-2.5 !py-1 text-[13px]`}
      onClick={() => { pending.current = waitingTab(); start.mutate({ id: data!.changeSetId! }); }}>
      {state.again ? <TriangleAlert className="size-3.5" aria-hidden /> : <Play className="size-3.5" aria-hidden />}{state.label}
    </button>
  );
}
