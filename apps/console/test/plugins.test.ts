import { describe, expect, it } from 'vitest';
import { DEFAULT_CHAT_OPTIONS, normalizeOptions } from '../lib/chat';
import { buildCatalog, filterPlugins, MAX_CHAT_SKILLS, mostUsed, SKILL_ID_RE, sortPlugins, parseSkillFile, skillsPromptBlock, skillSlug, togglePlugin, type SkillLite } from '../lib/plugins';

const skill = (id: string, over: Partial<SkillLite> = {}): SkillLite => ({ skillId: id, title: id.toUpperCase(), summary: `About ${id}`, status: 'active', source: 'builtin', version: '1.0.0', roles: ['developer'], hasDraft: false, keywords: [], ...over });

describe('plugin catalog', () => {
  const opts = { ...DEFAULT_CHAT_OPTIONS, plugins: ['work' as const], skills: ['tdd'] };
  const list = buildCatalog({
    skills: [skill('tdd'), skill('terraform', { source: 'tenant', hasDraft: true, keywords: ['iac'] }), skill('old', { status: 'deprecated' }), skill('fresh', { status: null, version: null })],
    connectors: [{ integrationId: 'int_1', kind: 'jira', name: 'Jira Cloud', enabled: true, health: 'unhealthy', updatedAt: '2026-12-01T00:00:00Z' }, { integrationId: 'int_2', kind: 'mcp_server', name: 'Docs', enabled: false, health: 'unknown', updatedAt: '2026-12-01T00:00:00Z' }],
  }, opts);

  it('merges tools, connectors and skills with on / attention / self-toggle', () => {
    const by = Object.fromEntries(list.map((p) => [p.key, p]));
    expect(by['tools:work']).toMatchObject({ on: true, selfToggle: true, builtin: true });
    expect(by['tools:kpis']!.on).toBe(false);
    expect(by['conn:int_1']).toMatchObject({ on: true, selfToggle: false, attention: 'Connection test failing', by: 'Jira' });
    expect(by['skill:tdd']).toMatchObject({ on: true, selfToggle: true });
    expect(by['skill:terraform']).toMatchObject({ on: false, builtin: false, by: 'Your organization', attention: 'New draft waiting for activation' });
    expect(by['skill:old']).toMatchObject({ selfToggle: false, attention: 'Deprecated' });
    expect(by['skill:fresh']).toMatchObject({ selfToggle: false, on: false, attention: 'Draft only: needs activation' });
  });

  it('filters by tab, query (incl. keywords), status and source', () => {
    expect(filterPlugins(list, { tab: 'skills' }).every((p) => p.kind === 'skill')).toBe(true);
    expect(filterPlugins(list, { tab: 'connectors' }).some((p) => p.kind === 'skill')).toBe(false);
    expect(filterPlugins(list, { q: 'iac' }).map((p) => p.id)).toEqual(['terraform']);
    expect(filterPlugins(list, { status: 'attention' }).map((p) => p.id).sort()).toEqual(['fresh', 'int_1', 'old', 'terraform']);
    expect(filterPlugins(list, { source: 'organization', tab: 'skills' }).map((p) => p.id)).toEqual(['terraform']);
    expect(filterPlugins(list, { status: 'on' }).map((p) => p.key)).toEqual(['tools:work', 'conn:int_1', 'skill:tdd']);
  });

  it('toggles tools and skills (skills capped), never connectors', () => {
    expect(togglePlugin(opts, { kind: 'tools', id: 'kpis' }).plugins).toEqual(['work', 'kpis']);
    expect(togglePlugin(opts, { kind: 'skill', id: 'tdd' }).skills).toEqual([]);
    const full = { ...opts, skills: Array.from({ length: MAX_CHAT_SKILLS }, (_, i) => `s${i}x`) };
    expect(togglePlugin(full, { kind: 'skill', id: 'more' })).toBe(full);
    expect(togglePlugin(opts, { kind: 'connector', id: 'int_1' })).toBe(opts);
  });

  it('chat options keep valid, unique skill ids only (max 6)', () => {
    expect(normalizeOptions({ skills: ['tdd', 'tdd', 'Bad Id', 'x', 'a.b-c'] }).skills).toEqual(['tdd', 'a.b-c']);
    expect(normalizeOptions({ skills: Array.from({ length: 9 }, (_, i) => `skill${i}`) }).skills).toHaveLength(6);
    expect(normalizeOptions(null).skills).toEqual([]);
  });
});

describe('skill files', () => {
  it('parses heading, summary, marker and front matter', () => {
    const r = parseSkillFile('Flaky Test Triage.md', '# Flaky test triage\r\n\r\nFind and fix flaky tests.\r\n\r\n<!-- msn:skill version=1.2.0 keywords="flaky, retry" paths="test/**" -->\r\n\r\n## Steps\r\n1. Re-run');
    expect(r).toMatchObject({ skillId: 'flaky-test-triage', title: 'Flaky test triage', summary: 'Find and fix flaky tests.', version: '1.2.0', keywords: ['flaky', 'retry'], paths: ['test/**'] });
    expect(parseSkillFile('x.md', '---\nname: Release notes\ndescription: "Write release notes"\nid: release-notes\n---\nBody here')).toMatchObject({ skillId: 'release-notes', title: 'Release notes', summary: 'Write release notes', body: 'Body here' });
  });
  it('rejects files that cannot be skills', () => {
    expect(parseSkillFile('a.md', '   ')).toBe('the file is empty');
    expect(parseSkillFile('ok.md', 'no title here')).toMatch(/title/);
    expect(parseSkillFile('ok.md', '# T\n\nS\n<!-- msn:skill version=v2 -->')).toMatch(/semantic/);
    expect(parseSkillFile('!.md', '# T\n\nS')).toMatch(/skill id/);
    expect(parseSkillFile('big.md', `# T\n\n${'x'.repeat(20_001)}`)).toMatch(/20,000/);
  });
  it('slugs', () => { expect(skillSlug('TDD Workflow.md')).toBe('tdd-workflow'); expect(skillSlug('  Über__Skill  ')).toBe('uber-skill'); });
});

describe('assistant skills prompt', () => {
  it('wraps each skill and cuts bodies to the shared budget', () => {
    expect(skillsPromptBlock([])).toBe('');
    const b = skillsPromptBlock([{ skillId: 'a', title: 'A "q"', version: '1.0.0', body: 'x'.repeat(100) }, { skillId: 'b', title: 'B', version: '2.0.0', body: 'short' }], 100);
    expect(b).toContain('<skill id="a" version="1.0.0" title="A \'q\'">');
    expect(b).toContain('[skill truncated]');
    expect(b).toContain('short');
    expect(b).toMatch(/never override the rules/);
  });
});

describe('most used first', () => {
  const opts = { ...DEFAULT_CHAT_OPTIONS, skills: [] };
  const list = buildCatalog({
    skills: [skill('tdd', { uses: 3, lastUsedAt: '2026-11-30T00:00:00Z' }), skill('adr-writing', { uses: 9, lastUsedAt: '2026-11-01T00:00:00Z' }),
      skill('team/release-notes', { source: 'tenant', uses: 0 })],
    connectors: [{ integrationId: 'int_1', kind: 'jira', name: 'Jira', enabled: true, health: 'healthy', updatedAt: 'x', uses30d: 5, lastUsedAt: '2026-12-01T00:00:00Z' }],
  }, opts);

  it('sorts by uses, then recency, then on, then name; Most used only lists used plugins', () => {
    expect(sortPlugins(list).slice(0, 3).map((p) => p.id)).toEqual(['adr-writing', 'int_1', 'tdd']);
    expect(sortPlugins(list, 'recent')[0]!.id).toBe('int_1');
    expect(sortPlugins(list, 'name')[0]!.name).toBe('ADR-WRITING');
    expect(mostUsed(list).map((p) => p.id)).toEqual(['adr-writing', 'int_1', 'tdd']);
    expect(list.find((p) => p.id === 'team/release-notes')).toMatchObject({ from: 'team', uses: 0 });
  });

  it('accepts marketplace (namespaced) skill ids everywhere', () => {
    expect(SKILL_ID_RE.test('team/release-notes')).toBe(true);
    expect(SKILL_ID_RE.test('team/../x')).toBe(false);
    expect(SKILL_ID_RE.test('a/b/c')).toBe(false);
    expect(normalizeOptions({ skills: ['team/release-notes'] }).skills).toEqual(['team/release-notes']);
  });
});
