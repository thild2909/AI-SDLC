import { describe, expect, it } from 'vitest';
import { requesterMayApprove } from '../lib/approval-rules';

describe('approval rules (UI mirror of the platform)', () => {
  it('submitter may approve AI-drafted specs / plans below T3 only', () => {
    expect(requesterMayApprove('spec:wi_1', 'T2')).toBe(true);
    expect(requesterMayApprove('plan:wi_1', 'T1')).toBe(true);
    expect(requesterMayApprove('spec:wi_1', 'T3')).toBe(false);
    expect(requesterMayApprove('spec:wi_1', null)).toBe(false);
    expect(requesterMayApprove('release:r1', 'T0')).toBe(false);
  });
});
