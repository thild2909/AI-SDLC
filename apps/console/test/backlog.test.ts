import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_MAX_BYTES, PARENT_LEVELS, attachmentProblem, comparator, comparePriority, defaultSourceKind, flattenTree, formatBytes, isContainer, needsConsoleExtraction, sortTree, storiesOf, toBase64,
} from '../lib/backlog';

const item = (workItemId: string, over: Partial<{ priority: string | null; valueScore: number | null; createdAt: string; status: string }> = {}) => ({
  workItemId, priority: null, valueScore: null, createdAt: '2026-01-01T00:00:00.000Z', status: 'intake', ...over,
});
interface N { item: ReturnType<typeof item>; level: string; dependsOn: string[]; rollup: null; children: N[] }
const node = (i: ReturnType<typeof item>, level: string, children: N[] = []): N => ({ item: i, level, dependsOn: [], rollup: null, children });

describe('backlog helpers', () => {
  it('priority order matches the platform: MoSCoW, value, oldest', () => {
    const xs = [item('a'), item('b', { priority: 'could' }), item('c', { priority: 'must', valueScore: 1 }), item('d', { priority: 'must', valueScore: 9 }), item('e', { priority: 'wont' })];
    expect([...xs].sort(comparePriority).map((x) => x.workItemId)).toEqual(['d', 'c', 'b', 'e', 'a']);
    expect([...xs].sort(comparator('value')).map((x) => x.workItemId)).toEqual(['d', 'c', 'b', 'e', 'a']);
    const dated = [item('old', { createdAt: '2026-01-01T00:00:00.000Z' }), item('new', { createdAt: '2026-02-01T00:00:00.000Z' })];
    expect([...dated].sort(comparator('created')).map((x) => x.workItemId)).toEqual(['new', 'old']);
  });

  it('sortTree re-sorts every level; flattenTree keeps depth; storiesOf collects leaves', () => {
    const tree = [node(item('e1', { priority: 'could' }), 'epic', [node(item('s1'), 'story'), node(item('s2', { priority: 'must' }), 'story')]), node(item('e2', { priority: 'must' }), 'epic')];
    const sorted = sortTree(tree, 'priority');
    expect(sorted.map((n) => n.item.workItemId)).toEqual(['e2', 'e1']);
    expect(sorted[1]!.children.map((n) => n.item.workItemId)).toEqual(['s2', 's1']);
    expect(tree[0]!.children.map((n) => n.item.workItemId)).toEqual(['s1', 's2']);
    expect(flattenTree(sorted).map((x) => `${x.node.item.workItemId}@${x.depth}`)).toEqual(['e2@0', 'e1@0', 's2@1', 's1@1']);
    expect(storiesOf(sorted).map((n) => n.item.workItemId)).toEqual(['s2', 's1']);
  });

  it('hierarchy rules mirror the platform', () => {
    expect(PARENT_LEVELS.epic).toEqual([]);
    expect(PARENT_LEVELS.feature).toEqual(['epic']);
    expect(PARENT_LEVELS.story).toEqual(['epic', 'feature']);
    expect([isContainer('epic'), isContainer('feature'), isContainer('story'), isContainer(null)]).toEqual([true, true, false, false]);
  });

  it('attachment checks, source kind defaults, console extraction, base64', () => {
    expect(attachmentProblem({ name: 'notes.md', size: 10 })).toBeNull();
    expect(attachmentProblem({ name: 'run.exe', size: 10 })).toMatch(/not allowed/);
    expect(attachmentProblem({ name: 'a.pdf', size: 0 })).toMatch(/empty/);
    expect(attachmentProblem({ name: 'a.pdf', size: ATTACHMENT_MAX_BYTES + 1 })).toMatch(/larger/);
    expect(defaultSourceKind('thread.eml')).toBe('email');
    expect(defaultSourceKind('meeting-notes.txt')).toBe('meeting_notes');
    expect(defaultSourceKind('call.vtt')).toBe('meeting_notes');
    expect(defaultSourceKind('brief.pdf')).toBe('document');
    expect([needsConsoleExtraction('a.PDF'), needsConsoleExtraction('b.docx'), needsConsoleExtraction('c.md')]).toEqual([true, true, false]);
    expect(toBase64(new TextEncoder().encode('héllo').buffer as ArrayBuffer)).toBe(Buffer.from('héllo').toString('base64'));
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(toBase64(big.buffer)).toBe(Buffer.from(big).toString('base64'));
    expect([formatBytes(512), formatBytes(2048), formatBytes(3 * 1024 * 1024)]).toEqual(['512 B', '2.0 KB', '3.0 MB']);
  });
});
