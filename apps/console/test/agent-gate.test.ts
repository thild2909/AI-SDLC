import { describe, expect, it } from 'vitest';
import { groundingSummary, linkedIds, MAX_BLOCKS, newTurn, observe, stopDecision } from '../lib/server/agent-gate';

const evaln = (outcome: 'achieved' | 'partially_achieved') => ({ outcome, summary: 's', verified: [], openIssues: [] });

describe('agent decision gate', () => {
  it('lets a plain lookup answer through', () => {
    expect(stopDecision(newTurn(), 'There are 3 projects.')).toEqual({ block: false });
  });
  it('requires report_outcome once the agent planned or acted', () => {
    const t = newTurn();
    t.plan = [{ title: 'a', status: 'done' }];
    expect(stopDecision(t, 'done')).toMatchObject({ block: true, kind: 'evaluate' });
    t.evaluation = evaln('achieved');
    expect(stopDecision(t, 'done')).toEqual({ block: false });
  });
  it('re-plans once when partially achieved with open steps', () => {
    const t = newTurn();
    t.plan = [{ title: 'create item', status: 'done' }, { title: 'start it', status: 'pending' }];
    t.evaluation = evaln('partially_achieved');
    expect(stopDecision(t, 'x')).toMatchObject({ block: true, kind: 'replan' });
    expect(stopDecision(t, 'x')).toEqual({ block: false }); // only one re-plan round
  });
  it('sends ungrounded entity links back for verification, once', () => {
    const t = newTurn('user said wi_user1');
    observe(t, JSON.stringify({ items: [{ id: 'wi_real' }] }));
    const answer = 'See [A](/work/wi_real), [B](/work/wi_made_up) and [C](/work/wi_user1).';
    expect(linkedIds(answer)).toEqual(['wi_real', 'wi_made_up', 'wi_user1']);
    const d = stopDecision(t, answer);
    expect(d).toMatchObject({ block: true, kind: 'grounding' });
    expect(d.block && d.reason).toContain('wi_made_up');
    expect(stopDecision(t, answer)).toEqual({ block: false });
    expect(groundingSummary(t, answer)).toEqual({ checked: 3, unsupported: ['wi_made_up'] });
  });
  it('never blocks more than MAX_BLOCKS times', () => {
    const t = newTurn();
    t.acted = true;
    t.blocks = MAX_BLOCKS;
    expect(stopDecision(t, 'x')).toEqual({ block: false });
  });
});
