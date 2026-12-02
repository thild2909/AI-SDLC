import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedCustomers } from '../helpers/db.ts';
import { handle } from '../../src/app.ts';

const H = { 'x-tenant-id': 't1' };

test('customers: list, get, create, duplicate email', async () => {
  const { db } = await freshDb();
  seedCustomers(db);
  const list = handle({ method: 'GET', url: '/v1/customers', headers: H });
  assert.equal(list.status, 200);
  assert.equal((list.body as { total: number }).total, 2);
  assert.equal(handle({ method: 'GET', url: '/v1/customers/cus_0002', headers: H }).status, 200);
  const created = handle({ method: 'POST', url: '/v1/customers', headers: H, body: { name: 'Alan', email: 'Alan@Example.com' } });
  assert.equal(created.status, 201);
  assert.equal(created.headers.location, '/v1/customers/cus_0003');
  assert.equal(handle({ method: 'POST', url: '/v1/customers', headers: H, body: { name: 'A', email: 'alan@example.com' } }).status, 409);
});

test('customers: balance', async () => {
  const { db } = await freshDb();
  seedCustomers(db);
  const r = handle({ method: 'GET', url: '/v1/customers/cus_0001/balance', headers: H });
  assert.deepEqual(r.body, { customer_id: 'cus_0001', open_cents: 1500, paid_cents: 2500, invoices: 2 });
});
