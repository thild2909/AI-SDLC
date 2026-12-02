/** Testing & QA page logic: evidence → categories, never counting skipped / not_run as passed. */
import { describe, expect, it } from 'vitest';
import { categoryOf, categorySummaries, pickEvidenceIds, qaEvidenceRows } from '../lib/testing';

const ev = (evidenceId: string, method: string, result: string, createdAt = '2026-01-01T00:00:00Z') => ({ evidenceId, method, result, createdAt });

describe('testing & QA evidence', () => {
  it('maps evidence methods to QA categories', () => {
    expect(categoryOf('unit_test')).toBe('tests');
    expect(categoryOf('unit:AC-1')).toBeNull(); // harness check ids are normalised to methods by the platform; raw `unit` is not a method
    expect(categoryOf('e2e')).toBe('tests');
    expect(categoryOf('secrets_scan')).toBe('security');
    expect(categoryOf('visual_diff')).toBe('visual');
    expect(categoryOf('performance')).toBe('perf');
    expect(categoryOf('k6_load')).toBe('perf');
    expect(categoryOf('typecheck')).toBe('static');
    expect(categoryOf('review')).toBeNull();
  });

  it('dedups, sorts newest first and summarises without treating not_run as a pass', () => {
    const rows = qaEvidenceRows([
      { workItemId: 'w1', title: 'A', evidence: [ev('e1', 'unit_test', 'passed', '2026-01-02T00:00:00Z'), ev('e2', 'e2e', 'not_run'), ev('e3', 'review', 'passed')] },
      { workItemId: 'w2', title: 'B', evidence: [ev('e1', 'unit_test', 'passed'), ev('e4', 'sast', 'failed', '2026-01-03T00:00:00Z')] },
    ]);
    expect(rows.map((r) => r.evidenceId)).toEqual(['e4', 'e1', 'e2']);
    const s = Object.fromEntries(categorySummaries(rows).map((c) => [c.id, c]));
    expect(s.tests).toMatchObject({ total: 2, passed: 1, notAPass: 1, status: 'incomplete' });
    expect(s.security).toMatchObject({ total: 1, failed: 1, status: 'failed' });
    expect(s.visual).toMatchObject({ total: 0, status: 'none' });
  });

  it('picks evidence ids round-robin under a cap', () => {
    const p = pickEvidenceIds([{ workItemId: 'w1', evidenceIds: ['a', 'b', 'c', 'a'] }, { workItemId: 'w2', evidenceIds: ['x'] }], 3);
    expect(p.get('w1')).toEqual(['a', 'b']);
    expect(p.get('w2')).toEqual(['x']);
  });
});
