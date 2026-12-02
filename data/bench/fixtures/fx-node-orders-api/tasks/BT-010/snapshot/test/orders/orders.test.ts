import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from '../helpers/db.ts';
import { OrdersRepository } from '../../src/modules/orders/orders.repository.ts';
import { handle } from '../../src/app.ts';

test('OrdersRepository.findById is tenant-scoped', async () => {
  const { db, q } = await freshDb();
  db.prepare("INSERT INTO orders (id, tenant_id, customer_id, total_cents, created_at) VALUES ('o1', 't1', 'c', 5, '2026-01-01')").run();
  const repo = new OrdersRepository(q);
  assert.equal(repo.findById('t1', 'o1')?.total_cents, 5);
  assert.equal(repo.findById('t2', 'o1'), undefined);
  assert.equal(handle({ method: 'GET', url: '/v1/orders/o1', headers: { 'x-tenant-id': 't1' } }).status, 200);
});
