import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedCustomers } from '../helpers/db.ts';
import { InvoicesRepository } from '../../src/modules/invoices/invoices.repository.ts';

test('InvoicesRepository', async () => {
  const { db, q } = await freshDb();
  seedCustomers(db);
  const repo = new InvoicesRepository(q);
  assert.deepEqual(repo.list('t1').map((i) => i.id), ['inv_00001', 'inv_00002']);
  assert.deepEqual(repo.list('t1', 'paid').map((i) => i.id), ['inv_00002']);
  assert.deepEqual(repo.listByCustomer('t1', 'cus_0002'), []);
  const inv = repo.create('t1', { customer_id: 'cus_0002', amount_cents: 700, currency: 'USD', issued_on: '2026-02-01' });
  assert.equal(inv.id, 'inv_00003');
  assert.equal(inv.status, 'open');
  repo.markPaid('t1', inv.id, '2026-02-02');
  assert.equal(repo.findById('t1', inv.id)?.paid_on, '2026-02-02');
  repo.markVoid('t1', 'inv_00001');
  assert.equal(repo.findById('t1', 'inv_00001')?.status, 'void');
  assert.equal(repo.findById('t2', 'inv_00001'), undefined);
});
