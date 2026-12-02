/**
 * BT-020 hidden check "axe" — an axe-like RULE CHECK without a browser (axe-core / Playwright are not available):
 * server-rendered /checkout markup in the empty, error and filled states + the declared CSS of app/globals.css at
 * 375 / 768 / 1440 px. Rules (WCAG 2.1 AA):
 *   label (1.3.1/4.1.2)        every input/select/textarea has a visible <label> (placeholder does not count)
 *   autocomplete (1.3.5)       personal-data and card fields carry the right autocomplete token
 *   aria references            ids are unique; aria-describedby / aria-labelledby point at existing elements
 *   button/link name (4.1.2)   every button and link has a text alternative
 *   step indicator (1.3.1)     exactly one aria-current="step" inside a list
 *   color-contrast (1.4.3)     declared text colours vs their declared background >= 4.5:1 (classes used on the page)
 *   focus-visible (2.4.7/1.4.11) no outline removal on :focus; every interactive element gets a :focus-visible
 *                              outline >= 2px whose colour has >= 3:1 against the page background
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { all, byId, closest, squash, text, type El } from '../lib/dom.ts';
import { computed, contrast, backgroundOf, parseColor, toPx, type Rule } from '../lib/css.ts';
import { AUTOCOMPLETE, checkoutStates, cssRules, type State } from './support.ts';

const VIEWPORTS = [375, 768, 1440];
let states: State[];
let rules: Rule[];
before(async () => {
  states = await checkoutStates();
  rules = cssRules();
});

const isControl = (e: El) =>
  (e.tag === 'input' && !['hidden', 'submit', 'button', 'reset', 'image'].includes(e.attrs.type ?? 'text'))
  || e.tag === 'select' || e.tag === 'textarea';

function labelText(doc: El, ctl: El): string {
  const parts: string[] = [];
  if (ctl.attrs.id) for (const l of all(doc, (e) => e.tag === 'label' && e.attrs.for === ctl.attrs.id)) parts.push(text(l));
  const wrap = closest(ctl, (e) => e.tag === 'label');
  if (wrap) parts.push(text(wrap));
  return squash(parts.join(' '));
}

test('states render (empty 200, error 422, filled 422)', () => {
  assert.deepEqual(states.map((s) => s.status), [200, 422, 422]);
});

test('label: every form control has a visible <label>', () => {
  for (const s of states) {
    const controls = all(s.doc, isControl);
    assert.ok(controls.length >= 9, `${s.name}: expected the checkout form controls`);
    for (const c of controls) {
      assert.ok(labelText(s.doc, c), `${s.name}: <${c.tag} name="${c.attrs.name}"> has no <label> (placeholder is not a label)`);
    }
  }
});

test('autocomplete: personal-data and card fields carry the right token', () => {
  for (const s of states) {
    for (const [name, tokens] of Object.entries(AUTOCOMPLETE)) {
      const c = all(s.doc, (e) => isControl(e) && e.attrs.name === name)[0];
      assert.ok(c, `${s.name}: field ${name}`);
      const ac = (c.attrs.autocomplete ?? '').trim().split(/\s+/).pop() ?? '';
      assert.ok(tokens.includes(ac), `${s.name}: ${name} autocomplete="${c.attrs.autocomplete ?? ''}" (expected ${tokens.join(' | ')})`);
    }
  }
});

test('aria references: unique ids, describedby / labelledby resolve', () => {
  for (const s of states) {
    const ids = all(s.doc, (e) => 'id' in e.attrs).map((e) => e.attrs.id);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.deepEqual(dup, [], `${s.name}: duplicate ids`);
    for (const e of all(s.doc, (x) => 'aria-describedby' in x.attrs || 'aria-labelledby' in x.attrs)) {
      for (const ref of `${e.attrs['aria-describedby'] ?? ''} ${e.attrs['aria-labelledby'] ?? ''}`.trim().split(/\s+/)) {
        const t = byId(s.doc, ref);
        assert.ok(t && squash(text(t)), `${s.name}: <${e.tag}> references #${ref} which is missing or empty`);
      }
    }
  }
});

test('button / link name: every button and link has a text alternative', () => {
  for (const s of states) {
    for (const e of all(s.doc, (x) => x.tag === 'button' || (x.tag === 'a' && 'href' in x.attrs))) {
      assert.ok(squash(text(e)) || e.attrs['aria-label'] || e.attrs['aria-labelledby'], `${s.name}: <${e.tag}> without a name`);
    }
  }
});

test('step indicator: exactly one aria-current="step" inside a list', () => {
  for (const s of states) {
    const cur = all(s.doc, (e) => e.attrs['aria-current'] === 'step');
    assert.equal(cur.length, 1, `${s.name}: expected one aria-current="step", got ${cur.length}`);
    assert.ok(closest(cur[0], (e) => e.tag === 'ol' || e.tag === 'ul'), `${s.name}: the step indicator is not a list`);
    assert.match(squash(text(cur[0])), /details/i, `${s.name}: the current step is "Details"`);
  }
});

test('color-contrast: declared text colours >= 4.5:1 against their background', () => {
  const used = new Set<string>();
  for (const s of states) for (const e of all(s.doc)) for (const c of (e.attrs.class ?? '').split(/\s+/)) if (c) used.add(c);
  const classes = [...new Set(rules.flatMap((r) => r.selectors).filter((sel) => /^\.[\w-]+$/.test(sel)))]
    .filter((sel) => used.has(sel.slice(1)));
  for (const vw of VIEWPORTS) {
    const body = computed(rules, 'body', vw);
    const bodyFg = parseColor(body.color) ?? [0, 0, 0];
    const bodyBg = backgroundOf(body) ?? [255, 255, 255];
    for (const sel of classes) {
      const d = computed(rules, sel, vw);
      const ownFg = parseColor(d.color);
      const ownBg = backgroundOf(d);
      if (!ownFg && !ownBg) continue;
      const ratio = contrast(ownFg ?? bodyFg, ownBg ?? bodyBg);
      assert.ok(ratio >= 4.5, `${vw}px: ${sel} text contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  }
});

function outlineOf(d: Record<string, string>): { width: number; color: [number, number, number] | null; none: boolean } {
  const parts = (d.outline ?? '').split(/\s+(?![^(]*\))/).filter(Boolean);
  let width = toPx(d['outline-width']);
  let color = parseColor(d['outline-color']);
  let none = d['outline-style'] === 'none';
  for (const p of parts) {
    if (p === 'none' || p === '0') none = true;
    else if (!Number.isNaN(toPx(p))) width = toPx(p);
    else if (parseColor(p)) color = parseColor(p);
  }
  return { width: Number.isNaN(width) ? (parts.length ? 3 : 0) : width, color, none };
}

test('focus-visible: no outline removal, every interactive element gets a >= 2px, >= 3:1 focus outline', () => {
  for (const r of rules) {
    for (const sel of r.selectors) {
      const removesFocus = (/:focus\b(?!-visible|-within)/.test(sel) && !/:focus:not\(:focus-visible\)/.test(sel)) || sel === '*';
      if (!removesFocus) continue;
      const o = outlineOf(r.decls);
      assert.ok(!(o.none || (('outline' in r.decls || 'outline-width' in r.decls) && o.width === 0)),
        `"${sel}" removes the focus outline`);
    }
  }
  const interactive = all(states[1].doc, (e) =>
    (e.tag === 'a' && 'href' in e.attrs) || e.tag === 'button' || e.tag === 'select' || e.tag === 'textarea'
    || (e.tag === 'input' && e.attrs.type !== 'hidden') || ('tabindex' in e.attrs && e.attrs.tabindex !== '-1'));
  for (const vw of VIEWPORTS) {
    const bg = backgroundOf(computed(rules, 'body', vw)) ?? [255, 255, 255];
    for (const e of interactive) {
      const cands = [':focus-visible', '*:focus-visible', `${e.tag}:focus-visible`,
        ...(e.attrs.class ?? '').split(/\s+/).filter(Boolean).map((c) => `.${c}:focus-visible`)];
      const merged = Object.assign({}, ...cands.map((c) => computed(rules, c, vw)));
      const o = outlineOf(merged);
      const label = `${vw}px: <${e.tag}${e.attrs.class ? ` class="${e.attrs.class}"` : ''}>`;
      assert.ok(!o.none && o.width >= 2, `${label} has no >= 2px :focus-visible outline`);
      const color = o.color ?? parseColor(computed(rules, 'body', vw).color);
      assert.ok(color && contrast(color, bg) >= 3, `${label} focus outline contrast < 3:1`);
    }
  }
});
