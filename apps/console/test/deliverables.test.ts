import { describe, expect, it } from 'vitest';
import { DELIVERABLE_TITLE, SDLC_STEPS, TOTAL_DELIVERABLES, downloadName, progress, workItemIdsOfThread } from '../lib/deliverables';

const A = 'wi_01jabcdefghjkmnpqrstvwxyz0';
const B = 'wi_01jzzzzzzzzzzzzzzzzzzzzzz1';

describe('SDLC catalog', () => {
  it('has the 7 steps and 32 deliverables with titles', () => {
    expect(SDLC_STEPS.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(TOTAL_DELIVERABLES).toBe(32);
    for (const s of SDLC_STEPS) for (const k of s.kinds) expect(DELIVERABLE_TITLE[k]).toBeTruthy();
  });
});

describe('workItemIdsOfThread', () => {
  it('collects ids from proposals, tool inputs / summaries and text, most recent first, unique', () => {
    const ids = workItemIdsOfThread({
      messages: [
        { text: `Created ${A}.`, tools: [], proposals: [{ result: `created ${A}`, href: `/work/${A}` }] },
        { text: '', tools: [{ input: { id: B }, summary: 'started' }], proposals: [] },
        { text: `Progress on ${A}`, tools: [], proposals: [] },
      ],
    });
    expect(ids).toEqual([A, B]);
  });
  it('ignores look-alikes and handles empty threads', () => {
    expect(workItemIdsOfThread({ messages: [{ text: 'wi_short and xwi_01jabcdefghjkmnpqrstvwxyz0' }] })).toEqual([]);
    expect(workItemIdsOfThread(null)).toEqual([]);
  });
});

describe('helpers', () => {
  it('progress counts ready over applicable', () => {
    expect(progress([{ state: 'ready' }, { state: 'not_applicable' }, { state: 'pending' }])).toEqual({ ready: 1, applicable: 2 });
  });
  it('download names carry the format extension', () => {
    expect(downloadName(A, 'wireframes', 'html', 2)).toBe(`${A}-wireframes-v2.html`);
    expect(downloadName(A, 'database_erd', 'mermaid')).toBe(`${A}-database_erd.mmd`);
    expect(downloadName(A, 'prd', 'markdown')).toBe(`${A}-prd.md`);
  });
});
