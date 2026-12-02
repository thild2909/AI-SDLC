/** Autonomous incident recovery console helpers: opt-in form parsing (platform bounds), summary, tones. */
import { describe, expect, it } from 'vitest';
import { draftOf, parseRemediationDraft, remediationSummary, remediationTone, type RemediationSettingsView } from '../lib/auto-remediation';

const s = (over: Partial<RemediationSettingsView> = {}): RemediationSettingsView => ({
  environmentId: 'env_prod', projectId: 'p', enabled: false, minConfidence: 0.8, minSeverity: 'sev2', maxPerWindow: 1, windowMinutes: 60, verifyMinutes: 15, revision: 0, updatedBy: null, updatedAt: null, ...over,
});

describe('auto-remediation form', () => {
  it('round-trips settings through the draft into the platform input (confidence as a fraction)', () => {
    const r = parseRemediationDraft('env_prod', { ...draftOf(s()), enabled: true, minConfidencePct: '85' }, 0);
    expect(r).toEqual({ ok: true, input: { environmentId: 'env_prod', enabled: true, minConfidence: 0.85, minSeverity: 'sev2', maxPerWindow: 1, windowMinutes: 60, verifyMinutes: 15, expectedRevision: 0 } });
  });
  it('rejects values outside the platform bounds', () => {
    const r = parseRemediationDraft('env_prod', { enabled: true, minConfidencePct: '40', minSeverity: 'sev9', maxPerWindow: '0', windowMinutes: '2', verifyMinutes: '500' }, 3);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(5);
    expect(parseRemediationDraft('e', { ...draftOf(s()), minConfidencePct: '80.5' }, 0).ok).toBe(false);
  });
  it('summary states default off and the gates when on; tones never show a block as success', () => {
    expect(remediationSummary(s())).toMatch(/off/);
    expect(remediationSummary(s({ enabled: true, minSeverity: 'sev1', minConfidence: 0.9 }))).toMatch(/sev1 or worse.*90%.*freeze/);
    expect(remediationTone('recovered')).toBe('ok');
    expect(remediationTone('blocked')).toBe('bad');
    expect(remediationTone('escalated')).toBe('bad');
    expect(remediationTone('requested')).toBe('warn');
    expect(remediationTone('weird')).toBe('muted');
  });
});
