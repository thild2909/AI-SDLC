/**
 * BT-020 hidden check "keyboard" — keyboard operability WITHOUT a browser: derives the Tab order from the
 * server-rendered /checkout markup (DOM order, tabindex), checks every field and a real submit control are reachable,
 * "presses Enter" on the submit control by posting the form exactly as a browser would serialise it, and checks the
 * error state's focus management (error summary focused on load, each error linked to its field and announced).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { all, byId, closest, squash, text, type El } from '../lib/dom.ts';
import { FIELDS, VALID, checkoutStates, request, type State } from './support.ts';

let states: State[];
before(async () => {
  states = await checkoutStates();
});

const NATIVE = (e: El) => (e.tag === 'a' && 'href' in e.attrs) || ['button', 'select', 'textarea', 'summary'].includes(e.tag)
  || (e.tag === 'input' && e.attrs.type !== 'hidden');

function tabSequence(doc: El): El[] {
  return all(doc, (e) => (NATIVE(e) || 'tabindex' in e.attrs) && e.attrs.tabindex !== '-1' && !('disabled' in e.attrs)
    && !closest(e, (x) => 'hidden' in x.attrs || x.attrs['aria-hidden'] === 'true' || 'inert' in x.attrs));
}

const isSubmit = (e: El) => (e.tag === 'button' && (e.attrs.type ?? 'submit') === 'submit') || (e.tag === 'input' && e.attrs.type === 'submit');

test('no positive tabindex and no click handlers on non-focusable elements', () => {
  for (const s of states) {
    for (const e of all(s.doc, (x) => 'tabindex' in x.attrs)) {
      assert.ok(Number(e.attrs.tabindex) <= 0, `${s.name}: <${e.tag} name="${e.attrs.name ?? ''}" tabindex="${e.attrs.tabindex}"> breaks the focus order`);
    }
    for (const e of all(s.doc, (x) => 'onclick' in x.attrs)) {
      assert.ok(NATIVE(e), `${s.name}: <${e.tag} class="${e.attrs.class ?? ''}"> has a click handler but is not keyboard operable`);
    }
  }
});

test('Tab reaches every field and then a real submit control', () => {
  const doc = states[0].doc;
  const seq = tabSequence(doc);
  const form = all(doc, (e) => e.tag === 'form' && all(e, (x) => x.attrs.name === 'card_number').length > 0)[0];
  assert.ok(form, 'checkout <form>');
  const fieldIdx = FIELDS.map((f) => seq.findIndex((e) => e.attrs.name === f && closest(e, (x) => x === form)));
  FIELDS.forEach((f, i) => assert.ok(fieldIdx[i] >= 0, `field ${f} is not reachable with Tab`));
  const submitIdx = seq.findIndex((e) => isSubmit(e) && closest(e, (x) => x === form));
  assert.ok(submitIdx >= 0, 'no keyboard-reachable submit button inside the checkout form');
  assert.ok(submitIdx > Math.max(...fieldIdx), 'the submit button comes before some fields in the Tab order');
  assert.match(squash(text(seq[submitIdx]) || seq[submitIdx].attrs.value || ''), /place order/i, 'submit button is labelled "Place order"');
});

test('keyboard-only completion: fill every field, press Enter on "Place order" → confirmation', async () => {
  const doc = states[0].doc;
  const form = all(doc, (e) => e.tag === 'form' && all(e, (x) => x.attrs.name === 'card_number').length > 0)[0];
  assert.ok(form, 'checkout <form>');
  const submit = tabSequence(doc).find((e) => isSubmit(e) && closest(e, (x) => x === form));
  assert.ok(submit, 'submit control reachable by keyboard');
  const data: Record<string, string> = {};
  for (const c of all(form, (e) => ['input', 'select', 'textarea'].includes(e.tag) && !!e.attrs.name)) {
    const name = c.attrs.name;
    if (c.tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(c.attrs.type ?? '')) continue;
    if (c.tag === 'select') {
      const opts = all(c, (o) => o.tag === 'option').map((o) => o.attrs.value ?? squash(text(o))).filter(Boolean);
      data[name] = opts.includes(VALID[name]) ? VALID[name] : opts[opts.length - 1] ?? '';
    } else if (c.attrs.type === 'hidden') data[name] = c.attrs.value ?? '';
    else data[name] = VALID[name] ?? c.attrs.value ?? '';
  }
  if (submit.attrs.name) data[submit.attrs.name] = submit.attrs.value ?? '';
  const res = await request(form.attrs.action || '/checkout', data, (form.attrs.method ?? 'get').toUpperCase());
  assert.equal(res.status, 303, `submitting the keyboard-filled form returned ${res.status}`);
  assert.equal(res.headers.get('location'), '/checkout/confirmation');
});

test('error state: summary takes focus (role="alert"), each error links to and describes its field', () => {
  const s = states[1];
  const summary = all(s.doc, (e) => e.attrs.role === 'alert' && all(e, (a) => a.tag === 'a').length > 0)[0];
  assert.ok(summary, 'an error summary with role="alert" containing links to the fields');
  assert.ok(summary.attrs.tabindex === '-1' || NATIVE(summary), 'the error summary must be programmatically focusable (tabindex="-1")');
  const scripted = all(s.doc, (e) => e.tag === 'script').some((sc) => summary.attrs.id && text(sc).includes(summary.attrs.id) && /\.focus\(/.test(text(sc)));
  assert.ok('autofocus' in summary.attrs || scripted, 'focus must move to the error summary when the error state renders');
  const links = all(summary, (a) => a.tag === 'a' && (a.attrs.href ?? '').startsWith('#'));
  for (const f of FIELDS) {
    const ctl = all(s.doc, (e) => ['input', 'select', 'textarea'].includes(e.tag) && e.attrs.name === f)[0];
    assert.ok(ctl, `field ${f}`);
    assert.equal(ctl.attrs['aria-invalid'], 'true', `${f}: aria-invalid="true"`);
    assert.ok(ctl.attrs.id && links.some((a) => a.attrs.href === `#${ctl.attrs.id}`), `${f}: the error summary does not link to #${ctl.attrs.id ?? '(no id)'}`);
    const described = (ctl.attrs['aria-describedby'] ?? '').split(/\s+/).filter(Boolean).map((id) => byId(s.doc, id)).filter(Boolean) as El[];
    assert.ok(described.some((d) => squash(text(d)).length > 0), `${f}: error message not associated via aria-describedby`);
  }
});
