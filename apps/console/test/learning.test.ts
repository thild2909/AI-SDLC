/** Learning & evaluation view-models: effectiveness normalisation/verdicts, Loop C actions, benchmark report parsing. */
import { describe, expect, it } from 'vitest';
import {
  effectVerdict, effectivenessSummary, gateLabel, kpiDelta, loopCActions, normalizeCandidate, normalizeCandidates, normalizeEffectiveness,
  normalizeReportSummary, normalizeReports, pipelineStep, reportTasks, sortByImpact,
} from '../lib/learning';

describe('learning effectiveness', () => {
  it('reads the AI MemoryEffect shape (camelCase, byRole)', () => {
    const [m] = normalizeEffectiveness({ items: [{ memoryId: 'm1', injectedRuns: 10, injectedSuccesses: 8, successRateWith: 0.8, baseline: 0.6, uplift: 0.2,
      byRole: [{ memoryId: 'm1', role: 'developer', injectedRuns: 10, injectedSuccesses: 8, successRateWith: 0.8, roleSuccessRate: 0.6, uplift: 0.2 }] }] });
    expect(m).toMatchObject({ memoryId: 'm1', injectedRuns: 10, uplift: 0.2 });
    expect(m!.byRole[0]).toMatchObject({ role: 'developer', roleSuccessRate: 0.6 });
  });

  it('folds legacy per-role rows into one memory with a runs-weighted baseline', () => {
    const [m] = normalizeEffectiveness([
      { memory_id: 'm1', role: 'developer', injected_runs: 3, injected_successes: 3, success_rate_with: 1, role_success_rate: 0.5 },
      { memory_id: 'm1', role: 'qa', injected_runs: 1, injected_successes: 0, success_rate_with: 0, role_success_rate: 0.9 },
    ]);
    expect(m!.injectedRuns).toBe(4);
    expect(m!.successRateWith).toBeCloseTo(0.75);
    expect(m!.baseline).toBeCloseTo((0.5 * 3 + 0.9) / 4);
    expect(m!.uplift).toBeCloseTo(0.75 - 0.6);
  });

  it('keeps missing rates null (never 0) and drops rows without an id', () => {
    const rows = normalizeEffectiveness({ items: [{ memoryId: 'm1', injectedRuns: 0, byRole: [] }, { role: 'x' }, 'junk'] });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.successRateWith).toBeNull();
    expect(effectVerdict(rows[0]!)).toBe('insufficient');
  });

  it('classifies, summarises and puts harmful learnings first', () => {
    const rows = normalizeEffectiveness({ items: [
      { memoryId: 'good', injectedRuns: 10, uplift: 0.3, byRole: [] },
      { memoryId: 'bad', injectedRuns: 5, uplift: -0.2, byRole: [] },
      { memoryId: 'flat', injectedRuns: 5, uplift: 0.01, byRole: [] },
      { memoryId: 'new', injectedRuns: 1, uplift: 0.5, byRole: [] },
    ] });
    expect(sortByImpact(rows).map((r) => r.memoryId)).toEqual(['bad', 'good', 'flat', 'new']);
    const s = effectivenessSummary(rows);
    expect(s).toMatchObject({ learnings: 4, helps: 1, hurts: 1, neutral: 1, insufficient: 1, injectedRuns: 21 });
    expect(s.weightedUplift).toBeCloseTo((3 - 1 + 0.05 + 0.5) / 21);
  });
});

const cand = (over: Record<string, unknown> = {}) => ({
  candidate_id: 'c1', tenant_id: 't', kind: 'skill', target: 'skill:review', base_version: 2, payload: { skill_id: 'review' }, touched_paths: [],
  source_tenants: ['t'], proposed_by: 'loop:a', state: 'proposed', shadow: { runs: 0, divergences: 0, safety_incidents: 0 }, evaluation: null, approval: null,
  rejection_reason: null, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', active_version: 1, ...over,
});

describe('Loop C', () => {
  it('normalises the snake_case admin payload (+ audit trail)', () => {
    const c = normalizeCandidate({ ...cand({ state: 'evaluated', evaluation: { passed: true, baseline_report_id: 'r0', candidate_report_id: 'r1', verified_baseline: 0.5, verified_candidate: 0.6, uplift: 0.1, gate_exit_code: 0, reasons: [] } }),
      audit: [{ event: 'evaluated', actor: 'loop', at: '2026-01-02T00:00:00Z', detail: { passed: true } }] })!;
    expect(c).toMatchObject({ candidateId: 'c1', target: 'skill:review', baseVersion: 2, activeVersion: 1, state: 'evaluated' });
    expect(c.evaluation).toMatchObject({ passed: true, uplift: 0.1, candidateReportId: 'r1' });
    expect(c.audit).toHaveLength(1);
    expect(normalizeCandidates({ items: [cand(), { nope: 1 }] })).toHaveLength(1);
  });

  it('offers only the next step LoopC can accept', () => {
    const at = (over: Record<string, unknown>) => loopCActions(normalizeCandidate(cand(over))!);
    expect(at({})).toMatchObject({ approve: false, adopt: false, rollback: false });
    expect(at({ state: 'shadow', shadow: { runs: 2, divergences: 0, safety_incidents: 0 } }).approve).toBe(false);
    expect(at({ state: 'evaluated', evaluation: { passed: false, uplift: -0.1, reasons: ['regressed'] } })).toMatchObject({ approve: false, adopt: false });
    expect(at({ state: 'evaluated', evaluation: { passed: true, uplift: 0.1 } })).toMatchObject({ approve: true, adopt: false });
    expect(at({ state: 'approved', approval: { owner: 'u', approved: true, at: 'x' } })).toMatchObject({ approve: false, adopt: true });
    expect(at({ state: 'adopted' })).toMatchObject({ adopt: false, rollback: true });
    expect(at({ state: 'rejected' })).toMatchObject({ approve: false, adopt: false, rollback: false });
    expect(pipelineStep('evaluated')).toBe(2);
    expect(pipelineStep('rolled_back')).toBe(-1);
  });
});

const report = (id: string, kpis: Record<string, number | null>, over: Record<string, unknown> = {}) => ({
  report_id: id, metadata: { run_id: id, started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T01:00:00Z', config: 'core', revision: 'abc', model: { primary: 'claude' }, trials: 3, heldout: true, simulated: false, cost: { total_usd: 4.5 } },
  kpis, per_task: [{ id: 'T-1', version: 1, category: 'bugfix', trials: 3, verified: 2, claimed: 3, rubric: {}, hard_checks: {}, cost_usd: 1.5, interventions: 0, tool_call_accuracy: 0.9 }], ...over,
});

describe('benchmark reports', () => {
  it('reads a full BenchmarkReport (snake_case, metadata) and a list summary', () => {
    const r = normalizeReportSummary(report('r1', { verified_success_rate: 0.66, task_completion_rate: 1, cost_per_verified_task_usd: 2.25 }))!;
    expect(r).toMatchObject({ reportId: 'r1', config: 'core', heldout: true, simulated: false, model: 'claude', trials: 3, tasks: 1, costUsd: 4.5 });
    expect(r.kpis.verifiedSuccessRate).toBe(0.66);
    expect(r.kpis.regressionRate).toBeNull();
    const list = normalizeReports({ items: [{ reportId: 'r2', config: 'core', gateExitCode: 0, createdAt: '2026-01-02T00:00:00Z', kpis: { verifiedSuccessRate: 0.7 } }, { no: 'id' }] });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ reportId: 'r2', gateExitCode: 0 });
    expect(reportTasks(report('r1', {}))[0]).toMatchObject({ id: 'T-1', verified: 2, trials: 3, costUsd: 1.5, toolCallAccuracy: 0.9 });
  });

  it('compares KPIs with direction-aware "better"', () => {
    const a = normalizeReportSummary(report('a', { verified_success_rate: 0.5, false_completion_rate: 0.2, cost_per_verified_task_usd: 3 }))!;
    const b = normalizeReportSummary(report('b', { verified_success_rate: 0.6, false_completion_rate: 0.3, cost_per_verified_task_usd: 2 }))!;
    const d = Object.fromEntries(kpiDelta(a, b).map((x) => [x.key, x]));
    expect(d.verifiedSuccessRate).toMatchObject({ better: true });
    expect(d.verifiedSuccessRate!.delta).toBeCloseTo(0.1);
    expect(d.falseCompletionRate!.better).toBe(false);
    expect(d.costPerVerifiedTaskUsd!.better).toBe(true);
    expect(d.regressionRate).toMatchObject({ delta: null, better: null });
  });

  it('labels gate exit codes', () => {
    expect(gateLabel(0).tone).toBe('ok');
    expect(gateLabel(3).label).toBe('invalid report');
    expect(gateLabel(1).tone).toBe('bad');
    expect(gateLabel(null).tone).toBe('muted');
  });
});
