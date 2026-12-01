import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../lib/format-json';

describe('canonicalJson', () => {
  it('ignores formatting and key order', () => {
    expect(canonicalJson('{ "b": 1, "a": { "y": [1, 2], "x": null } }')).toBe(canonicalJson('{"a":{"x":null,"y":[1,2]},"b":1}'));
  });
  it('detects real changes, including array order', () => {
    expect(canonicalJson('{"a":1}')).not.toBe(canonicalJson('{"a":2}'));
    expect(canonicalJson('{"a":[1,2]}')).not.toBe(canonicalJson('{"a":[2,1]}'));
  });
  it('returns unparseable text unchanged', () => {
    expect(canonicalJson('{oops')).toBe('{oops');
  });
});

describe('optionNeedsText', async () => {
  const { optionNeedsText } = await import('../lib/work');
  it('requires text for "I will provide it" options', () => {
    for (const l of ['I will list the acceptance criteria', 'I will list WHEN/SHALL statements', 'Specific behaviour (describe)', 'Yes (list them with numbers)', 'A single component (name it)', 'Several components (list them)']) expect(optionNeedsText(l)).toBe(true);
  });
  it('keeps text optional for self-contained options', () => {
    for (const l of ['Use the project standard error format', 'No special constraints beyond project defaults', 'Derive them from the description (review before approval)', '', undefined]) expect(optionNeedsText(l)).toBe(false);
  });
});
