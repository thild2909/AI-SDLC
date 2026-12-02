import { describe, expect, it } from 'vitest';
import { isWorkItemResult, patchHref } from '../app/work/[id]/result-shared';

describe('work item result (Result section / patch download)', () => {
  it('recognises the work-item result change set, not per-task ones', () => {
    expect(isWorkItemResult({ sourceRef: 'wi:WI-1', taskId: null }, 'WI-1')).toBe(true);
    expect(isWorkItemResult({ sourceRef: 'work_item:WI-1', taskId: null }, 'WI-1')).toBe(true);
    expect(isWorkItemResult({ sourceRef: 'task:T-1', taskId: 'T-1' }, 'WI-1')).toBe(false);
    expect(isWorkItemResult({ sourceRef: 'wi:WI-2', taskId: null }, 'WI-1')).toBe(false);
    expect(isWorkItemResult({ sourceRef: 'wi:WI-1', taskId: 'T-1' }, 'WI-1')).toBe(false);
  });

  it('builds an encoded download link', () => {
    expect(patchHref('WI 1')).toBe('/work/WI%201/result');
    expect(patchHref('WI-1', 'cs/1')).toBe('/work/WI-1/result?changeSet=cs%2F1');
  });
});
