/**
 * The deliverables pane's Preview button (SDLC step 5): the work item's development result runs in the preview
 * sandbox (the orchestrator starts it before the development review, wil-preview-gate) and opens in a new tab.
 * Pure state mapping, so the button and its tests agree.
 */
export interface ResultPreviewState {
  changeSetId: string | null; configured: boolean; canRun: boolean; reason: string | null; accessUrl: string | null;
  preview: { id: string; status: string; error: string | null; framework: string | null } | null;
}

export type PreviewButtonState =
  | { kind: 'hidden' }
  | { kind: 'open'; url: string; label: string; title: string }
  | { kind: 'building'; label: string; title: string }
  | { kind: 'start'; label: string; title: string; again: boolean }
  | { kind: 'unavailable'; label: string; title: string };

const STEP_LABEL: Record<string, string> = { preparing: 'Getting the code', installing: 'Installing', building: 'Building', starting: 'Starting' };

export function previewButtonState(s: ResultPreviewState | null | undefined): PreviewButtonState {
  // no result yet (development not done) or no runner on this platform: nothing to offer
  if (!s || !s.changeSetId || !s.configured) return { kind: 'hidden' };
  if (!s.canRun) return { kind: 'unavailable', label: 'Preview', title: `Preview not available: ${s.reason ?? 'unknown reason'}` };
  const p = s.preview;
  if (p?.status === 'ready' && s.accessUrl) {
    return { kind: 'open', url: s.accessUrl, label: 'Preview', title: `Open the running app in a new tab${p.framework ? ` (${p.framework})` : ''}` };
  }
  if (p && STEP_LABEL[p.status]) return { kind: 'building', label: `${STEP_LABEL[p.status]}…`, title: 'The app is being built and started in the preview sandbox' };
  if (p?.status === 'failed') return { kind: 'start', again: true, label: 'Preview failed', title: `The app did not build or start: ${p.error ?? 'see the logs in Code & Reviews'}. Click to run it again.` };
  // never started, or stopped (unused for 30 min, at most 4 h, runner restarted): run it again on click
  return { kind: 'start', again: false, label: 'Preview', title: 'Build and run the app, then open it in a new tab' };
}

/** While the app builds the button polls quickly; a running one is re-read now and then (signed link, idle stop). */
export function previewPollMs(s: ResultPreviewState | null | undefined): number | false {
  const st = s?.preview?.status;
  if (st && STEP_LABEL[st]) return 2500;
  if (st === 'ready') return 60_000;
  return s?.changeSetId ? 30_000 : 20_000;
}
