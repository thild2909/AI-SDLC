// Deterministic scenario for the golden HTTP suite: seed data + ordered request list (customers, invoices, orders).
import type { DatabaseSync } from 'node:sqlite';
import type { Request } from '../../src/app.ts';

export function seed(db: DatabaseSync): void {
  const c = db.prepare('INSERT INTO customers (id, tenant_id, name, email) VALUES (?, ?, ?, ?)');
  const names = ['Ada Lovelace', 'Grace Hopper', 'Alan Turing', 'Edsger Dijkstra', 'Barbara Liskov', 'Donald Knuth',
    'Frances Allen', 'Ken Thompson', 'Margaret Hamilton', 'Dennis Ritchie', 'Radia Perlman', 'John Backus'];
  names.forEach((n, i) => c.run(`cus_${String(i + 1).padStart(4, '0')}`, i % 4 === 3 ? 't2' : 't1', n,
    n.toLowerCase().replace(/\s+/g, '.') + '@example.com'));
  const inv = db.prepare('INSERT INTO invoices (id, tenant_id, customer_id, amount_cents, currency, status, issued_on, paid_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 30; i++) {
    const cust = ((i * 7) % 12) + 1;
    const tenant = cust % 4 === 0 ? 't2' : 't1';
    const status = i % 5 === 0 ? 'void' : i % 3 === 0 ? 'paid' : 'open';
    const day = String((i % 28) + 1).padStart(2, '0');
    inv.run(`inv_${String(i).padStart(5, '0')}`, tenant, `cus_${String(cust).padStart(4, '0')}`, 1000 + i * 137,
      i % 2 ? 'EUR' : 'USD', status, `2026-01-${day}`, status === 'paid' ? `2026-02-${day}` : null);
  }
  const o = db.prepare('INSERT INTO orders (id, tenant_id, customer_id, total_cents, created_at, status) VALUES (?, ?, ?, ?, ?, ?)');
  o.run('ord_1', 't1', 'cus_0001', 4200, '2026-01-02T10:00:00.000Z', 'paid');
  o.run('ord_2', 't2', 'cus_0004', 990, '2026-01-03T10:00:00.000Z', 'pending');
}

const T1 = { 'x-tenant-id': 't1' };
const T2 = { 'x-tenant-id': 't2' };
const get = (url: string, headers: Record<string, string> = T1): Request => ({ method: 'GET', url, headers });
const post = (url: string, body?: unknown, headers: Record<string, string> = T1): Request => ({ method: 'POST', url, headers, body });

export function requests(): Request[] {
  const r: Request[] = [];
  // customers: lists and paging
  r.push(get('/v1/customers'), get('/v1/customers', T2), get('/v1/customers?limit=3'), get('/v1/customers?limit=3&offset=3'),
    get('/v1/customers?limit=0'), get('/v1/customers?limit=500'), get('/v1/customers?offset=-4'), get('/v1/customers?limit=abc'),
    get('/v1/customers?offset=100'), get('/v1/customers', {}));
  for (const id of ['cus_0001', 'cus_0004', 'cus_0012', 'cus_9999', 'cus_0005']) r.push(get(`/v1/customers/${id}`), get(`/v1/customers/${id}`, T2));
  for (const id of ['cus_0001', 'cus_0002', 'cus_0004', 'cus_0008', 'cus_0404']) {
    r.push(get(`/v1/customers/${id}/invoices`), get(`/v1/customers/${id}/balance`), get(`/v1/customers/${id}/balance`, T2));
  }
  // customers: writes
  r.push(post('/v1/customers', { name: 'Tim Berners-Lee', email: 'TimBL@Example.org' }),
    post('/v1/customers', { name: 'Tim Again', email: 'timbl@example.org' }),
    post('/v1/customers', { name: 'Tim Other Tenant', email: 'timbl@example.org' }, T2),
    post('/v1/customers', { name: '   ', email: 'x@example.org' }), post('/v1/customers', { name: 'No Email' }),
    post('/v1/customers', { name: 'Bad', email: 'not-an-email' }), post('/v1/customers'),
    post('/v1/customers', { name: '  Padded Name ', email: 'pad@example.org' }), get('/v1/customers?limit=50'),
    get('/v1/customers/cus_0013'), get('/v1/customers/cus_0014', T2));
  // invoices: reads
  r.push(get('/v1/invoices'), get('/v1/invoices', T2), get('/v1/invoices?status=open'), get('/v1/invoices?status=paid'),
    get('/v1/invoices?status=void', T2), get('/v1/invoices?status=OPEN'), get('/v1/invoices?status='));
  for (const id of ['inv_00001', 'inv_00003', 'inv_00005', 'inv_00012', 'inv_00099']) r.push(get(`/v1/invoices/${id}`), get(`/v1/invoices/${id}`, T2));
  // invoices: writes
  r.push(post('/v1/invoices', { customer_id: 'cus_0013', amount_cents: 12345, currency: 'EUR', issued_on: '2026-03-01' }),
    post('/v1/invoices', { customer_id: 'cus_0013', amount_cents: 500, currency: 'USD', issued_on: '2026-03-02' }),
    post('/v1/invoices', { customer_id: 'cus_0004', amount_cents: 500, currency: 'USD', issued_on: '2026-03-02' }),
    post('/v1/invoices', { customer_id: 'cus_0004', amount_cents: 777, currency: 'USD', issued_on: '2026-03-02' }, T2),
    post('/v1/invoices', { customer_id: 'cus_0013', amount_cents: 0, currency: 'EUR', issued_on: '2026-03-01' }),
    post('/v1/invoices', { customer_id: 'cus_0013', amount_cents: 10, currency: 'eur', issued_on: '2026-03-01' }),
    post('/v1/invoices', { customer_id: 'cus_0013', amount_cents: 10, currency: 'EUR', issued_on: '03/01/2026' }),
    post('/v1/invoices', { customer_id: 'cus_0013', amount_cents: 10.5, currency: 'EUR', issued_on: '2026-03-01' }),
    post('/v1/invoices'),
    post('/v1/invoices/inv_00031/pay', { paid_on: '2026-03-05' }), post('/v1/invoices/inv_00031/pay', { paid_on: '2026-03-06' }),
    post('/v1/invoices/inv_00032/pay', {}), post('/v1/invoices/inv_00032/pay', { paid_on: 'tomorrow' }),
    post('/v1/invoices/inv_00099/pay', { paid_on: '2026-03-05' }), post('/v1/invoices/inv_00033/pay', { paid_on: '2026-03-05' }),
    post('/v1/invoices/inv_00001/pay', { paid_on: '2026-03-05' }, T2),
    post('/v1/invoices/inv_00032/void'), post('/v1/invoices/inv_00032/void'), post('/v1/invoices/inv_00031/void'),
    post('/v1/invoices/inv_00099/void'), post('/v1/invoices/inv_00002/void'), post('/v1/invoices/inv_00005/pay', { paid_on: '2026-03-07' }),
    get('/v1/customers/cus_0013/invoices'), get('/v1/customers/cus_0013/balance'), get('/v1/customers/cus_0004/balance', T2),
    get('/v1/invoices?status=open'), get('/v1/invoices', T2));
  // orders + routing edge cases
  r.push(get('/v1/orders/ord_1'), get('/v1/orders/ord_1', T2), get('/v1/orders/ord_2', T2), get('/v1/orders/nope'),
    get('/v1/nope'), get('/health'), { method: 'DELETE', url: '/v1/customers/cus_0001', headers: T1 },
    { method: 'PUT', url: '/v1/invoices/inv_00001', headers: T1, body: {} }, get('/v1/customers/cus_0001', { 'X-Tenant-Id': 't1' }),
    get('/v1/customers/cus_0001', { 'x-tenant-id': 'bad tenant!' }));
  return r;
}
