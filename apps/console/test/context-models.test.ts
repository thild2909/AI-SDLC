import { describe, expect, it } from 'vitest';
import {
  droppedByReason, editorErrors, formatMs, formatTokens, healthTone, parseOverride, parseTab, pct, shareTokens, sourceRows, spendRows, totalShare, updateSource,
  type EditorTemplate,
} from '../lib/context-models';
import { NAV } from '../lib/nav';

const tpl = (): EditorTemplate => ({
  template_id: 'developer.feature', version: 3, agent_role: 'developer', task_type: 'feature', title: 'Dev', system_share: 0.1, reserve_share: 0.2, token_budget: 10_000,
  sources: [
    { source: 'requirement', enabled: true, required: true, priority: 100, budget_share: 0.2, min_score: 0, ranking: 'position', compression: 'none' },
    { source: 'code', enabled: true, required: false, priority: 90, budget_share: 0.3, min_score: 0, ranking: 'score', compression: 'truncate' },
    { source: 'memory', enabled: true, required: false, priority: 80, budget_share: 0.2, min_score: 0.3, ranking: 'score', compression: 'summarize' },
  ],
});

describe('context-models console logic', () => {
  it('nav has the module right after Harness, not marked preview', () => {
    const ops = NAV.find((g) => g.id === 'ops')!.links;
    const i = ops.findIndex((l) => l.href === '/context-models');
    expect(ops[i]).toMatchObject({ label: 'Context & Models', icon: 'models' });
    expect(ops[i]!.status).toBeUndefined();
    expect(ops[i - 1]!.href).toBe('/harness');
  });
  it('parses tabs', () => {
    expect(parseTab('usage')).toBe('usage');
    expect(parseTab('nope')).toBe('templates');
    expect(parseTab(undefined)).toBe('templates');
  });
  it('editor: share totals, validation, disabling zeroes the share', () => {
    const t = tpl();
    expect(totalShare(t)).toBe(0.8);
    expect(editorErrors(t)).toEqual([]);
    expect(shareTokens(t, 0.3)).toBe(2400);
    const over = updateSource(t, 'code', { budget_share: 0.6 });
    expect(editorErrors(over)[0]).toMatch(/110%/);
    expect(editorErrors(updateSource(t, 'memory', { priority: 90 }))[0]).toMatch(/Priority 90/);
    expect(editorErrors(updateSource(t, 'requirement', { required: false }))).toContain('The requirement source must stay enabled and required.');
    expect(editorErrors(updateSource(t, 'code', { compression: 'digest' }))[0]).toMatch(/digest/);
    const off = updateSource(t, 'code', { enabled: false });
    expect(off.sources[1]).toMatchObject({ enabled: false, budget_share: 0 });
    expect(editorErrors(off)).toEqual([]);
    expect(editorErrors(updateSource(t, 'code', { budget_share: 0 }))[0]).toMatch(/above 0/);
  });
  it('manifest helpers', () => {
    expect(droppedByReason([{ reason: 'stale', tokens: 5 }, { reason: 'over_budget', tokens: 10 }, { reason: 'stale', tokens: 7 }]))
      .toEqual([{ reason: 'stale', count: 2, tokens: 12 }, { reason: 'over_budget', count: 1, tokens: 10 }]);
    expect(sourceRows([{ source: 'code', budget: 100, used: 50 }, { source: 'docs', budget: 0, used: 0 }, { source: 'system', budget: 0, used: 10 }]))
      .toEqual([{ label: 'Code (code intel)', value: 50, share: 0.5 }, { label: 'System (policy + role)', value: 10, share: 1 }]);
  });
  it('health tones, formatting, chart rows, override parsing', () => {
    expect([healthTone('healthy'), healthTone('degraded'), healthTone('down'), healthTone('unhealthy'), healthTone('unconfigured')]).toEqual(['ok', 'warn', 'bad', 'bad', 'muted']);
    expect([formatTokens(950), formatTokens(12_300), formatTokens(2_500_000), formatTokens(null)]).toEqual(['950', '12.3k', '2.5M', '—']);
    expect([formatMs(120), formatMs(2500), pct(0.1234), pct(null)]).toEqual(['120 ms', '2.50 s', '12.3%', '—']);
    expect(spendRows([{ key: 'a', costUsd: 2, share: 0.5 }, { key: 'b', costUsd: 1, share: 0.25 }], 1)).toEqual([{ label: 'a', value: 2, share: 0.5 }]);
    expect(parseOverride('{"tiers":{}}')).toEqual({ ok: true, value: { tiers: {} } });
    expect(parseOverride('[]').ok).toBe(false);
    expect(parseOverride('{').ok).toBe(false);
  });
});
