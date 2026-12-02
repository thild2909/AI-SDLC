// Contract registry check (stands in for `tsc --noEmit` on packages/contracts, which is not available here):
// every packages/contracts/src/events/*.vN.ts module exports exactly one event descriptor {type, version}
// matching its file name, a validate<Name>V<N> function, and the package entry re-exports that validator and
// registers it in EVENT_VALIDATORS under "<type>@<version>".
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const dir = fileURLToPath(new URL('../packages/contracts/src/events/', import.meta.url));
const entry = (await import(pathToFileURL(fileURLToPath(new URL('../packages/contracts/src/index.ts', import.meta.url))).href)) as Record<string, unknown>;
const registry = entry.EVENT_VALIDATORS as Record<string, unknown> | undefined;
const problems: string[] = [];
if (!registry) problems.push('packages/contracts entry does not export EVENT_VALIDATORS');

let n = 0;
for (const f of readdirSync(dir).filter((f) => /\.v\d+\.ts$/.test(f)).sort()) {
  n++;
  const mod = (await import(pathToFileURL(join(dir, f)).href)) as Record<string, unknown>;
  const version = Number(/\.v(\d+)\.ts$/.exec(f)![1]);
  const descriptors = Object.entries(mod).filter(([, v]) => v && typeof v === 'object' && 'type' in (v as object) && 'version' in (v as object));
  if (descriptors.length !== 1) { problems.push(`${f}: expected exactly one {type, version} descriptor, found ${descriptors.length}`); continue; }
  const d = descriptors[0][1] as { type: string; version: number };
  if (d.version !== version) problems.push(`${f}: descriptor version ${d.version} does not match file name v${version}`);
  const validators = Object.entries(mod).filter(([k, v]) => typeof v === 'function' && new RegExp(`^validate[A-Za-z0-9]+V${version}$`).test(k));
  if (validators.length !== 1) { problems.push(`${f}: expected exactly one validate*V${version} function`); continue; }
  const [name, fn] = validators[0];
  if (entry[name] !== fn) problems.push(`${f}: ${name} is not re-exported from packages/contracts/src/index.ts`);
  if (registry && registry[`${d.type}@${d.version}`] !== fn) problems.push(`${f}: EVENT_VALIDATORS['${d.type}@${d.version}'] is not ${name}`);
}

if (problems.length) {
  console.error(`contracts: ${problems.length} problem(s)`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`contracts: ok (${n} event contracts)`);
