import { describe, expect, it } from 'vitest';
import { parseSelfApprovalPolicy, requesterMayApprove, selfApprovalMessage } from '../src/inbox/self-approval.js';

describe('self-approval policy', () => {
  it('lets the submitter approve AI-drafted specs and plans below the independence tier', () => {
    for (const t of ['T0', 'T1', 'T2'] as const) {
      expect(requesterMayApprove('spec:wi_1', t)).toBe(true);
      expect(requesterMayApprove('plan:wi_1', t)).toBe(true);
    }
  });
  it('requires an independent approver from T3 (default) and for unknown tiers', () => {
    expect(requesterMayApprove('spec:wi_1', 'T3')).toBe(false);
    expect(requesterMayApprove('plan:wi_1', 'T4')).toBe(false);
    expect(requesterMayApprove('spec:wi_1', undefined)).toBe(false);
    expect(selfApprovalMessage('spec:wi_1', 'T3')).toMatch(/segregation of duties from T3/);
  });
  it('never relaxes the rule for anything else the requester asked for', () => {
    for (const a of ['architecture:doc', 'budget:task', 'shell.exec', 'routing:change', 'deploy:r1:prod']) expect(requesterMayApprove(a, 'T0')).toBe(false);
    expect(selfApprovalMessage('deploy:r1:prod', 'T1')).toBe('the requester cannot approve their own request');
  });
  it('SDLC stage gates are the requester review below the segregation tier', () => {
    for (const a of ['release:wi', 'design_review:t', 'development_review:wi', 'qa_signoff:wi']) {
      expect(requesterMayApprove(a, 'T2')).toBe(true);
      expect(requesterMayApprove(a, 'T3')).toBe(false);
    }
  });
  it('is configurable: a different tier or off', () => {
    expect(requesterMayApprove('spec:x', 'T2', parseSelfApprovalPolicy('T2'))).toBe(false);
    expect(requesterMayApprove('spec:x', 'T4', parseSelfApprovalPolicy('off'))).toBe(true);
    expect(parseSelfApprovalPolicy('nonsense')).toEqual({ independentFromTier: 'T3' });
  });
});
