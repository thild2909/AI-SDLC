import { describe, expect, it } from 'vitest';
import { requesterMayApprove } from '../lib/approval-rules';

describe('approval rules (UI mirror of the platform)', () => {
  it('the requester approves every SDLC stage gate of their work item below T3', () => {
    for (const a of ['spec:wi_1', 'plan:wi_1', 'design_review:t1', 'development_review:wi_1', 'qa_signoff:wi_1', 'release:wi_1']) {
      expect(requesterMayApprove(a, 'T2')).toBe(true);
      expect(requesterMayApprove(a, 'T3')).toBe(false);
    }
    expect(requesterMayApprove('spec:wi_1', null)).toBe(false);
    expect(requesterMayApprove('deploy:r1:prod', 'T0')).toBe(false);
  });
});
