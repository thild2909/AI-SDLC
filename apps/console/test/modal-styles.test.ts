import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const css = readFileSync(join(root, 'app/globals.css'), 'utf8');

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsxFiles(p) : p.endsWith('.tsx') ? [p] : [];
  });
}

describe('modal styles', () => {
  it('native dialogs are centred (preflight resets the UA margin: auto)', () => {
    expect(css).toMatch(/dialog:modal\s*\{\s*margin:\s*auto;?\s*\}/);
  });

  it('every modal class used by a component is defined in globals.css', () => {
    const used = new Set<string>();
    for (const f of [...tsxFiles(join(root, 'components')), ...tsxFiles(join(root, 'app'))]) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\bmodal(?:-[a-z]+)?\b(?=[^"]*")/g)) used.add(m[0]);
    }
    const missing = [...used].filter((c) => !new RegExp(`\\.${c}\\b`).test(css));
    expect(missing).toEqual([]);
  });
});
