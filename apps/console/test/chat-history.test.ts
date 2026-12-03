import { describe, expect, it } from 'vitest';
import { bucketOf, cleanTitle, filterHistory, fold, groupHistory, type HistoryThread } from '../lib/chat-history';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date(2026, 11, 3, 15, 0).getTime(); // local 3 Dec 2026, 15:00
const midnight = new Date(2026, 11, 3).getTime();

const t = (id: string, updatedAt: number, extra: Partial<HistoryThread> = {}): HistoryThread => ({
  id, title: id, updatedAt, messages: [], ...extra,
});

describe('bucketOf', () => {
  it('uses local calendar days', () => {
    expect(bucketOf(midnight + 1, now)).toBe('today');
    expect(bucketOf(midnight - 1, now)).toBe('yesterday');
    expect(bucketOf(midnight - DAY - 1, now)).toBe('week');
    expect(bucketOf(midnight - 8 * DAY, now)).toBe('month');
    expect(bucketOf(midnight - 40 * DAY, now)).toBe('older');
    expect(bucketOf(0, now)).toBe('older');
  });
});

describe('fold', () => {
  it('ignores case and Vietnamese accents', () => {
    expect(fold('Thiết kế ĐĂNG NHẬP')).toBe('thiet ke dang nhap');
  });
});

describe('filterHistory', () => {
  const threads = [
    t('old', 10, { title: 'Stripe checkout', messages: [{ role: 'user', text: 'add payment' }] }),
    t('new', 30, { title: 'Thiết kế đăng nhập', projectId: 'p1', messages: [{ role: 'assistant', text: 'Here is the login flow with OAuth and MFA support.', streaming: true }] }),
    t('mid', 20, { title: '', messages: [{ role: 'user', variant: 'note', text: 'Rejected proposal: secret' }] }),
  ];
  it('lists everything newest first, with defaults', () => {
    const items = filterHistory(threads);
    expect(items.map((i) => i.id)).toEqual(['new', 'mid', 'old']);
    expect(items[0]!.streaming).toBe(true);
    expect(items[1]!.title).toBe('Untitled');
  });
  it('matches title accent-insensitively without a snippet', () => {
    const items = filterHistory(threads, 'dang nhap');
    expect(items.map((i) => i.id)).toEqual(['new']);
    expect(items[0]!.snippet).toBeUndefined();
  });
  it('matches message text with a snippet; every word must match', () => {
    const [hit] = filterHistory(threads, 'oauth');
    expect(hit!.id).toBe('new');
    expect(hit!.snippet).toContain('OAuth');
    expect(filterHistory(threads, 'oauth stripe')).toEqual([]);
  });
  it('does not search decision notes', () => {
    expect(filterHistory(threads, 'secret')).toEqual([]);
  });
  it('filters by project ("" = outside any project)', () => {
    expect(filterHistory(threads, '', 'p1').map((i) => i.id)).toEqual(['new']);
    expect(filterHistory(threads, '', '').map((i) => i.id)).toEqual(['mid', 'old']);
  });
});

describe('groupHistory', () => {
  it('groups in order and omits empty groups', () => {
    const items = filterHistory([t('a', midnight + 10), t('b', midnight - 40 * DAY), t('c', midnight - 10)]);
    expect(groupHistory(items, now).map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ['Today', ['a']], ['Yesterday', ['c']], ['Older', ['b']],
    ]);
  });
});

describe('cleanTitle', () => {
  it('trims, collapses whitespace, bounds, and rejects empty', () => {
    expect(cleanTitle('  a \n b  ')).toBe('a b');
    expect(cleanTitle('   ')).toBeNull();
    expect(cleanTitle('x'.repeat(200))!.length).toBe(120);
  });
});
