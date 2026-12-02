/** Team-supervisor repair loop (orchestrator wil-team-supervisor): task transitions with reason `team_review_needs_fix`. */
import { describe, expect, it } from 'vitest';
import { checkTaskTransition, taskTransitionEffects } from '../src/work/state-machines.js';

const orch = { kind: 'orchestrator' as const, id: 'orchestrator' };

describe('team review task transitions', () => {
  it('a completed member task goes back to needs_fix only by the orchestrator with team_review_needs_fix', () => {
    const done = { status: 'completed' as const, attempt: 0, maxAttempts: 3, fencingToken: 4 };
    expect(checkTaskTransition(done, 'needs_fix', { actor: orch, reason: 'team_review_needs_fix' })).toMatchObject({ ok: true });
    expect(checkTaskTransition(done, 'needs_fix', { actor: { kind: 'harness', id: 'h' }, reason: 'team_review_needs_fix' })).toMatchObject({ ok: false, error: 'ACTOR_NOT_ALLOWED' });
    expect(checkTaskTransition(done, 'needs_fix', { actor: { kind: 'human', id: 'u' }, reason: 'team_review_needs_fix' })).toMatchObject({ ok: false, error: 'ACTOR_NOT_ALLOWED' });
    expect(checkTaskTransition(done, 'needs_fix', { actor: orch, reason: 'gate_failed' })).toMatchObject({ ok: false, error: 'GUARD_FAILED' });
    expect(taskTransitionEffects(done, 'needs_fix', { actor: orch, reason: 'team_review_needs_fix' })).toMatchObject({ status: 'needs_fix', verificationStatus: 'failed' });
    // the repair is then re-leased with a NEW token and counts the attempt
    const fix = { status: 'needs_fix' as const, attempt: 0, maxAttempts: 3, fencingToken: 4 };
    expect(checkTaskTransition(fix, 'leased', { actor: orch, reason: 'repair_claimed', fencingToken: 5 })).toMatchObject({ ok: true });
    expect(taskTransitionEffects(fix, 'leased', { actor: orch, reason: 'repair_claimed', fencingToken: 5 })).toMatchObject({ attempt: 1, fencingToken: 5 });
  });

  it('the supervisor itself goes verifying → needs_fix with passing gates (no failing gate summary needed)', () => {
    const v = { status: 'verifying' as const, attempt: 0, maxAttempts: 3, fencingToken: 7 };
    const passing = { requiredGates: ['G1' as const], results: [{ gate: 'G1' as const, status: 'passed' as const, gateResultId: 'g' }] };
    expect(checkTaskTransition(v, 'needs_fix', { actor: orch, reason: 'team_review_needs_fix' })).toMatchObject({ ok: true });
    expect(checkTaskTransition(v, 'needs_fix', { actor: orch, reason: 'team_review_needs_fix', gateSummary: passing })).toMatchObject({ ok: true });
    expect(checkTaskTransition(v, 'needs_fix', { actor: orch, reason: 'gate_failed', gateSummary: passing })).toMatchObject({ ok: false, error: 'GUARD_FAILED' });
    expect(checkTaskTransition(v, 'needs_fix', { actor: { kind: 'harness', id: 'h' }, reason: 'team_review_needs_fix' })).toMatchObject({ ok: false, error: 'ACTOR_NOT_ALLOWED' });
  });

  it('other completed transitions stay undefined', () => {
    const done = { status: 'completed' as const, attempt: 0, maxAttempts: 3 };
    expect(checkTaskTransition(done, 'ready', { actor: orch, reason: 'team_review_needs_fix' })).toMatchObject({ ok: false, error: 'INVALID_TRANSITION' });
    expect(checkTaskTransition(done, 'leased', { actor: orch, fencingToken: 9 })).toMatchObject({ ok: false, error: 'INVALID_TRANSITION' });
  });
});
