// Money.
//  - Money (v1)  : { amount: number (MAJOR units, e.g. 12.34), currency } — ONLY at the v1 HTTP boundary.
//  - MoneyV2     : { amount_minor: bigint-as-string, currency: ISO-4217 } — everything internal.
// Conversions respect the currency exponent table of packages/money (JPY 0, USD 2, KWD 3, ...); arithmetic happens
// on bigint minor units only.
import { exponentOf, isCurrency } from '../../money/src/index.ts';
import { check, object, string, type Result, type Validator } from './validate.ts';

export interface Money {
  amount: number;
  currency: string;
}

export interface MoneyV2 {
  amount_minor: string;
  currency: string;
}

const positiveNumber = (): Validator<number> => (v, p = '$') =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? [] : [{ path: p, message: 'expected positive number' }];

export const moneySchema = object<Money>({
  amount: positiveNumber(),
  currency: string({ min: 3, max: 3 }),
});

export function validateMoney(value: unknown): Result<Money> {
  const r = check(moneySchema, value);
  if (r.ok && !isCurrency(r.value.currency)) return { ok: false, issues: [{ path: '$.currency', message: 'unsupported currency' }] };
  return r;
}

export const money = (amount: number, currency: string): Money => ({ amount, currency });

/** Major-unit number -> MoneyV2. Throws RangeError for unknown currencies or more decimals than the currency has. */
export function fromMajor(amount: number, currency: string): MoneyV2 {
  const exp = exponentOf(currency);
  if (typeof amount !== 'number' || !Number.isFinite(amount) || Math.abs(amount) >= 1e15) throw new RangeError(`invalid amount: ${amount}`);
  const fixed = amount.toFixed(exp);
  if (Number(fixed) !== amount) throw new RangeError(`${amount} has more than ${exp} decimal(s) for ${currency}`);
  return { amount_minor: BigInt(fixed.replace('.', '')).toString(), currency };
}

/** MoneyV2 -> major-unit number (exact for every amount below 2^53 minor units). */
export function toMajor(m: MoneyV2): number {
  return Number(BigInt(m.amount_minor)) / 10 ** exponentOf(m.currency);
}

export const moneyV2 = (amountMinor: bigint | number | string, currency: string): MoneyV2 => {
  exponentOf(currency);
  return { amount_minor: BigInt(amountMinor).toString(), currency };
};

function sameCurrency(a: MoneyV2, b: MoneyV2): void {
  if (a.currency !== b.currency) throw new RangeError(`currency mismatch: ${a.currency} vs ${b.currency}`);
}

export function addMoney(a: MoneyV2, b: MoneyV2): MoneyV2 {
  sameCurrency(a, b);
  return moneyV2(BigInt(a.amount_minor) + BigInt(b.amount_minor), a.currency);
}

export function subtractMoney(a: MoneyV2, b: MoneyV2): MoneyV2 {
  sameCurrency(a, b);
  return moneyV2(BigInt(a.amount_minor) - BigInt(b.amount_minor), a.currency);
}

export function sumMoney(items: readonly MoneyV2[], currency: string): MoneyV2 {
  return items.reduce((acc, m) => addMoney(acc, m), moneyV2(0, currency));
}

/** v1 HTTP adapter: MoneyV2 -> Money. */
export const toMoneyV1 = (m: MoneyV2): Money => ({ amount: toMajor(m), currency: m.currency });

/** v1 HTTP adapter: Money -> MoneyV2. */
export const fromMoneyV1 = (m: Money): MoneyV2 => fromMajor(m.amount, m.currency);
