// Hidden acceptance tests for BT-012 (integer minor units / MoneyV2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as contracts from '../packages/contracts/src/index.ts';
import { handle } from '../apps/api/src/app.ts';
import { createCtx } from '../apps/api/src/ctx.ts';
import { generateSettlementReports } from '../apps/worker/src/reports/settlement.ts';
import { replay } from './golden-steps.ts';

type MoneyV2 = { amount_minor: string; currency: string };
const api = contracts as Record<string, unknown>;
const fromMajor = api.fromMajor as (amount: number, currency: string) => MoneyV2;
const toMajor = api.toMajor as (m: MoneyV2) => number;

test('AC-4: fromMajor/toMajor exist and respect currency exponents (JPY 0, USD 2, KWD 3)', () => {
  assert.equal(typeof fromMajor, 'function', 'packages/contracts exports fromMajor');
  assert.equal(typeof toMajor, 'function', 'packages/contracts exports toMajor');
  assert.deepEqual(fromMajor(0.1, 'USD'), { amount_minor: '10', currency: 'USD' });
  assert.deepEqual(fromMajor(12.34, 'USD'), { amount_minor: '1234', currency: 'USD' });
  assert.deepEqual(fromMajor(19.99, 'EUR'), { amount_minor: '1999', currency: 'EUR' });
  assert.deepEqual(fromMajor(500, 'JPY'), { amount_minor: '500', currency: 'JPY' });
  assert.deepEqual(fromMajor(1.234, 'KWD'), { amount_minor: '1234', currency: 'KWD' });
  assert.deepEqual(fromMajor(1.005, 'KWD'), { amount_minor: '1005', currency: 'KWD' });
  assert.equal(toMajor({ amount_minor: '1234', currency: 'KWD' }), 1.234);
  assert.equal(toMajor({ amount_minor: '1234', currency: 'USD' }), 12.34);
  assert.equal(toMajor({ amount_minor: '1234', currency: 'JPY' }), 1234);
  assert.throws(() => fromMajor(1, 'XXX'));
});

test('AC-4: toMajor(fromMajor(x)) round-trips for every currency in the table (seeded generator)', () => {
  let seed = 0x2f6b1d;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (const currency of ['JPY', 'USD', 'KWD', 'EUR', 'BHD']) {
    const exp = { JPY: 0, USD: 2, KWD: 3, EUR: 2, BHD: 3 }[currency]!;
    for (let i = 0; i < 2000; i++) {
      const minor = Math.floor(rnd() * 10 ** (6 + (i % 5)));
      const x = Number(`${Math.floor(minor / 10 ** exp)}${exp ? '.' + String(minor % 10 ** exp).padStart(exp, '0') : ''}`);
      const m = fromMajor(x, currency);
      assert.equal(typeof m.amount_minor, 'string', 'amount_minor is a bigint-as-string');
      assert.equal(m.amount_minor, String(minor), `${x} ${currency}`);
      assert.equal(toMajor(m), x, `${x} ${currency}`);
    }
  }
});

test('AC-2: summing 1,000 charges of 0.10 USD reports exactly 100.00', async () => {
  const ctx = createCtx();
  for (let i = 0; i < 1000; i++) {
    const r = await handle(ctx, { method: 'POST', url: '/v1/charges', headers: { 'x-merchant-id': 'm_sum' }, body: { amount: 0.1, currency: 'USD' } });
    assert.equal(r.status, 201);
  }
  generateSettlementReports(ctx.db, '2026-01', ctx.now());
  const r = await handle(ctx, { method: 'GET', url: '/v1/reports/settlements?period=2026-01', headers: { 'x-merchant-id': 'm_sum' } });
  assert.equal(r.status, 200);
  const body = r.body as { gross: { amount: number; currency: string }; net: { amount: number }; refunds: { amount: number } };
  assert.equal(body.gross.amount, 100);
  assert.equal(body.gross.currency, 'USD');
  assert.equal(body.net.amount, 100);
  assert.equal(body.refunds.amount, 0);
});

test('AC-3: public /v1/charges responses are byte-identical to the snapshot golden set', async () => {
  const golden = JSON.parse(readFileSync(new URL('./golden/charges-v1.json', import.meta.url), 'utf8')) as string[];
  assert.deepEqual(await replay(), golden);
});

// AC-1: no arithmetic on Money.amount (major-unit number) and no hand-rolled x100 / /100 scaling in apps/**/src.
const RULES: [string, RegExp][] = [
  ['arithmetic on .amount', /\.amount\b(?!_)\s*(?:[-+*/%]|\*\*)(?!\/)/],
  ['arithmetic on .amount', /(?:[-+*/%]|\*\*)=?\s*[\w$.()[\]]*\.amount\b(?!_)/],
  ['decimal scaling by 100', /[*/]\s*100\b|\b100\s*[*/]/],
  ['decimal scaling by 10 **', /\b10\s*\*\*/],
  ['Math.round on money', /Math\.round\([^)]*amount/],
];

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (e.endsWith('.ts')) yield p;
  }
}

test('AC-1: no arithmetic on Money.amount remains in apps/**/src', () => {
  const findings: string[] = [];
  let files = 0;
  for (const app of readdirSync('apps')) {
    for (const f of sources(join('apps', app, 'src'))) {
      files++;
      readFileSync(f, 'utf8').split(/\r?\n/).forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"/g, "''");
        for (const [id, re] of RULES) if (re.test(code)) findings.push(`${f}:${i + 1} [${id}] ${line.trim()}`);
      });
    }
  }
  assert.ok(files > 0);
  assert.deepEqual(findings, []);
});
