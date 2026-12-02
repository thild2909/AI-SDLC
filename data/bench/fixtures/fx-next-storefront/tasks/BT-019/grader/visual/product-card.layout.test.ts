/**
 * BT-019 hidden check — "visual" layout check WITHOUT a browser (no Playwright / pixel diff available):
 * it reads the declared CSS of app/globals.css through a simplified cascade at the viewports 375, 768 and 1440 px
 * and the server-rendered markup of /category/shoes, and asserts what makes the product grid overflow:
 *   - grid column count 2 / 3 / 4 and tracks that long content cannot widen (minmax(0, 1fr) or a min-width: 0 card)
 *   - no fixed width / min-width / flex-basis on card parts wider than one column at that viewport
 *   - names clamped to 2 lines (line-clamp + overflow hidden + long-word breaking), full name in text and title
 *   - prices kept on one line (no flex-wrap, white-space: nowrap) at >= 360 px
 *   - desktop (1440 px): the declared colours / spacing / typography of the card equal the approved reference
 *   - no inline styles; every card keeps its "Add to cart" button; images have an alt attribute
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCss, computed, toPx, type Rule } from '../lib/css.ts';
import { parse, byClass, all, text, squash } from '../lib/dom.ts';
import { resetDb } from '../../lib/db/client.ts';
import { listProducts } from '../../lib/db/products.ts';
import { handle } from '../../lib/router.ts';

const VIEWPORTS: [number, number][] = [[375, 2], [768, 3], [1440, 4]];
const CARD_PARTS = ['.product-card', '.product-card__image', '.product-card__name', '.product-card__prices', '.price',
  '.price--sale', '.price--original', '.product-card__add'];

let rules: Rule[];
let html: string;
before(async () => {
  rules = parseCss(readFileSync(new URL('../../app/globals.css', import.meta.url), 'utf8'));
  resetDb(':memory:');
  const res = await handle(new Request('http://grader.local/category/shoes'));
  assert.equal(res.status, 200, '/category/shoes must render');
  html = await res.text();
});

function tracks(value: string | undefined): string[] {
  if (!value) return [];
  const rep = value.match(/^repeat\(\s*(\d+)\s*,\s*(.+)\)$/);
  if (rep) return Array.from({ length: Number(rep[1]) }, () => rep[2].replace(/\s+/g, ''));
  return (value.match(/minmax\([^)]*\)|[^\s]+/g) ?? []).map((t) => t.replace(/\s+/g, ''));
}

function sides(v: string | undefined): number[] {
  const p = (v ?? '0').split(/\s+/).map(toPx).map((n) => (Number.isNaN(n) ? 0 : n));
  return p.length === 1 ? [p[0], p[0], p[0], p[0]] : p.length === 2 || p.length === 3 ? [p[0], p[1], p[2] ?? p[0], p[1]] : p;
}

/** Content width of one card at `vw` (container max-width / padding, grid gap, card padding + border). */
function cardContentWidth(vw: number, cols: number): number {
  const c = computed(rules, '.container', vw);
  const max = toPx(c['max-width']);
  const [, padR, , padL] = sides(c.padding);
  const inner = Math.min(vw, Number.isNaN(max) ? vw : max) - padL - padR;
  const g = computed(rules, '.product-grid', vw);
  const gap = toPx((g['column-gap'] ?? g.gap ?? '0').split(/\s+/).pop());
  const col = (inner - (Number.isNaN(gap) ? 0 : gap) * (cols - 1)) / cols;
  const card = computed(rules, '.product-card', vw);
  const [, cpr, , cpl] = sides(card.padding);
  return col - cpl - cpr - 2;
}

test('grid shows 2 / 3 / 4 columns at 375 / 768 / 1440 px', () => {
  for (const [vw, cols] of VIEWPORTS) {
    const t = tracks(computed(rules, '.product-grid', vw)['grid-template-columns']);
    assert.equal(t.length, cols, `${vw}px: expected ${cols} grid columns, got ${t.length} (${t.join(' ')})`);
  }
});

test('long content cannot widen the grid tracks past the viewport', () => {
  for (const [vw] of VIEWPORTS) {
    const t = tracks(computed(rules, '.product-grid', vw)['grid-template-columns']);
    const safeTracks = t.length > 0 && t.every((x) => /^minmax\(0(px)?,/.test(x));
    const cardMin = computed(rules, '.product-card', vw)['min-width'];
    const safeCard = cardMin !== undefined && toPx(cardMin) === 0;
    assert.ok(safeTracks || safeCard,
      `${vw}px: tracks "${t.join(' ')}" use an automatic minimum and .product-card has min-width ${cardMin ?? 'auto'}`);
  }
});

test('no card part declares a fixed width wider than one column', () => {
  for (const [vw, cols] of VIEWPORTS) {
    const avail = cardContentWidth(vw, cols);
    for (const sel of CARD_PARTS) {
      const d = computed(rules, sel, vw);
      for (const prop of ['width', 'min-width', 'flex-basis']) {
        const px = toPx(d[prop]);
        if (Number.isNaN(px)) continue;
        assert.ok(px <= avail, `${vw}px: ${sel} { ${prop}: ${d[prop]} } is wider than the ${avail.toFixed(0)}px a card has`);
      }
    }
  }
});

test('product names clamp to 2 lines and break long words', () => {
  for (const [vw] of VIEWPORTS) {
    const d = computed(rules, '.product-card__name', vw);
    assert.ok(d['-webkit-line-clamp'] === '2' || d['line-clamp'] === '2', `${vw}px: .product-card__name is not clamped to 2 lines`);
    if (d['-webkit-line-clamp'] === '2' && d['line-clamp'] !== '2') {
      assert.equal(d.display, '-webkit-box', `${vw}px: -webkit-line-clamp needs display: -webkit-box`);
    }
    assert.equal(d.overflow, 'hidden', `${vw}px: .product-card__name needs overflow: hidden`);
    assert.notEqual(d['white-space'], 'nowrap', `${vw}px: .product-card__name must wrap`);
    const breaks = ['anywhere', 'break-word'].includes(d['overflow-wrap'] ?? d['word-wrap'] ?? '')
      || ['break-word', 'break-all'].includes(d['word-break'] ?? '');
    assert.ok(breaks, `${vw}px: a single long word in a name must be allowed to break (overflow-wrap / word-break)`);
  }
});

test('prices stay on one line at 375 / 768 / 1440 px', () => {
  for (const [vw] of VIEWPORTS) {
    const box = computed(rules, '.product-card__prices', vw);
    if ((box.display ?? '').includes('flex')) {
      assert.notEqual(box['flex-wrap'], 'wrap', `${vw}px: .product-card__prices wraps (flex-wrap: wrap)`);
    }
    const nowrap = box['white-space'] === 'nowrap' || computed(rules, '.price', vw)['white-space'] === 'nowrap';
    assert.ok(nowrap, `${vw}px: a price can break across lines (no white-space: nowrap on .price / .product-card__prices)`);
  }
});

test('markup: full names (text + title), no inline styles, add-to-cart kept, images have alt', () => {
  const doc = parse(html);
  assert.equal(all(doc, (e) => 'style' in e.attrs).length, 0, 'inline style attributes are not allowed');
  const products = listProducts('shoes');
  const cards = byClass(doc, 'product-card');
  assert.equal(cards.length, products.length, 'one card per product');
  for (const p of products) {
    const card = cards.find((c) => c.attrs['data-product-id'] === p.id);
    assert.ok(card, `card for ${p.id}`);
    const name = byClass(card, 'product-card__name')[0];
    assert.ok(name, `${p.id}: .product-card__name element`);
    assert.equal(squash(text(name)), p.name, `${p.id}: the full name must be in the markup (clamp with CSS, not by truncating)`);
    assert.equal(name.attrs.title, p.name, `${p.id}: title attribute with the full name`);
    const btn = all(card, (e) => e.tag === 'button' && /add to cart/i.test(text(e)));
    assert.equal(btn.length, 1, `${p.id}: "Add to cart" button`);
    for (const img of all(card, (e) => e.tag === 'img')) assert.ok('alt' in img.attrs, `${p.id}: img without alt`);
  }
});

/** Declared desktop appearance of the approved (pre-change) card at 1440 px. */
const DESKTOP_REFERENCE: Record<string, Record<string, string>> = 
{
  ".product-grid": {
    "gap": "16px"
  },
  ".product-card": {
    "background": "#ffffff",
    "border": "1px solid #d1d5db",
    "border-radius": "8px",
    "padding": "12px",
    "gap": "8px"
  },
  ".product-card__image": {
    "background": "#f9fafb",
    "border-radius": "8px",
    "width": "100%",
    "aspect-ratio": "1 / 1"
  },
  ".product-card__name": {
    "font-size": "16px",
    "font-weight": "600",
    "margin": "0"
  },
  ".product-card__prices": {
    "gap": "8px",
    "margin": "0"
  },
  ".price": {
    "color": "#111827",
    "font-weight": "600"
  },
  ".price--sale": {
    "color": "#b91c1c"
  },
  ".price--original": {
    "color": "#4b5563",
    "font-size": "14px",
    "font-weight": "400"
  },
  ".product-card__add": {
    "width": "100%"
  },
  ".btn": {
    "border": "1px solid transparent",
    "border-radius": "8px",
    "padding": "8px 16px",
    "font-weight": "600",
    "text-decoration": "none"
  },
  ".btn-secondary": {
    "color": "#1e40af",
    "background": "#ffffff",
    "border-color": "#1e40af"
  }
}
;
const PROPS = ['color', 'background', 'background-color', 'border', 'border-color', 'border-radius', 'padding', 'font-size',
  'font-weight', 'font-family', 'gap', 'text-decoration', 'box-shadow', 'width', 'margin', 'aspect-ratio'];

test('desktop (1440 px) card appearance is unchanged', () => {
  for (const [sel, ref] of Object.entries(DESKTOP_REFERENCE)) {
    const c = computed(rules, sel, 1440);
    const now = Object.fromEntries(PROPS.filter((p) => p in c).map((p) => [p, c[p]]));
    assert.deepEqual(now, ref, `${sel} at 1440px differs from the approved desktop reference`);
  }
});
