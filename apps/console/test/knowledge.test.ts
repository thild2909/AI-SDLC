/** Knowledge console logic: domain grouping by SDLC stage, the role × domain grid, JSON content parsing. */
import { describe, expect, it } from 'vitest';
import { accessGrid, domainsByStage, humanize, parseContent, type KnowledgeDomain } from '../lib/knowledge';

const d = (domainId: string, stageNo: number, stage: string, position: number) => ({ domainId, stageNo, stage, title: domainId, description: '', examples: [], position }) as unknown as KnowledgeDomain;

describe('knowledge console logic', () => {
  it('groups domains by SDLC stage in stage then position order', () => {
    const g = domainsByStage([d('data', 4, 'development', 8), d('business', 1, 'requirement', 1), d('codebase', 4, 'development', 7), d('requirement', 1, 'requirement', 2)]);
    expect(g.map((x) => `${x.stageNo}:${x.domains.map((y) => y.domainId).join(',')}`)).toEqual(['1:business,requirement', '4:codebase,data']);
  });

  it('builds the role × domain grid', () => {
    const g = accessGrid([{ role: 'qa', domainId: 'testing', access: 'write' }, { role: 'qa', domainId: 'codebase', access: 'read' }]);
    expect(g.get('qa')?.get('testing')).toBe('write');
    expect(g.get('qa')?.get('security')).toBeUndefined();
  });

  it('parses the JSON content editor (objects only, empty = {})', () => {
    expect(parseContent('')).toEqual({ ok: true, value: {} });
    expect(parseContent('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseContent('[1]').ok).toBe(false);
    expect(parseContent('{nope').ok).toBe(false);
    expect(humanize('technical_decision')).toBe('Technical decision');
  });
});
