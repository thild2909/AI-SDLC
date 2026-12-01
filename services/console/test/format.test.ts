import { describe, expect, it } from 'vitest';
import {
  DASH, KPI_DEFS, deltaVsBaseline, falseCompletionGap, formatDelta, formatKpi, formatMinutes, formatPerTask, formatRate, formatUsd,
  interventionBreakdown, linePath, INTERVENTION_REASONS,
} from '../lib/format';

describe('KPI definitions', () => {
  it('lists the 8 docs/09 §9 KPIs in order, completion before verified', () => {
    expect(KPI_DEFS.map((k) => k.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(KPI_DEFS[0]!.id).toBe('taskCompletionRate');
    expect(KPI_DEFS[1]!.id).toBe('verifiedSuccessRate');
  });
});

describe('KPI formatting', () => {
  it('formats rates, money, per-task, minutes and missing values', () => {
    expect(formatRate(0.875)).toBe('87.5%');
    expect(formatRate(1)).toBe('100%');
    expect(formatRate(null)).toBe(DASH);
    expect(formatRate(Number.NaN)).toBe(DASH);
    expect(formatUsd(2.1)).toBe('$2.10');
    expect(formatUsd(1234.4)).toBe('$1,234');
    expect(formatUsd(undefined)).toBe(DASH);
    expect(formatPerTask(0.5)).toBe('0.5');
    expect(formatPerTask(2)).toBe('2');
    expect(formatPerTask(0)).toBe('0');
    expect(formatMinutes(0.5)).toBe('30s');
    expect(formatMinutes(42)).toBe('42m');
    expect(formatMinutes(150)).toBe('2h 30m');
    expect(formatKpi('usd', 3)).toBe('$3.00');
  });
  it('false-completion gap = completion − verified; null if unknown', () => {
    expect(falseCompletionGap(0.9, 0.6)).toBe(0.3);
    expect(falseCompletionGap(0.9, null)).toBeNull();
  });
  it('delta respects KPI direction', () => {
    const cost = KPI_DEFS.find((k) => k.id === 'costPerVerifiedTaskUsd')!;
    expect(deltaVsBaseline(cost, 7, 10)).toEqual({ relative: -0.3, improved: true });
    const vsr = KPI_DEFS.find((k) => k.id === 'verifiedSuccessRate')!;
    expect(deltaVsBaseline(vsr, 0.4, 0.5)?.improved).toBe(false);
    expect(deltaVsBaseline(vsr, 0.4, 0)).toBeNull();
    expect(formatDelta(-0.3)).toBe('−30.0%');
  });
});

describe('intervention breakdown', () => {
  it('includes every closed reason (zeros too), sorted by count, with shares', () => {
    const rows = interventionBreakdown({ SPEC_GAP: 3, ENV_ISSUE: 1 });
    expect(rows).toHaveLength(INTERVENTION_REASONS.length);
    expect(rows[0]).toEqual({ reason: 'SPEC_GAP', count: 3, share: 0.75 });
    expect(rows.find((r) => r.reason === 'SPEED')).toEqual({ reason: 'SPEED', count: 0, share: 0 });
  });
  it('handles empty input', () => {
    expect(interventionBreakdown(undefined).every((r) => r.share === 0)).toBe(true);
  });
});

describe('linePath', () => {
  it('breaks lines at missing points instead of interpolating', () => {
    const d = linePath([1, 2, null, 4], 100, 50, 0, [0, 4]);
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d.startsWith('M0.0,37.5 L33.3,25.0')).toBe(true);
    expect(linePath([null, null], 10, 10)).toBe('');
  });
});

describe('formatRelative / slaState', () => {
  const now = new Date('2026-12-01T10:00:00Z');
  it('formats past, future and near-now', async () => {
    const { formatRelative } = await import('../lib/format');
    expect(formatRelative('2026-12-01T09:59:30Z', now)).toBe('just now');
    expect(formatRelative('2026-12-01T09:48:00Z', now)).toBe('12m ago');
    expect(formatRelative('2026-12-01T13:00:00Z', now)).toBe('in 3h');
    expect(formatRelative('2026-11-28T10:00:00Z', now)).toBe('3d ago');
    expect(formatRelative('nope', now)).toBe('—');
    expect(formatRelative(null, now)).toBe('—');
  });
  it('classifies SLA urgency', async () => {
    const { slaState } = await import('../lib/format');
    expect(slaState('2026-12-01T09:30:00Z', now)).toEqual({ tone: 'bad', label: 'Overdue 30m' });
    expect(slaState('2026-12-01T10:20:00Z', now)).toEqual({ tone: 'warn', label: 'Due in 20m' });
    expect(slaState('2026-12-01T15:00:00Z', now)).toEqual({ tone: 'muted', label: 'Due in 5h' });
  });
});
