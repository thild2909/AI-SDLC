import { describe, expect, it } from 'vitest';
import { DELIVERABLE_TARGETS, DELIVERABLE_TITLE, SDLC_STEPS, TOTAL_DELIVERABLES, downloadName, lastSavedDocument, progress, workItemOfThread } from '../lib/deliverables';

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

describe('lastSavedDocument', () => {
  const save = (id: string, input: Record<string, unknown>, ok = true) => ({ id, name: 'save_deliverable_document', input, ok });
  it('is the latest successful save: its target, or doc:<name> for an extra document', () => {
    const thread = { messages: [
      { role: 'assistant', tools: [save('a', { workItemId: 'wi_01m8x0bgtx6501dmagj90p894s', step: 3, target: 'technical_design_document', name: 'tdd.md' })] },
      { role: 'assistant', tools: [save('b', { workItemId: 'wi_01m8x0bgtx6501dmagj90p894s', step: 3, name: 'running-cost.md' }), save('c', { workItemId: 'wi_01m8x0bgtx6501dmagj90p894s', step: 3, name: 'x.md' }, false)] },
    ] };
    expect(lastSavedDocument(thread)).toEqual({ callId: 'b', workItemId: 'wi_01m8x0bgtx6501dmagj90p894s', kind: 'doc:running-cost.md' });
    expect(lastSavedDocument({ messages: [] })).toBeNull();
    // the save also binds the chat to its work item (deliverables pane)
    expect(workItemOfThread(thread)).toBe('wi_01m8x0bgtx6501dmagj90p894s');
    expect(DELIVERABLE_TARGETS).toContain('security_design');
  });
});
