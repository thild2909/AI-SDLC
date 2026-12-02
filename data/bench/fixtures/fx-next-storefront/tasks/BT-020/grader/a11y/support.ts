/** Shared by the BT-020 graders: render /checkout in its states through the app's own router (no browser). */
import { readFileSync } from 'node:fs';
import { resetDb } from '../../lib/db/client.ts';
import { handle } from '../../lib/router.ts';
import { parse, type El } from '../lib/dom.ts';
import { parseCss, type Rule } from '../lib/css.ts';

export const FIELDS = ['name', 'email', 'address', 'city', 'postal_code', 'card_number', 'exp_month', 'exp_year', 'cvc'];

export const VALID: Record<string, string> = {
  name: 'Kim Keyboard', email: 'kim@example.com', address: '1 Main St', city: 'Springfield', postal_code: '12345',
  card_number: '4242 4242 4242 4242', exp_month: '12', exp_year: '2030', cvc: '123',
};

export const AUTOCOMPLETE: Record<string, string[]> = {
  name: ['name'], email: ['email'], address: ['street-address', 'address-line1'], city: ['address-level2'],
  postal_code: ['postal-code'], card_number: ['cc-number'], exp_month: ['cc-exp-month'], exp_year: ['cc-exp-year'], cvc: ['cc-csc'],
};

export interface State {
  name: string;
  status: number;
  html: string;
  doc: El;
}

export async function request(path: string, form?: Record<string, string>, method = form ? 'POST' : 'GET'): Promise<Response> {
  return handle(new Request(`http://grader.local${path}`, {
    method,
    headers: form ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
    body: form ? new URLSearchParams(form).toString() : undefined,
  }));
}

/** empty (GET), error (empty submit) and filled (every field filled, one invalid) states of /checkout. */
export async function checkoutStates(): Promise<State[]> {
  resetDb(':memory:');
  const out: State[] = [];
  const add = async (name: string, res: Response) => {
    const html = await res.text();
    out.push({ name, status: res.status, html, doc: parse(html) });
  };
  await add('empty', await request('/checkout'));
  await add('error', await request('/api/checkout', {}));
  await add('filled', await request('/api/checkout', { ...VALID, cvc: '1' }));
  return out;
}

export function cssRules(): Rule[] {
  return parseCss(readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8'));
}
