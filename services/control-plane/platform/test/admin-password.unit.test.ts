import { describe, expect, it } from 'vitest';
import { hashPassword, needsRehash, passwordProblems, verifyPassword } from '../src/admin/password.js';
import { AttemptLimiter } from '../src/admin/password.service.js';

const FAST = { logN: 10, r: 8, p: 1 };

describe('password hashing', () => {
  it('scrypt hash: salted, self-describing, verifies only the right password (NFKC-normalised)', async () => {
    const a = await hashPassword('Ｐassword with width', FAST);
    const b = await hashPassword('Ｐassword with width', FAST);
    expect(a).not.toBe(b); // per-password salt
    expect(a).toMatch(/^scrypt\$10\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(await verifyPassword('Password with width', a)).toBe(true); // full-width P == P after NFKC
    expect(await verifyPassword('password with width', a)).toBe(false);
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$40$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA')).toBe(false); // absurd cost refused
    expect(needsRehash(a, { logN: 17, r: 8, p: 1 })).toBe(true);
    expect(needsRehash(a, FAST)).toBe(false);
  });

  it('policy: length, repeated character, e-mail derived, common passwords', () => {
    expect(passwordProblems('short', { minLength: 12 })).toContain('must be at least 12 characters');
    expect(passwordProblems('aaaaaaaaaaaaaaa', { minLength: 12 })).toContain('must not repeat a single character');
    expect(passwordProblems('carol.smith-2024!', { minLength: 12 }, { email: 'carol.smith@example.com' })).toContain('must not contain your e-mail name');
    expect(passwordProblems('correcthorsebatterystaple', { minLength: 12 })).toContain('is too common');
    expect(passwordProblems('a quiet blue harbour at noon', { minLength: 12 }, { email: 'carol@example.com' })).toEqual([]);
    expect(passwordProblems('x'.repeat(10) + 'y'.repeat(250), { minLength: 12 })).toContain('must be at most 256 characters');
  });

  it('attempt limiter: fixed window per key', () => {
    let t = 0;
    const l = new AttemptLimiter(2, 1000, () => t);
    expect([l.hit('k'), l.hit('k'), l.hit('k'), l.hit('other')]).toEqual([true, true, false, true]);
    t = 1000;
    expect(l.hit('k')).toBe(true);
  });
});

describe('profile activity helpers', () => {
  it('streaks: longest run and the run ending today or yesterday', async () => {
    const { streaks } = await import('../src/admin/admin.facade.js');
    expect(streaks([], '2026-12-01')).toEqual({ longestStreak: 0, currentStreak: 0 });
    expect(streaks(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-20', '2026-11-30', '2026-12-01'], '2026-12-01')).toEqual({ longestStreak: 3, currentStreak: 2 });
    expect(streaks(['2026-11-29', '2026-11-30'], '2026-12-01')).toEqual({ longestStreak: 2, currentStreak: 2 });
    expect(streaks(['2026-11-28'], '2026-12-01')).toEqual({ longestStreak: 1, currentStreak: 0 });
  });
  it('validTimeZone accepts IANA zones only', async () => {
    const { validTimeZone } = await import('../src/admin/admin.facade.js');
    expect(validTimeZone('Asia/Ho_Chi_Minh')).toBe('Asia/Ho_Chi_Minh');
    expect(validTimeZone('Etc/GMT+7')).toBe('Etc/GMT+7');
    expect(validTimeZone("UTC'; drop table x;--")).toBeNull();
    expect(validTimeZone('Mars/Olympus')).toBeNull();
    expect(validTimeZone(undefined)).toBeNull();
  });
});
