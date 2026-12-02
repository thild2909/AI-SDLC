import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedCustomers } from '../helpers/db.ts';
import { handle } from '../../src/app.ts';

const H = { 'x-tenant-id': 't1' };

test('invoices: create, pay, void rules', async () => {
  const { db } = await freshDb();
  seedCustomers(db);
  const c = handle({ method: 'POST', url: '/v1/invoices', headers: H,
    body: { customer_id: 'cus_0002', amount_cents: 900, currency: 'EUR', issued_on: '2026-02-01' } });
  assert.equal(c.status, 201);
  const id = (c.body as { id: string }).id;
  assert.equal(handle({ method: 'POST', url: `/v1/invoices/${id}/pay`, headers: H, body: { paid_on: '2026-02-03' } }).status, 200);
  assert.equal(handle({ method: 'POST', url: `/v1/invoices/${id}/void`, headers: H }).status, 409);
  assert.equal(handle({ method: 'GET', url: '/v1/invoices?status=paid', headers: H }).status, 200);
  assert.equal(handle({ method: 'GET', url: '/v1/invoices?status=nope', headers: H }).status, 400);
});

test('invoices: unknown customer → 422', async () => {
  await freshDb();
  const r = handle({ method: 'POST', url: '/v1/invoices', headers: H,
    body: { customer_id: 'cus_9999', amount_cents: 1, currency: 'EUR', issued_on: '2026-02-01' } });
  assert.equal(r.status, 422);
});
