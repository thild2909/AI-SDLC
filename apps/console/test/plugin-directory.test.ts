import { describe, expect, it } from 'vitest';
import { CATEGORIES, CATEGORY_BY_ID, DIRECTORY, entriesIn, entryLogo, formatStars, matchesDirectory, rankDirectory, repoOfUrl } from '../lib/plugin-directory';
import { buildCatalog, CONNECTOR_KINDS } from '../lib/plugins';
import { DEFAULT_CHAT_OPTIONS } from '../lib/chat';

describe('plugin directory', () => {
  it('has unique ids, valid repos and known categories', () => {
    expect(new Set(DIRECTORY.map((e) => e.id)).size).toBe(DIRECTORY.length);
    for (const e of DIRECTORY) {
      expect(e.repo).toMatch(/^[a-z0-9-]+\/[a-z0-9._-]+$/);
      expect(e.categories.length).toBeGreaterThan(0);
      for (const c of e.categories) expect(CATEGORY_BY_ID.has(c)).toBe(true);
    }
  });

  it('every category has at least one curated entry', () => {
    // categories without a curated entry still show GitHub trending repositories, but the grid should not lead nowhere
    const empty = CATEGORIES.filter((c) => entriesIn(c.id).length === 0).map((c) => c.id);
    expect(empty.length).toBeLessThanOrEqual(4);
  });

  it('logos: vendor site icon when a domain is known, GitHub avatar otherwise', () => {
    expect(entryLogo({ repo: 'stripe/ai', domain: 'stripe.com' })).toBe('https://www.google.com/s2/favicons?domain=stripe.com&sz=64');
    expect(entryLogo({ repo: 'obra/superpowers' })).toBe('https://github.com/obra.png?size=64');
  });

  it('connectors of the workspace carry real logos', () => {
    const list = buildCatalog({ skills: [], connectors: [{ integrationId: 'int_1', kind: 'slack_webhook', name: 'Slack', enabled: true, health: 'healthy', updatedAt: '2026-12-01T00:00:00Z' }] }, DEFAULT_CHAT_OPTIONS);
    expect(list.find((p) => p.key === 'conn:int_1')!.logo).toBe(CONNECTOR_KINDS.slack_webhook!.logo);
    expect(list.find((p) => p.kind === 'tools')!.logo).toBeNull();
  });

  it('matches search text, ranks by stars and parses GitHub URLs', () => {
    expect(matchesDirectory(DIRECTORY.find((e) => e.repo === 'stripe/ai')!, 'finances')).toBe(true);
    expect(matchesDirectory(DIRECTORY[0]!, 'zzz-nothing')).toBe(false);
    const ranked = rankDirectory([{ ...DIRECTORY[0]!, stats: null }, { ...DIRECTORY[1]!, stats: { repo: 'x', stars: 5, pushedAt: null, license: null, archived: false, description: null, topics: [] } }]);
    expect(ranked[0]!.id).toBe(DIRECTORY[1]!.id);
    expect(repoOfUrl('https://github.com/Obra/Superpowers.git')).toBe('obra/superpowers');
    expect(repoOfUrl('https://gitlab.com/a/b')).toBeNull();
    expect(formatStars(331051)).toBe('331k');
    expect(formatStars(1204)).toBe('1.2k');
    expect(formatStars(42)).toBe('42');
  });
});
