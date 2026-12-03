import { describe, expect, it } from 'vitest';
import { buildTierOverride, chatModels, chatTiers, describeTierChange, tierList, tierOptions } from '../lib/model-tiers';

const base = { 'msn-fast': ['deepseek-flash'], 'msn-balanced': ['deepseek-flash'], 'msn-frontier': ['deepseek-v4-pro', 'deepseek-flash'] };

describe('agent model routing', () => {
  it('lists chat tiers in fast → balanced → frontier order and skips embeddings', () => {
    const t = chatTiers({ 'msn-frontier': { mode: 'chat', models: ['a'] }, 'msn-embed': { mode: 'embedding', models: ['e'] }, 'msn-fast': { mode: 'chat', models: ['b'] }, 'msn-balanced': { mode: 'chat', models: ['c'] } });
    expect(t.map((x) => x.id)).toEqual(['msn-fast', 'msn-balanced', 'msn-frontier']);
  });

  it('offers the logical models of usable chat deployments once', () => {
    expect(chatModels([
      { id: 'deepseek/deepseek-v4-pro', model: 'deepseek-v4-pro', logical_model: 'deepseek-v4-pro', mode: 'chat' },
      { id: 'deepseek/x', model: 'x', logical_model: 'deepseek-flash', mode: 'chat' },
      { id: 'other/y', model: 'y', logical_model: 'deepseek-flash', mode: 'chat', configured: true },
      { id: 'local/raw', model: 'raw', logical_model: null, mode: 'chat' },
      { id: 'oai/gpt', model: 'gpt', logical_model: 'gpt', mode: 'chat', configured: false },
      { id: 'off/m', model: 'm', logical_model: 'm', mode: 'chat', enabled: false },
      { id: 'e/emb', model: 'emb', logical_model: null, mode: 'embedding' },
    ])).toEqual(['deepseek-flash', 'deepseek-v4-pro', 'local/raw']);
  });

  it('always offers the models a tier lists today', () => {
    expect(tierOptions(['deepseek-flash'], ['deepseek/old', 'deepseek-flash'])).toEqual(['deepseek-flash', 'deepseek/old']);
  });

  it('builds primary + distinct fallback', () => {
    expect(tierList('deepseek-flash', '')).toEqual(['deepseek-flash']);
    expect(tierList('deepseek-flash', 'deepseek-flash')).toEqual(['deepseek-flash']);
    expect(tierList('deepseek-flash', 'deepseek-v4-pro')).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  });

  it('records only tiers that differ from the base and keeps the rest of the active override', () => {
    const active = { tiers: { 'msn-fast': ['deepseek-v4-pro'] }, disabled_deployments: ['deepseek/old'], note: 'keep' };
    const o = buildTierOverride(active, { 'msn-fast': ['deepseek-flash'], 'msn-frontier': ['deepseek-flash'] }, base);
    expect(o).toEqual({ tiers: { 'msn-frontier': ['deepseek-flash'] }, disabled_deployments: ['deepseek/old'], note: 'keep' });
  });

  it('starts from an empty override when none is active', () => {
    expect(buildTierOverride(null, { 'msn-frontier': ['deepseek-flash'] }, base)).toEqual({ tiers: { 'msn-frontier': ['deepseek-flash'] } });
  });

  it('summarises only the tiers that change', () => {
    const cur = { 'msn-fast': ['deepseek-flash'], 'msn-frontier': ['deepseek-v4-pro', 'deepseek-flash'] };
    expect(describeTierChange({ 'msn-fast': ['deepseek-flash'], 'msn-frontier': ['deepseek-flash'] }, cur)).toBe('Agent models · Frontier: deepseek-flash');
    expect(describeTierChange(cur, cur)).toBe('');
  });
});
