// HTTP boundary adapter: the public v1 API speaks Money (major units); internals use MoneyV2 / integer minor units.
import { fromMajor, moneyV2, subtractMoney, toMoneyV1, type MoneyV2 } from '../../../packages/contracts/src/index.ts';

/** Parses a v1 Money body; null when the amount has more decimals than the currency allows. */
export function parseMoneyV1(amount: number, currency: string): MoneyV2 | null {
  try {
    return fromMajor(amount, currency);
  } catch {
    return null;
  }
}

export const majorOf = (minor: number, currency: string) => toMoneyV1(moneyV2(minor, currency)).amount;

export const remainingMajor = (amountMinor: number, refundedMinor: number, currency: string) =>
  toMoneyV1(subtractMoney(moneyV2(amountMinor, currency), moneyV2(refundedMinor, currency))).amount;

/** Integer minor units for storage (charges.amount_minor is an INTEGER column). */
export const storageMinor = (m: MoneyV2) => Number(BigInt(m.amount_minor));
