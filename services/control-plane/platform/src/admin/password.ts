/**
 * Password hashing for console sign-in: scrypt (node:crypto, memory-hard), per-password 16-byte salt, parameters stored
 * with the hash so they can be raised later (`needsRehash`). Format: `scrypt$<logN>$<r>$<p>$<b64u salt>$<b64u hash>`.
 * Verification is constant-time. No plaintext is ever stored or logged.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const scrypt = (pw: string, salt: Buffer, len: number, o: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(pw.normalize('NFKC'), salt, len, o, (e, k) => (e ? reject(e) : resolve(k))));

export interface ScryptParams { logN: number; r: number; p: number }
/** ~64 MiB, ~100 ms on a current server core (OWASP: N=2^17, r=8, p=1). Tests may lower it. */
export const DEFAULT_SCRYPT: ScryptParams = { logN: 17, r: 8, p: 1 };
const KEY_LEN = 32;
const b64u = (b: Buffer) => b.toString('base64url');

const maxmem = (s: ScryptParams) => 128 * s.r * (2 ** s.logN) * 2 + 1024 * 1024;

export async function hashPassword(pw: string, params: ScryptParams = DEFAULT_SCRYPT): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, KEY_LEN, { N: 2 ** params.logN, r: params.r, p: params.p, maxmem: maxmem(params) });
  return `scrypt$${params.logN}$${params.r}$${params.p}$${b64u(salt)}$${b64u(key)}`;
}

function parse(stored: string): (ScryptParams & { salt: Buffer; key: Buffer }) | null {
  const m = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{16,})$/.exec(stored);
  if (!m) return null;
  const logN = Number(m[1]); const r = Number(m[2]); const p = Number(m[3]);
  if (logN < 10 || logN > 20 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  return { logN, r, p, salt: Buffer.from(m[4]!, 'base64url'), key: Buffer.from(m[5]!, 'base64url') };
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const h = parse(stored);
  if (!h) return false;
  const key = await scrypt(pw, h.salt, h.key.length, { N: 2 ** h.logN, r: h.r, p: h.p, maxmem: maxmem(h) });
  return key.length === h.key.length && timingSafeEqual(key, h.key);
}

export function needsRehash(stored: string, params: ScryptParams = DEFAULT_SCRYPT): boolean {
  const h = parse(stored);
  return !h || h.logN < params.logN || h.r !== params.r || h.p !== params.p;
}

/** Spend the same work as a real verification when there is no user / no credential (no timing oracle). */
let dummy: Promise<string> | null = null;
export async function burnVerification(params: ScryptParams = DEFAULT_SCRYPT): Promise<void> {
  dummy ??= hashPassword(randomBytes(16).toString('hex'), params);
  await verifyPassword('not-the-password', await dummy);
}

export interface PasswordRules { minLength: number }
export const MAX_PASSWORD_LENGTH = 256;

/** Policy check (NIST SP 800-63B style: length over composition rules; no identity-derived passwords). Returns problems. */
export function passwordProblems(pw: string, rules: PasswordRules, identity: { email?: string | null; displayName?: string | null } = {}): string[] {
  const out: string[] = [];
  const len = [...pw.normalize('NFKC')].length;
  if (len < rules.minLength) out.push(`must be at least ${rules.minLength} characters`);
  if (len > MAX_PASSWORD_LENGTH) out.push(`must be at most ${MAX_PASSWORD_LENGTH} characters`);
  if (/^(.)\1+$/u.test(pw)) out.push('must not repeat a single character');
  const lower = pw.toLowerCase();
  const local = identity.email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && lower.includes(local)) out.push('must not contain your e-mail name');
  if (identity.email && lower === identity.email.toLowerCase()) out.push('must not be your e-mail address');
  if (COMMON.has(lower)) out.push('is too common');
  return out;
}

const COMMON = new Set([
  'password', 'password1', 'password123', 'passw0rd', '123456789012', '1234567890', 'qwertyuiop', 'qwerty123456', 'iloveyou',
  'letmein', 'welcome', 'welcome123', 'admin', 'administrator', 'changeme', 'changeme123', 'abc123456789', 'trustno1',
  'p@ssw0rd', 'p@ssword123', 'secret123456', 'correcthorsebatterystaple',
]);
