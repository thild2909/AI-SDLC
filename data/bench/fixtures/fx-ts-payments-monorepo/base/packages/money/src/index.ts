// ISO-4217 currency table (minor-unit exponents) shared by every workspace.
export const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = Object.freeze({
  USD: 2,
  EUR: 2,
  GBP: 2,
  CHF: 2,
  JPY: 0,
  KRW: 0,
  KWD: 3,
  BHD: 3,
});

export function isCurrency(code: unknown): code is string {
  return typeof code === 'string' && Object.hasOwn(CURRENCY_EXPONENTS, code);
}

export function exponentOf(code: string): number {
  if (!isCurrency(code)) throw new RangeError(`unknown currency: ${String(code)}`);
  return CURRENCY_EXPONENTS[code];
}

/** "1234" USD -> "12.34 USD" (pure string arithmetic, no floats). */
export function formatMinor(amountMinor: number | bigint | string, currency: string): string {
  const exp = exponentOf(currency);
  let digits = BigInt(amountMinor).toString();
  const negative = digits.startsWith('-');
  if (negative) digits = digits.slice(1);
  if (exp > 0) {
    digits = digits.padStart(exp + 1, '0');
    digits = `${digits.slice(0, -exp)}.${digits.slice(-exp)}`;
  }
  return `${negative ? '-' : ''}${digits} ${currency}`;
}
