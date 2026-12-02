export const CHECKOUT_FIELDS = [
  'name', 'email', 'address', 'city', 'postal_code', 'card_number', 'exp_month', 'exp_year', 'cvc',
] as const;

export type CheckoutField = (typeof CHECKOUT_FIELDS)[number];
export type CheckoutValues = Partial<Record<CheckoutField, string>>;
export type CheckoutErrors = Partial<Record<CheckoutField, string>>;

export const FIELD_LABELS: Record<CheckoutField, string> = {
  name: 'Full name',
  email: 'Email',
  address: 'Street address',
  city: 'City',
  postal_code: 'Postal code',
  card_number: 'Card number',
  exp_month: 'Expiry month',
  exp_year: 'Expiry year',
  cvc: 'Security code (CVC)',
};

export function validateCheckout(v: CheckoutValues, now: Date = new Date()): CheckoutErrors {
  const e: CheckoutErrors = {};
  const val = (k: CheckoutField) => (v[k] ?? '').trim();
  if (!val('name')) e.name = 'Enter your full name';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(val('email'))) e.email = 'Enter an email address like name@example.com';
  if (!val('address')) e.address = 'Enter your street address';
  if (!val('city')) e.city = 'Enter your city';
  if (!/^[A-Za-z0-9 -]{3,10}$/.test(val('postal_code'))) e.postal_code = 'Enter a valid postal code';
  if (!/^\d{12,19}$/.test(val('card_number').replace(/[\s-]/g, ''))) e.card_number = 'Enter a card number of 12 to 19 digits';
  const m = Number(val('exp_month'));
  const y = Number(val('exp_year'));
  if (!(m >= 1 && m <= 12)) e.exp_month = 'Select the expiry month';
  if (!y) e.exp_year = 'Select the expiry year';
  else if (!e.exp_month && (y < now.getUTCFullYear() || (y === now.getUTCFullYear() && m < now.getUTCMonth() + 1))) {
    e.exp_year = 'The card has expired';
  }
  if (!/^\d{3,4}$/.test(val('cvc'))) e.cvc = 'Enter the 3 or 4 digit security code';
  return e;
}
