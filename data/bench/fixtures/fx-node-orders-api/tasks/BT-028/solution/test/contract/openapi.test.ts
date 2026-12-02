// Contract test: every route registered in the router table must be documented in docs/openapi.json (and vice
// versa), with the required x-tenant-id header and the 401 / 429 responses. Fails the build on drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { routes } from '../../src/routes.ts';

type Obj = Record<string, unknown>;
const doc = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as Obj;
const paths = doc.paths as Record<string, Record<string, Obj>>;
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];

function deref(o: Obj): Obj {
  let cur = o;
  while (typeof cur.$ref === 'string') {
    cur = cur.$ref.slice(2).split('/').reduce<Obj>((acc, k) => acc[k] as Obj, doc);
  }
  return cur;
}

const toOas = (p: string) => p.replace(/:(\w+)/g, '{$1}');

test('every registered route is documented', () => {
  const missing = routes.filter((r) => !paths[toOas(r.path)]?.[r.method.toLowerCase()]).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(missing, []);
});

test('every documented operation is registered', () => {
  const registered = new Set(routes.map((r) => `${r.method.toLowerCase()} ${toOas(r.path)}`));
  const stale = Object.entries(paths).flatMap(([p, item]) =>
    METHODS.filter((m) => item[m] && !registered.has(`${m} ${p}`)).map((m) => `${m.toUpperCase()} ${p}`));
  assert.deepEqual(stale, []);
});

test('every operation requires x-tenant-id and documents 401 / 429', () => {
  for (const r of routes) {
    const op = paths[toOas(r.path)]?.[r.method.toLowerCase()];
    if (!op) continue;
    const params = ((op.parameters ?? []) as Obj[]).map(deref);
    assert.ok(params.some((p) => p.in === 'header' && p.name === 'x-tenant-id' && p.required === true), `${r.method} ${r.path}`);
    const responses = op.responses as Obj;
    assert.ok(responses['401'] && responses['429'], `${r.method} ${r.path}`);
  }
});
