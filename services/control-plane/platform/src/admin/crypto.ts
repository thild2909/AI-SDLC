/**
 * Admin crypto primitives (node:crypto only):
 *  - KMS-like envelope encryption: a fresh 256-bit DEK encrypts the secret (AES-256-GCM), the DEK is wrapped by the
 *    key-encryption key (KEK, from env `MSN_ADMIN_KEK`, base64 32 bytes) with AES-256-GCM. Both layers are bound to the
 *    tenant + purpose through AAD, so a ciphertext copied to another tenant/secret does not decrypt.
 *    The same envelope format is decrypted by the tool-gateway (src/integrations/envelope.ts there).
 *  - Opaque bearer credentials `<kind>.<b64url(tenant)>.<id>.<secret>`: only sha-256(secret) is stored; the tenant
 *    is carried in the token so lookups run under that tenant's RLS scope.
 *  - PKCE (RFC 7636 S256) + random state/nonce.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { PlatformError } from '../common/errors.js';

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

export interface Envelope { v: 1; alg: 'A256GCM+A256GCMKW'; kid: string; wrappedDek: string; dekIv: string; dekTag: string; iv: string; tag: string; ct: string }

export interface Keyring { activeKid: string; keys: Map<string, Buffer> }

/** Deterministic development KEK; refused outside local/dev/test. */
const DEV_KEK = createHash('sha256').update('msn-aisdlc/dev-only-admin-kek/v1').digest();

/**
 * `MSN_ADMIN_KEK` = base64 32-byte key (active, id `MSN_ADMIN_KEK_ID`), `MSN_ADMIN_KEK_PREVIOUS` = `kid:base64,…`
 * (decrypt-only, for rotation). Without a KEK, local/dev/test use a fixed dev key; staging/prod refuse to start.
 */
export function loadKeyring(env: { MSN_ENV: string; MSN_ADMIN_KEK?: string | undefined; MSN_ADMIN_KEK_ID?: string | undefined; MSN_ADMIN_KEK_PREVIOUS?: string | undefined }): Keyring {
  const keys = new Map<string, Buffer>();
  let activeKid = env.MSN_ADMIN_KEK_ID ?? 'kek-1';
  if (env.MSN_ADMIN_KEK) {
    const k = Buffer.from(env.MSN_ADMIN_KEK, 'base64');
    if (k.length !== 32) throw new Error('MSN_ADMIN_KEK must be base64 of exactly 32 bytes');
    keys.set(activeKid, k);
  } else {
    if (!['local', 'dev', 'test'].includes(env.MSN_ENV)) throw new Error('MSN_ADMIN_KEK is required when MSN_ENV is staging/prod');
    activeKid = 'dev-kek';
    keys.set(activeKid, DEV_KEK);
  }
  for (const entry of (env.MSN_ADMIN_KEK_PREVIOUS ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = entry.indexOf(':');
    const k = Buffer.from(entry.slice(i + 1), 'base64');
    if (i <= 0 || k.length !== 32) throw new Error('MSN_ADMIN_KEK_PREVIOUS entries must be kid:base64(32 bytes)');
    keys.set(entry.slice(0, i), k);
  }
  return { activeKid, keys };
}

const aad = (tenantId: string, purpose: string) => Buffer.from(`msn-admin|${tenantId}|${purpose}`, 'utf8');

function gcmEncrypt(key: Buffer, plain: Buffer, ad: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(ad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { iv, ct, tag: c.getAuthTag() };
}
function gcmDecrypt(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, ad: Buffer) {
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(ad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

export function seal(ring: Keyring, tenantId: string, purpose: string, plaintext: string): Envelope {
  const kek = ring.keys.get(ring.activeKid)!;
  const dek = randomBytes(32);
  const ad = aad(tenantId, purpose);
  const wrapped = gcmEncrypt(kek, dek, ad);
  const body = gcmEncrypt(dek, Buffer.from(plaintext, 'utf8'), ad);
  dek.fill(0);
  return { v: 1, alg: 'A256GCM+A256GCMKW', kid: ring.activeKid, wrappedDek: b64u(wrapped.ct), dekIv: b64u(wrapped.iv), dekTag: b64u(wrapped.tag), iv: b64u(body.iv), tag: b64u(body.tag), ct: b64u(body.ct) };
}

export function open(ring: Keyring, tenantId: string, purpose: string, env: Envelope): string {
  const kek = ring.keys.get(env.kid);
  if (!kek) throw new PlatformError('INTERNAL', `no key-encryption key ${env.kid} configured`);
  const ad = aad(tenantId, purpose);
  try {
    const dek = gcmDecrypt(kek, unb64u(env.dekIv), unb64u(env.wrappedDek), unb64u(env.dekTag), ad);
    const out = gcmDecrypt(dek, unb64u(env.iv), unb64u(env.ct), unb64u(env.tag), ad).toString('utf8');
    dek.fill(0);
    return out;
  } catch {
    throw new PlatformError('INTERNAL', 'secret envelope failed authentication (wrong key, tenant or purpose)');
  }
}

// ------------------------------------------------------------------ opaque credentials
export type CredentialKind = 'msnses' | 'msnpat' | 'msninv' | 'msnrst';
export interface ParsedCredential { kind: CredentialKind; tenantId: string; id: string; secret: string }

export const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export const randomToken = (bytes = 32) => b64u(randomBytes(bytes));

export function mintCredential(kind: CredentialKind, tenantId: string, id: string): { token: string; hash: string } {
  const secret = randomToken(32);
  return { token: `${kind}.${b64u(Buffer.from(tenantId, 'utf8'))}.${id}.${secret}`, hash: sha256hex(secret) };
}

export function parseCredential(token: string): ParsedCredential | null {
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [kind, t, id, secret] = parts as [string, string, string, string];
  if (kind !== 'msnses' && kind !== 'msnpat' && kind !== 'msninv' && kind !== 'msnrst') return null;
  if (!/^[a-z]{2,5}_[0-9a-z]{26}$/.test(id) || !/^[A-Za-z0-9_-]{40,64}$/.test(secret)) return null;
  const tenantId = unb64u(t).toString('utf8');
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(tenantId)) return null;
  return { kind, tenantId, id, secret };
}

export function hashMatches(secret: string, storedHex: string): boolean {
  const a = Buffer.from(sha256hex(secret), 'hex');
  const b = Buffer.from(storedHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// ------------------------------------------------------------------ PKCE
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomToken(48); // 64 chars, within RFC 7636's 43..128
  return { verifier, challenge: b64u(createHash('sha256').update(verifier, 'ascii').digest()) };
}
