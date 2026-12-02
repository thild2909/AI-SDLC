// Money as exposed by the v1 HTTP API and used across apps: amount is a decimal amount in MAJOR units (12.34 USD).
import { isCurrency } from '../../money/src/index.ts';
import { check, object, string, type Result, type Validator } from './validate.ts';

export interface Money {
  amount: number;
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
