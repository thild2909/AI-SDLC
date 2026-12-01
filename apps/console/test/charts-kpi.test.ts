import { describe, expect, it } from 'vitest';
import { KPI_DEFS, bandPath, falseCompletionGap, formatKpi, gapSeries, interventionBreakdown, niceTicks, scaleX, scaleY, seriesDomain, windowFrom } from '../lib/format';

describe('KPI definitions', () => {
  it('has the 8 KPIs with completion and verified side by side (#1, #2)', () => {
    expect(KPI_DEFS.map((d) => d.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(KPI_DEFS[0]!.id).toBe('taskCompletionRate');
    expect(KPI_DEFS[1]!.id).toBe('verifiedSuccessRate');
    expect(KPI_DEFS[0]!.better).toBe('track'); // completion is tracked, never a goal
  });
  it('formats each KPI kind and keeps unknowns distinct from zero', () => {
    expect(formatKpi('rate', 0.5)).toBe('50%');
    expect(formatKpi('rate', 0)).toBe('0%');
    expect(formatKpi('rate', null)).toBe('—');
    expect(formatKpi('usd', 1.234)).toBe('$1.23');
    expect(formatKpi('minutes', 90)).toBe('90m');
  });
  it('gap series per point', () => {
    expect(gapSeries([{ taskCompletionRate: 0.8, verifiedSuccessRate: 0.5 }, { taskCompletionRate: null, verifiedSuccessRate: 0.5 }])).toEqual([0.3, null]);
    expect(falseCompletionGap(0.4, 0.6)).toBe(-0.2);
  });
  it('intervention breakdown keeps every reason (zero rows visible)', () => {
    const rows = interventionBreakdown({ SPEC_GAP: 3, OTHER: 1 });
    expect(rows).toHaveLength(8);
    expect(rows[0]).toEqual({ reason: 'SPEC_GAP', count: 3, share: 0.75 });
  });
});

describe('chart math', () => {
  it('scales points into the padded box', () => {
    expect(scaleY(0, 100, 10, [0, 1])).toBe(90);
    expect(scaleY(1, 100, 10, [0, 1])).toBe(10);
    expect(scaleX(0, 3, 100, 10)).toBe(10);
    expect(scaleX(2, 3, 100, 10)).toBe(90);
    expect(scaleX(0, 1, 100, 10)).toBe(50);
  });
  it('band path spans runs where both series are known and splits at gaps', () => {
    const d = bandPath([0.8, 0.9, null, 0.7, 0.6], [0.5, 0.6, 0.4, 0.5, 0.5], 100, 100, 0, [0, 1]);
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d.match(/Z/g)).toHaveLength(2);
    expect(bandPath([0.5], [0.4], 100, 100, 0, [0, 1])).toBe(''); // a single point has no area
  });
  it('nice ticks', () => {
    expect(niceTicks(0, 1, 4)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(niceTicks(0, 7, 4)).toEqual([0, 2, 4, 6]); // ticks stay inside the domain
    expect(niceTicks(3, 3)).toEqual([3]);
    expect(niceTicks(Number.NaN, 1)).toEqual([]);
  });
  it('domains: rates pinned to [0,1], others from data starting at 0', () => {
    expect(seriesDomain([0.2, 0.3], 'rate')).toEqual([0, 1]);
    expect(seriesDomain([2, null, 5])).toEqual([0, 5]);
    expect(seriesDomain([null])).toEqual([0, 1]);
    expect(seriesDomain([0, 0])).toEqual([0, 1]);
  });
  it('window presets', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    expect(windowFrom('7d', now)).toEqual({ key: '7d', from: '2026-11-24T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' });
    expect(windowFrom('bogus', now).key).toBe('30d');
  });
});
