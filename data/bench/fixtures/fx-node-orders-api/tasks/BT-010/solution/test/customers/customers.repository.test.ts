import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, seedCustomers } from '../helpers/db.ts';
import { CustomersRepository } from '../../src/modules/customers/customers.repository.ts';

test('CustomersRepository', async () => {
  const { db, q } = await freshDb();
  seedCustomers(db);
  const repo = new CustomersRepository(q);
  assert.deepEqual(repo.list('t1', 10, 0).map((c) => c.id), ['cus_0001', 'cus_0002']);
  assert.deepEqual(repo.list('t1', 1, 1).map((c) => c.id), ['cus_0002']);
  assert.equal(repo.count('t1'), 2);
  assert.equal(repo.count('t2'), 0);
  assert.equal(repo.findById('t1', 'cus_0001')?.name, 'Ada Lovelace');
  assert.equal(repo.findById('t2', 'cus_0001'), undefined);
  assert.ok(repo.exists('t1', 'cus_0002'));
  assert.ok(repo.emailTaken('t1', 'ada@example.com'));
  assert.ok(!repo.emailTaken('t2', 'ada@example.com'));
  assert.deepEqual(repo.create('t2', 'New', 'new@example.com'), { id: 'cus_0003', name: 'New', email: 'new@example.com' });
  assert.deepEqual({ ...repo.balance('t1', 'cus_0001') }, { open_cents: 1500, paid_cents: 2500, invoices: 2 });
  assert.deepEqual({ ...repo.balance('t1', 'cus_0002') }, { open_cents: 0, paid_cents: 0, invoices: 0 });
});
