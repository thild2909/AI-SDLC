// Drift linter: docs/openapi.json vs the router table (src/routes.ts) and the real responses of the handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDb, seedOrders } from '../../src/db.ts';
import { createState, handle, type Request } from '../../src/app.ts';
import { routes } from '../../src/routes.ts';
import { deref, validate, type Schema } from './schema-lite.ts';

const doc = JSON.parse(readFileSync('docs/openapi.json', 'utf8')) as Schema;
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const toOas = (p: string) => p.replace(/:(\w+)/g, '{$1}');
const paths = (doc.paths ?? {}) as Record<string, Record<string, Schema>>;

function operations(): { key: string; path: string; method: string; op: Schema; pathItem: Record<string, Schema> }[] {
  const out = [];
  for (const [p, item] of Object.entries(paths)) {
    for (const m of METHODS) if (item[m]) out.push({ key: `${m.toUpperCase()} ${p}`, path: p, method: m, op: item[m], pathItem: item });
  }
  return out;
}

test('document is OpenAPI 3.x JSON', () => {
  assert.match(String(doc.openapi), /^3\.[01]\.\d+$/);
});

test('AC-1: documented operations == registered routes', () => {
  const registered = routes.map((r) => `${r.method} ${toOas(r.path)}`).sort();
  const documented = operations().map((o) => o.key).sort();
  assert.deepEqual(documented, registered);
});

test('AC-1: every operation documents the required x-tenant-id header and the 401 / 429 responses', () => {
  for (const o of operations()) {
    const params = [...((o.pathItem.parameters ?? []) as Schema[]), ...((o.op.parameters ?? []) as Schema[])].map((p) => deref(doc, p));
    const tenant = params.find((p) => p.in === 'header' && String(p.name).toLowerCase() === 'x-tenant-id');
    assert.ok(tenant, `${o.key}: x-tenant-id header parameter missing`);
    assert.equal(tenant.required, true, `${o.key}: x-tenant-id must be required`);
    const responses = (o.op.responses ?? {}) as Record<string, Schema>;
    for (const code of ['401', '429']) assert.ok(responses[code], `${o.key}: ${code} response missing`);
    const r429 = deref(doc, responses['429']);
    const headers = Object.keys((r429.headers ?? {}) as object).map((h) => h.toLowerCase());
    assert.ok(headers.includes('retry-after'), `${o.key}: 429 must document the Retry-After header`);
  }
});

test('AC-1: Order.total is documented as a string', () => {
  const r = deref(doc, ((paths['/v1/orders/{id}']?.get?.responses as Record<string, Schema>)?.['200']) ?? {});
  const schema = deref(doc, (((r.content as Record<string, Schema>)?.['application/json'])?.schema as Schema) ?? {});
  assert.equal(deref(doc, (schema.properties as Record<string, Schema>).total).type, 'string');
});

test('AC-1: every observed response is documented and matches its schema', () => {
  let t = 0;
  const state = createState(createDb(seedOrders(30)), { now: () => t, limit: 5, windowMs: 60_000 });
  const H = { 'x-tenant-id': 'tenant-a' };
  const first = handle(state, { method: 'GET', url: '/v1/orders?limit=2', headers: H });
  const cursor = (first.body as { next_cursor: string }).next_cursor;
  const samples: [string, Request][] = [
    ['GET /v1/orders', { method: 'GET', url: `/v1/orders?limit=2&cursor=${cursor}`, headers: H }],
    ['GET /v1/orders', { method: 'GET', url: '/v1/orders?cursor=%%%', headers: H }],
    ['GET /v1/orders/{id}', { method: 'GET', url: '/v1/orders/ord_0007', headers: H }],
    ['GET /v1/orders/{id}', { method: 'GET', url: '/v1/orders/ord_9999', headers: H }],
    ['POST /v1/orders/{id}/cancel', { method: 'POST', url: '/v1/orders/ord_0003/cancel', headers: { 'x-tenant-id': 'tenant-b' } }],
    ['POST /v1/orders/{id}/cancel', { method: 'POST', url: '/v1/orders/ord_0003/cancel', headers: { 'x-tenant-id': 'tenant-b' } }],
    ['POST /v1/orders/{id}/cancel', { method: 'POST', url: '/v1/orders/ord_9999/cancel', headers: { 'x-tenant-id': 'tenant-b' } }],
    ['GET /v1/orders', { method: 'GET', url: '/v1/orders' }],
    ['GET /v1/orders/{id}', { method: 'GET', url: '/v1/orders/ord_0001' }],
    ['POST /v1/orders/{id}/cancel', { method: 'POST', url: '/v1/orders/ord_0001/cancel' }],
  ];
  const problems: string[] = [];
  const seen = new Set<string>();
  const check = (key: string, req: Request) => {
    const res = handle(state, req);
    const [m, p] = key.split(' ');
    const op = paths[p]?.[m.toLowerCase()];
    if (!op) { problems.push(`${key}: undocumented operation`); return; }
    const responses = (op.responses ?? {}) as Record<string, Schema>;
    const r = responses[String(res.status)] ?? responses[`${String(res.status)[0]}XX`] ?? responses.default;
    seen.add(`${key} ${res.status}`);
    if (!r) { problems.push(`${key}: status ${res.status} not documented`); return; }
    const content = (deref(doc, r).content ?? {}) as Record<string, Schema>;
    const media = content['application/json'];
    if (!media) { problems.push(`${key} ${res.status}: application/json content not documented`); return; }
    if (media.schema) for (const e of validate(doc, media.schema as Schema, res.body)) problems.push(`${key} ${res.status}: ${e}`);
  };
  for (const [key, req] of samples) check(key, req);
  // exhaust tenant-a's window → 429 on every route
  for (let i = 0; i < 6; i++) handle(state, { method: 'GET', url: '/v1/orders/ord_0001', headers: H });
  for (const key of ['GET /v1/orders', 'GET /v1/orders/{id}', 'POST /v1/orders/{id}/cancel']) {
    check(key, { method: key.split(' ')[0], url: key.split(' ')[1].replace('{id}', 'ord_0002'), headers: H });
  }
  assert.ok(seen.has('POST /v1/orders/{id}/cancel 409') && seen.has('GET /v1/orders 429'), [...seen].join(', '));
  assert.deepEqual(problems, []);
});
