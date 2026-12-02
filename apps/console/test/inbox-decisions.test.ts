import { describe, expect, it } from 'vitest';
import { isDestructiveDecision, safeDefaultOption } from '../lib/inbox-decisions';

const opts = [{ id: 'retry', label: 'Retry' }, { id: 'replan', label: 'Replan' }, { id: 'cancel', label: 'Cancel' }];

describe('autonomous inbox decisions never end work on their own', () => {
  it('reject and cancel-like options are destructive; approve / retry / replan are not', () => {
    expect(isDestructiveDecision('reject', undefined, [])).toBe(true);
    expect(isDestructiveDecision('approve', undefined, [])).toBe(false);
    expect(isDestructiveDecision('resolve', 'cancel', opts)).toBe(true);
    expect(isDestructiveDecision('resolve', 'abort_run', [])).toBe(true);
    expect(isDestructiveDecision('resolve', 'opt2', [{ id: 'opt2', label: 'Reject the work item' }])).toBe(true);
    expect(isDestructiveDecision('resolve', 'retry', opts)).toBe(false);
    expect(isDestructiveDecision('resolve', 'replan', opts)).toBe(false);
    expect(isDestructiveDecision('resolve', undefined, opts)).toBe(false);
  });

  it('the default option skips destructive ones, even when recommended', () => {
    expect(safeDefaultOption(opts, 'cancel')).toBe('retry');
    expect(safeDefaultOption(opts, 'replan')).toBe('replan');
    expect(safeDefaultOption([{ id: 'cancel', label: 'Cancel' }, { id: 'escalate', label: 'Ask a lead' }], null)).toBe('escalate');
    expect(safeDefaultOption([], null)).toBe('retry');
  });
});
