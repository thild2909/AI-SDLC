// Envelope helper for secrets at rest: AES-256-GCM, output "env1.<base64url(iv | tag | ciphertext)>".
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const PREFIX = 'env1.';

function assertKey(key: Uint8Array): void {
  if (key.length !== 32) throw new RangeError('envelope key must be 32 bytes');
}

export function seal(plaintext: string, key: Uint8Array): string {
  assertKey(key);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url');
}

export function open(sealed: string, key: Uint8Array): string {
  assertKey(key);
  if (!isSealed(sealed)) throw new Error('not an env1 envelope');
  const raw = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PREFIX);
}
