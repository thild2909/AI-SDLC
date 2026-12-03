import { describe, expect, it } from 'vitest';
import { previewButtonState, previewPollMs, type ResultPreviewState } from '../lib/result-preview';

const base: ResultPreviewState = { changeSetId: 'cs1', configured: true, canRun: true, reason: null, accessUrl: null, preview: null };
const pv = (status: string, error: string | null = null) => ({ id: 'p1', status, error, framework: 'next' });

describe('step-5 Preview button', () => {
  it('is hidden before the development result exists or without a preview runner', () => {
    expect(previewButtonState(undefined).kind).toBe('hidden');
    expect(previewButtonState({ ...base, changeSetId: null }).kind).toBe('hidden');
    expect(previewButtonState({ ...base, configured: false }).kind).toBe('hidden');
  });
  it('opens the running app (signed link) in a new tab', () => {
    const s = previewButtonState({ ...base, preview: pv('ready'), accessUrl: 'https://p1.preview.example.dev/?__msn_access=x' });
    expect(s).toMatchObject({ kind: 'open', url: 'https://p1.preview.example.dev/?__msn_access=x' });
  });
  it('shows build progress, offers to run a stopped / never started app, and explains a failure', () => {
    expect(previewButtonState({ ...base, preview: pv('building') })).toMatchObject({ kind: 'building', label: 'Building…' });
    expect(previewButtonState({ ...base, preview: pv('stopped') })).toMatchObject({ kind: 'start', again: false });
    expect(previewButtonState(base)).toMatchObject({ kind: 'start', again: false });
    expect(previewButtonState({ ...base, preview: pv('failed', 'the build step failed (exit code 1)') })).toMatchObject({ kind: 'start', again: true, title: expect.stringContaining('exit code 1') });
    expect(previewButtonState({ ...base, canRun: false, reason: 'no head commit' })).toMatchObject({ kind: 'unavailable', title: expect.stringContaining('no head commit') });
  });
  it('polls fast only while building', () => {
    expect(previewPollMs({ ...base, preview: pv('installing') })).toBe(2500);
    expect(previewPollMs({ ...base, preview: pv('ready') })).toBe(60_000);
  });
});
