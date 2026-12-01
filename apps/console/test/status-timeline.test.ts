import { describe, expect, it } from 'vitest';
import { TONE_BADGE, TONE_SVG, badgeClass, severityTone, statusTone } from '../lib/status';
import { LIFECYCLE, buildTimeline, formatDuration } from '../lib/timeline';

describe('status colors', () => {
  it('never renders not_run / skipped / missing / unexamined / insufficient_proof as success', () => {
    for (const s of ['not_run', 'skipped', 'missing', 'unexamined', 'insufficient_proof', 'waived', 'unverified']) expect(statusTone(s)).toBe('warn');
  });
  it('maps lifecycle, verdicts and gate statuses to tones', () => {
    expect(statusTone('passed')).toBe('ok');
    expect(statusTone('verified')).toBe('ok');
    expect(statusTone('deny')).toBe('bad');
    expect(statusTone('needs_fix')).toBe('bad');
    expect(statusTone('stale')).toBe('bad');
    expect(statusTone('running')).toBe('info');
    expect(statusTone('cancelled')).toBe('muted');
    expect(statusTone('ask')).toBe('warn');
    expect(statusTone('PASSED')).toBe('ok');
    expect(statusTone(undefined)).toBe('warn');
    expect(statusTone('something_new')).toBe('warn');
  });
  it('badge classes include light and dark variants for every tone', () => {
    for (const cls of Object.values(TONE_BADGE)) { expect(cls).toMatch(/\bbg-/); expect(cls).toMatch(/\bdark:bg-/); }
    for (const c of Object.values(TONE_SVG)) { expect(c.fill).toMatch(/dark:fill-/); expect(c.stroke).toMatch(/dark:stroke-/); }
    expect(badgeClass('failed')).toBe(TONE_BADGE.bad);
  });
  it('severity tone for tiers and SE classes', () => {
    expect(severityTone('T0')).toBe('muted');
    expect(severityTone('SE1')).toBe('info');
    expect(severityTone('T2')).toBe('warn');
    expect(severityTone('SE4')).toBe('bad');
    expect(severityTone(null)).toBe('muted');
  });
});

describe('work-item timeline', () => {
  const tr = (from: string | null, to: string, at: string, reason: string | null = null) => ({ from, to, at, actor: 'system', reason });
  it('marks done / current / upcoming from the authoritative status', () => {
    const t = buildTimeline([tr(null, 'intake', '2026-01-01T00:00:00Z'), tr('intake', 'discovery', '2026-01-01T00:01:00Z'), tr('discovery', 'specified', '2026-01-01T00:05:00Z')], 'specified');
    const state = Object.fromEntries(t.steps.map((s) => [s.status, s.state]));
    expect(state.intake).toBe('done');
    expect(state.discovery).toBe('done');
    expect(state.clarifying).toBe('skipped');
    expect(state.specified).toBe('current');
    expect(state.planned).toBe('upcoming');
    expect(t.terminal).toBeNull();
    expect(t.durationMs).toBe(5 * 60_000);
    expect(t.steps).toHaveLength(LIFECYCLE.length);
  });
  it('sorts history, counts revisits and flags rework (backwards) transitions', () => {
    const t = buildTimeline([
      tr('verifying', 'in_progress', '2026-01-01T00:04:00Z', 'gate failed'),
      tr(null, 'intake', '2026-01-01T00:00:00Z'),
      tr('in_progress', 'verifying', '2026-01-01T00:03:00Z'),
      tr('intake', 'in_progress', '2026-01-01T00:02:00Z'),
    ], 'in_progress');
    expect(t.history.map((h) => h.to)).toEqual(['intake', 'in_progress', 'verifying', 'in_progress']);
    expect(t.history[3]!.backwards).toBe(true);
    expect(t.steps.find((s) => s.status === 'in_progress')!.visits).toBe(2);
    expect(t.steps.find((s) => s.status === 'verifying')!.state).toBe('upcoming');
  });
  it('terminal off-path states keep the last reached step and report the terminal', () => {
    const t = buildTimeline([tr(null, 'intake', '2026-01-01T00:00:00Z'), tr('intake', 'planned', '2026-01-01T00:01:00Z'), tr('planned', 'cancelled', '2026-01-01T00:02:00Z')], 'cancelled');
    expect(t.terminal).toBe('cancelled');
    expect(t.steps.find((s) => s.status === 'planned')!.state).toBe('done');
    expect(t.steps.find((s) => s.status === 'in_progress')!.state).toBe('upcoming');
    expect(t.steps.some((s) => s.state === 'current')).toBe(false);
  });
  it('done marks every reached step done and nothing current', () => {
    const t = buildTimeline([tr(null, 'intake', '2026-01-01T00:00:00Z'), tr('releasing', 'done', '2026-01-02T00:00:00Z')], 'done');
    expect(t.steps.at(-1)!.state).toBe('done');
    expect(t.steps.some((s) => s.state === 'current')).toBe(false);
  });
  it('formats durations', () => {
    expect(formatDuration(null)).toBe('-');
    expect(formatDuration(42_000)).toBe('42s');
    expect(formatDuration(5 * 60_000 + 3000)).toBe('5m 3s');
    expect(formatDuration(3 * 3600_000 + 60_000)).toBe('3h 1m');
    expect(formatDuration(50 * 3600_000)).toBe('2d 2h');
  });
});
