// Deterministic orders scenario for the behaviour-frozen golden suite (recorded on the snapshot).
import { createDb, seedOrders } from '../../src/db.ts';
import { createState, handle, type Request } from '../../src/app.ts';

export function createScenarioState() {
  let t = 1_000_000;
  const orders = seedOrders(25, 3);
  orders[4].status = 'shipped';
  orders[5].status = 'pending';
  orders[6].status = 'cancelled';
  const state = createState(createDb(orders), { now: () => t, limit: 12, windowMs: 60_000 });
  return { state, tick: (ms: number) => { t += ms; } };
}

const A = { 'x-tenant-id': 'tenant-a' };
const B = { 'X-Tenant-Id': 'tenant-b' };

/** [request, clock advance in ms after it]. Cursors of earlier responses are referenced as {cursor:N}. */
export function scenario(): { req: Request; cursorFrom?: number; tick?: number }[] {
  const s: { req: Request; cursorFrom?: number; tick?: number }[] = [];
  s.push({ req: { method: 'GET', url: '/v1/orders', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders?limit=4', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders?limit=4&cursor=', headers: A }, cursorFrom: 1 });
  s.push({ req: { method: 'GET', url: '/v1/orders?limit=4&cursor=', headers: A }, cursorFrom: 2 });
  s.push({ req: { method: 'GET', url: '/v1/orders?limit=0', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders?limit=1000', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders?cursor=bm90LWpzb24', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders?cursor=e30', headers: A } });
  for (const id of ['ord_0001', 'ord_0005', 'ord_0025', 'ord_0026', 'bad id']) s.push({ req: { method: 'GET', url: `/v1/orders/${id}`, headers: B } });
  for (const id of ['ord_0006', 'ord_0006', 'ord_0005', 'ord_0007', 'ord_0099', 'ord_0010']) {
    s.push({ req: { method: 'POST', url: `/v1/orders/${id}/cancel`, headers: B } });
  }
  s.push({ req: { method: 'GET', url: '/v1/orders/ord_0010', headers: B } });
  s.push({ req: { method: 'GET', url: '/v1/orders/export', headers: A } });
  s.push({ req: { method: 'DELETE', url: '/v1/orders/ord_0001', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders' } });
  s.push({ req: { method: 'GET', url: '/v1/orders/ord_0001', headers: { 'x-tenant-id': 'bad tenant' } } });
  for (let i = 0; i < 6; i++) s.push({ req: { method: 'GET', url: '/v1/orders/ord_0002', headers: A }, tick: 1_500 });
  s.push({ req: { method: 'POST', url: '/v1/orders/ord_0002/cancel', headers: A }, tick: 30_000 });
  s.push({ req: { method: 'GET', url: '/v1/orders/ord_0002', headers: A }, tick: 30_000 });
  s.push({ req: { method: 'GET', url: '/v1/orders/ord_0002', headers: A } });
  s.push({ req: { method: 'GET', url: '/v1/orders/ord_0002', headers: B } });
  return s;
}

/** Runs the scenario and returns each serialised response. */
export function run(): string[] {
  const { state, tick } = createScenarioState();
  const out: string[] = [];
  const bodies: unknown[] = [];
  for (const step of scenario()) {
    const req = { ...step.req };
    if (step.cursorFrom !== undefined) req.url += (bodies[step.cursorFrom] as { next_cursor: string }).next_cursor;
    let res;
    try { res = handle(state, req); } catch (e) { res = { threw: (e as Error).message }; }
    bodies.push((res as { body?: unknown }).body);
    out.push(JSON.stringify(res));
    if (step.tick) tick(step.tick);
  }
  return out;
}
