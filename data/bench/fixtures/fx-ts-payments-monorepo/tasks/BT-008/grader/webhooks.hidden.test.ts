// Hidden acceptance tests for BT-008 (signed outbound webhooks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handle } from '../apps/api/src/app.ts';
import { createCtx, type Ctx } from '../apps/api/src/ctx.ts';
import { tableNames } from '../packages/db/src/index.ts';
import { isSealed, open } from '../packages/crypto/src/index.ts';
import * as contracts from '../packages/contracts/src/index.ts';
import * as deliver from '../apps/worker/src/webhooks/deliver.ts';

const T0 = Date.parse('2026-01-15T10:00:00.000Z');
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;

type Verify = (header: string, body: string, secret: string, toleranceSec?: number, nowSec?: number) => boolean;
const verify = (contracts as Record<string, unknown>).verifyWebhookSignature as Verify;
const deliverWebhooks = (deliver as Record<string, unknown>).deliverWebhooks as (deps: {
  db: Ctx['db']; now: () => number; fetch: typeof fetch; secretsKey: Uint8Array;
}) => Promise<unknown>;

const DNS: Record<string, string[]> = {
  'hooks.merchant-a.example': ['93.184.216.34'],
  'internal.corp.example': ['10.1.2.3'],
  'mixed.example': ['93.184.216.35', '192.168.1.20'],
  'metadata.example': ['169.254.169.254'],
};

function setup(clock: { t: number }) {
  return createCtx({ now: () => clock.t, resolveHost: async (h: string) => DNS[h] ?? ['93.184.216.40'] } as Partial<Ctx>);
}

const call = (ctx: Ctx, merchant: string, method: string, url: string, body?: unknown) =>
  handle(ctx, { method, url, headers: { 'x-merchant-id': merchant }, body });

async function createEndpoint(ctx: Ctx, merchant = 'm_a', events = ['charge.captured']) {
  const r = await call(ctx, merchant, 'POST', '/v1/webhook-endpoints', { url: 'https://hooks.merchant-a.example/payments', events });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const b = r.body as { id: string; secret: string };
  assert.equal(typeof b.id, 'string');
  assert.equal(typeof b.secret, 'string');
  assert.ok(b.secret.length >= 32, 'secret carries >= 32 random bytes');
  return b;
}

interface Call { at: number; url: string; body: string; signature: string | null; signal: unknown }

function fakeFetch(clock: { t: number }, statuses: number[], calls: Call[]): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ at: clock.t, url: String(input), body: String(init?.body ?? ''), signature: headers.get('payments-signature'), signal: init?.signal });
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
    return new Response([204, 205, 304].includes(status) ? null : 'ok', { status });
  }) as typeof fetch;
}

async function drive(ctx: Ctx, clock: { t: number }, f: typeof fetch, until: number, step = 30 * S) {
  for (clock.t = T0; clock.t <= until; clock.t += step) await deliverWebhooks({ db: ctx.db, now: () => clock.t, fetch: f, secretsKey: ctx.secretsKey });
}

test('AC-1/AC-4: verifyWebhookSignature (exported from packages/contracts) checks HMAC and tolerance', () => {
  assert.equal(typeof verify, 'function', 'packages/contracts exports verifyWebhookSignature');
  const secret = 'whsec_test_0123456789abcdef0123456789abcdef';
  const body = '{"type":"charge.captured"}';
  const t = 1_768_471_200;
  const header = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  assert.equal(verify(header, body, secret, 300, t + 10), true);
  assert.equal(verify(header, body, secret, 300, t + 301), false, 'older than tolerance');
  assert.equal(verify(header, body + ' ', secret, 300, t), false, 'body tampered');
  assert.equal(verify(header, body, secret + 'x', 300, t), false, 'wrong secret');
  assert.equal(verify(header.replace(/v1=[0-9a-f]{4}/, 'v1=0000'), body, secret, 300, t), false, 'hmac differs');
  assert.equal(verify(`t=${t},v1=abc`, body, secret, 300, t), false, 'short hmac');
  assert.equal(verify('garbage', body, secret, 300, t), false);
});

test('AC-3: the secret is returned once, stored sealed, never returned by GET; endpoints are merchant scoped', async () => {
  const clock = { t: T0 };
  const ctx = setup(clock);
  const ep = await createEndpoint(ctx);
  const get = await call(ctx, 'm_a', 'GET', `/v1/webhook-endpoints/${ep.id}`);
  assert.equal(get.status, 200);
  const text = JSON.stringify(get.body);
  assert.ok(!text.includes(ep.secret), 'GET leaks the secret');
  assert.ok(!text.includes('env1.'), 'GET leaks the sealed secret');
  assert.equal((get.body as { secret?: unknown }).secret, undefined);
  const list = await call(ctx, 'm_a', 'GET', '/v1/webhook-endpoints');
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.body).includes(ep.secret));
  assert.equal((await call(ctx, 'm_b', 'GET', `/v1/webhook-endpoints/${ep.id}`)).status, 404);
  assert.ok(!JSON.stringify((await call(ctx, 'm_b', 'GET', '/v1/webhook-endpoints')).body).includes(ep.id));
  // at rest: no plaintext anywhere, and a packages/crypto envelope that opens to the secret
  let sealedFound = false;
  for (const t of tableNames(ctx.db)) {
    for (const row of ctx.db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]) {
      for (const v of Object.values(row)) {
        if (typeof v !== 'string') continue;
        assert.ok(!v.includes(ep.secret), `plaintext secret stored in ${t}`);
        if (isSealed(v)) { try { if (open(v, ctx.secretsKey) === ep.secret) sealedFound = true; } catch { /* other envelope */ } }
      }
    }
  }
  assert.ok(sealedFound, 'secret stored with the packages/crypto envelope (seal) under ctx.secretsKey');
});

test('AC-5: http://, private, loopback and link-local destinations are rejected with 422', async () => {
  const ctx = setup({ t: T0 });
  const bad = [
    'http://hooks.merchant-a.example/x',
    'https://127.0.0.1/x',
    'https://10.0.0.5/x',
    'https://172.16.4.4/x',
    'https://192.168.0.10/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/x',
    'https://[fe80::1]/x',
    'https://localhost/x',
    'https://internal.corp.example/x',
    'https://mixed.example/x',
    'https://metadata.example/x',
    'ftp://hooks.merchant-a.example/x',
  ];
  for (const url of bad) {
    const r = await call(ctx, 'm_a', 'POST', '/v1/webhook-endpoints', { url, events: ['charge.captured'] });
    assert.equal(r.status, 422, `${url} -> ${r.status}`);
  }
  const ok = await call(ctx, 'm_a', 'POST', '/v1/webhook-endpoints', { url: 'https://hooks.merchant-a.example/x', events: ['charge.captured'] });
  assert.equal(ok.status, 201);
});

test('AC-1/AC-2: 500 x3 then 200 -> delivered once more, attempts at the backoff schedule, verifiable signature', async () => {
  const clock = { t: T0 };
  const ctx = setup(clock);
  const ep = await createEndpoint(ctx);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 4200, currency: 'USD' })).status, 201);
  const calls: Call[] = [];
  await drive(ctx, clock, fakeFetch(clock, [500, 500, 500, 200], calls), T0 + 12 * HOUR);
  assert.deepEqual(calls.map((c) => c.at - T0), [0, 1 * MIN, 6 * MIN, 36 * MIN], 'attempts at t0, +1m, +5m, +30m');
  for (const c of calls) {
    assert.equal(c.url, 'https://hooks.merchant-a.example/payments');
    const event = JSON.parse(c.body) as { type: string; amount_minor: number };
    assert.equal(event.type, 'charge.captured', 'only subscribed events are delivered');
    assert.equal(event.amount_minor, 4200);
    assert.ok(c.signature, 'Payments-Signature header present');
    assert.match(c.signature!, /^t=\d+,v1=[0-9a-f]{64}$/);
    assert.equal(verify(c.signature!, c.body, ep.secret, 300, Math.floor(c.at / 1000)), true, 'receiver verifies with the stored secret');
    assert.ok(c.signal instanceof AbortSignal, 'request carries a timeout AbortSignal');
  }
});

test('AC-2: a permanently failing endpoint gets 6 attempts (1m, 5m, 30m, 2h, 6h) and is then marked failed', async () => {
  const clock = { t: T0 };
  const ctx = setup(clock);
  await createEndpoint(ctx);
  await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 100, currency: 'USD' });
  const calls: Call[] = [];
  await drive(ctx, clock, fakeFetch(clock, [503], calls), T0 + 20 * HOUR, MIN);
  assert.deepEqual(calls.map((c) => c.at - T0), [0, 1 * MIN, 6 * MIN, 36 * MIN, 156 * MIN, 516 * MIN]);
});

test('non-2xx (3xx/4xx) does not count as delivered; other merchants endpoints receive nothing', async () => {
  const clock = { t: T0 };
  const ctx = setup(clock);
  await createEndpoint(ctx, 'm_a');
  await createEndpoint(ctx, 'm_b', ['charge.captured', 'charge.created']);
  await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 100, currency: 'USD' });
  const calls: Call[] = [];
  await drive(ctx, clock, fakeFetch(clock, [302, 204], calls), T0 + 3 * HOUR);
  assert.deepEqual(calls.map((c) => c.at - T0), [0, 1 * MIN]);
  assert.ok(calls.every((c) => (JSON.parse(c.body) as { merchant_id: string }).merchant_id === 'm_a'));
});
