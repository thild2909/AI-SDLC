import { describe, expect, it } from 'vitest';
import { buildReleaseNotes, resultArtifacts } from '../src/deployments/release-notes.js';

const sha = 'a'.repeat(64);
const items = [
  { workItemId: 'wi_1', title: 'Password reset', kind: 'feature', tier: 'T2', result: { headCommit: '0123456789abcdef0123', branch: 'wi/wi_1', files: 3, diffSha256: sha, evidenceId: 'ev_1' },
    acceptance: [{ acId: 'AC-1', tests: ['reset.spec.ts'] }, { acId: 'AC-2', tests: [] }] },
  { workItemId: 'wi_2', title: 'Fix typo', tier: 'T0', result: null },
];

describe('release notes (SDLC stage 7)', () => {
  it('lists every item with its result commit and AC verification', () => {
    const n = buildReleaseNotes({ version: '1.2.0', title: 'Spring', items });
    expect(n).toContain('# Spring (1.2.0)');
    expect(n).toContain('commit 0123456789ab on wi/wi_1, 3 file(s) changed');
    expect(n).toContain('AC-1: verified by reset.spec.ts');
    expect(n).toContain('AC-2: no test recorded');
    expect(n).toContain('Fix typo — wi_2');
    expect(n).toContain('result: not published');
  });

  it('attaches each published result as an artifact, without duplicates', () => {
    const a = resultArtifacts([{ name: 'image', digest: `sha256:${'b'.repeat(64)}` }], items);
    expect(a).toEqual([{ name: 'image', digest: `sha256:${'b'.repeat(64)}` }, { name: 'wi/wi_1@0123456789ab', digest: `sha256:${sha}` }]);
    expect(resultArtifacts(a, items)).toHaveLength(2);
  });
});
