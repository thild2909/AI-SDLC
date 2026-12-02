import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../../packages/db/src/index.ts';
import { seal } from '../../../packages/crypto/src/index.ts';
import { verifyWebhookSignature } from '../../../packages/contracts/src/index.ts';
import { deliverWebhooks } from '../src/webhooks/deliver.ts';
import { T0, captured, insertOutbox } from './helpers.ts';

const key = new Uint8Array(32).fill(1);

test('delivers subscribed events signed, retries with backoff until 2xx', async () => {
  const db = openDb();
  db.prepare("INSERT INTO webhook_endpoints (id, merchant_id, url, events, secret_ref, created_at) VALUES ('we_1', 'm_a', 'https://h.example/x', '[\"charge.captured\"]', ?, '')").run(seal('whsec_k', key));
  insertOutbox(db, captured('evt_1', 'ch_1'));
  const seen: { at: number; sig: string; body: string }[] = [];
  let t = T0;
  const statuses = [500, 200];
  const fetch = (async (_u: unknown, init?: RequestInit) => {
    seen.push({ at: t, sig: new Headers(init?.headers).get('payments-signature')!, body: String(init?.body) });
    return new Response('', { status: statuses.shift() ?? 200 });
  }) as typeof globalThis.fetch;
  for (; t <= T0 + 600_000; t += 30_000) await deliverWebhooks({ db, now: () => t, fetch, secretsKey: key });
  assert.deepEqual(seen.map((s) => s.at - T0), [0, 60_000]);
  assert.ok(verifyWebhookSignature(seen[1].sig, seen[1].body, 'whsec_k', 300, Math.floor(seen[1].at / 1000)));
});
