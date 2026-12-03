import { describe, expect, it } from 'vitest';
import { DELIVERABLE_TITLE, SDLC_STEPS, TOTAL_DELIVERABLES, downloadName, progress, workItemOfThread } from '../lib/deliverables';

const A = 'wi_01jabcdefghjkmnpqrstvwxyz0';
const B = 'wi_01jzzzzzzzzzzzzzzzzzzzzzz1';

describe('SDLC catalog', () => {
  it('has the 7 steps and 32 deliverables with titles', () => {
    expect(SDLC_STEPS.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(TOTAL_DELIVERABLES).toBe(32);
    for (const s of SDLC_STEPS) for (const k of s.kinds) expect(DELIVERABLE_TITLE[k]).toBeTruthy();
  });
});

describe('workItemOfThread', () => {
  it('binds the chat to the work item it created, even if others were acted on later', () => {
    expect(workItemOfThread({ messages: [
      { role: 'assistant', text: '', tools: [], proposals: [{ result: `created ${A}`, href: `/work/${A}` }] },
      { role: 'assistant', text: '', tools: [{ input: { id: B }, summary: 'started' }], proposals: [] },
    ] })).toBe(A);
  });
  it('falls back to a work item acted on, then one the user named', () => {
    expect(workItemOfThread({ messages: [{ role: 'assistant', tools: [{ input: { workItemId: B } }], proposals: [{ result: 'started', href: `/work/${A}` }] }] })).toBe(B);
    expect(workItemOfThread({ messages: [{ role: 'user', text: `status of ${B}?` }] })).toBe(B);
  });
  it('ignores listings, unconfirmed cards and look-alikes', () => {
    expect(workItemOfThread({ messages: [
      { role: 'assistant', text: `Open: ${A}, ${B}`, tools: [{ input: { status: 'active' }, summary: `${A} ${B}` }], proposals: [{ href: `/work/${A}` }] },
      { role: 'user', text: 'wi_short and xwi_01jabcdefghjkmnpqrstvwxyz0' },
    ] })).toBeNull();
    expect(workItemOfThread(null)).toBeNull();
  });
});
