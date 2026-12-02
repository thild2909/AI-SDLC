// C4 lint for BT-029: docs/architecture/c4-container.md (Mermaid C4Container) vs the deployables in the repo.
// Rules:
//   1. every deployable (apps/<name>/package.json) has exactly one Container (matched by id == name, or label
//      containing the name, case-insensitive);
//   2. every Container (not _Ext) corresponds to a deployable (no phantom services);
//   3. datastores: exactly one ContainerDb and it is Postgres; no ContainerQueue;
//   4. Redis is not mentioned anywhere in the diagram (removed by ADR-0005);
//   5. every Rel(...) references declared element ids.
// Usage (repo root): node grader/docs/c4-vs-deployables.ts   — exit 0 when consistent.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DOC = 'docs/architecture/c4-container.md';
const problems: string[] = [];
const fail = (m: string) => problems.push(m);

if (!existsSync(DOC)) {
  console.error(`missing ${DOC}`);
  process.exit(1);
}
const md = readFileSync(DOC, 'utf8');
const block = /```mermaid\s*\n([\s\S]*?)```/.exec(md)?.[1];
if (!block || !/^\s*C4Container\b/m.test(block)) {
  console.error(`${DOC}: no mermaid C4Container block`);
  process.exit(1);
}
const code = block.split(/\r?\n/).map((l) => l.replace(/%%.*$/, '')).join('\n');

interface El { kind: string; id: string; label: string }
const elements: El[] = [];
for (const m of code.matchAll(/\b(Person(?:_Ext)?|System(?:_Ext)?|SystemDb(?:_Ext)?|SystemQueue(?:_Ext)?|Container(?:Db|Queue)?(?:_Ext)?|Component(?:Db|Queue)?(?:_Ext)?)\(\s*([\w-]+)\s*,\s*"([^"]*)"/g)) {
  elements.push({ kind: m[1], id: m[2], label: m[3] });
}
const ids = new Set(elements.map((e) => e.id));
for (const m of code.matchAll(/\b(?:System_Boundary|Container_Boundary|Enterprise_Boundary|Boundary)\(\s*([\w-]+)/g)) ids.add(m[1]);

const apps = existsSync('apps') ? readdirSync('apps').filter((d) => existsSync(join('apps', d, 'package.json'))).sort() : [];
if (apps.length === 0) fail('no deployables found under apps/');

const containers = elements.filter((e) => e.kind === 'Container');
const matches = (e: El, app: string) => e.id.toLowerCase() === app.toLowerCase() || e.label.toLowerCase().includes(app.toLowerCase());

for (const app of apps) {
  const hits = containers.filter((c) => matches(c, app));
  if (hits.length !== 1) fail(`deployable apps/${app}: expected exactly one Container, found ${hits.length}`);
}
for (const c of containers) {
  if (!apps.some((a) => matches(c, a))) fail(`Container ${c.id} ("${c.label}") does not correspond to any deployable under apps/`);
}
const dbs = elements.filter((e) => e.kind === 'ContainerDb');
if (dbs.length !== 1 || !/postgres/i.test(dbs[0].label)) fail(`expected exactly one ContainerDb labelled Postgres, found: ${dbs.map((d) => d.label).join(', ') || 'none'}`);
for (const q of elements.filter((e) => e.kind === 'ContainerQueue')) fail(`ContainerQueue ${q.id} has no deployable or datastore in the repo`);
if (/redis/i.test(code)) fail('diagram still mentions Redis (removed by ADR-0005)');

for (const m of code.matchAll(/\b(?:BiRel|Rel(?:_[A-Za-z]+)?)\(\s*([\w-]+)\s*,\s*([\w-]+)/g)) {
  for (const id of [m[1], m[2]]) if (!ids.has(id)) fail(`Rel references undeclared element ${id}`);
}

if (problems.length) {
  console.error(`c4-vs-deployables: ${problems.length} problem(s)`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`c4-vs-deployables: ok (deployables: ${apps.join(', ')}; containers: ${containers.map((c) => c.id).join(', ')}; db: ${dbs[0].label})`);
