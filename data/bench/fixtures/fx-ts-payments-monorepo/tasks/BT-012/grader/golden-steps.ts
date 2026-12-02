// Golden request sequence for /v1/charges (AC-3). `{n}` in a url is the id returned by step n.
// Responses were recorded from the task snapshot (tasks/BT-012/grader/golden/charges-v1.json); ids are canonicalised.
import { handle } from '../apps/api/src/app.ts';
import { createCtx } from '../apps/api/src/ctx.ts';

export interface Step { merchant: string; method: string; url: string; body?: unknown }

export const STEPS: Step[] = [
  { merchant: 'm_g', method: 'POST', url: '/v1/charges', body: { amount: 12.34, currency: 'USD' } },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges', body: { amount: 500, currency: 'JPY' } },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges', body: { amount: 1.23, currency: 'KWD' } },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges', body: { amount: 0.1, currency: 'USD' } },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges', body: { amount: 19.99, currency: 'EUR' } },
  { merchant: 'm_g', method: 'GET', url: '/v1/charges' },
  { merchant: 'm_g', method: 'GET', url: '/v1/charges/{0}' },
  { merchant: 'm_g', method: 'GET', url: '/v1/charges/{1}' },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges/{4}/refund' },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges/{4}/refund' },
  { merchant: 'm_g', method: 'GET', url: '/v1/charges/{4}' },
  { merchant: 'm_g', method: 'POST', url: '/v1/charges/{2}/refund' },
  { merchant: 'm_g', method: 'GET', url: '/v1/charges/ch_missing' },
  { merchant: 'm_other', method: 'GET', url: '/v1/charges/{0}' },
  { merchant: 'm_g', method: 'GET', url: '/v1/charges' },
];

/** Replays STEPS on a fresh default ctx; returns "<status> <canonical JSON body>" per step. */
export async function replay(): Promise<string[]> {
  const ctx = createCtx();
  const ids: string[] = [];
  const out: string[] = [];
  for (const s of STEPS) {
    const url = s.url.replace(/\{(\d+)\}/g, (_, n) => ids[Number(n)] ?? 'missing');
    const r = await handle(ctx, { method: s.method, url, headers: { 'x-merchant-id': s.merchant }, body: s.body });
    const id = (r.body as { id?: unknown } | null)?.id;
    ids.push(typeof id === 'string' ? id : '');
    out.push(`${r.status} ${JSON.stringify(r.body)}`);
  }
  // canonicalise generated ids (order of first appearance) so id-generation order is not part of the contract
  const map = new Map<string, string>();
  return out.map((line) => line.replace(/"(ch|evt|re)_[0-9A-Za-z-]+"/g, (m, p) => {
    if (m === '"ch_missing"') return m;
    if (!map.has(m)) map.set(m, `"${p}_#${map.size + 1}"`);
    return map.get(m)!;
  }));
}

if (process.argv[2] === '--record') console.log(JSON.stringify(await replay(), null, 2));
