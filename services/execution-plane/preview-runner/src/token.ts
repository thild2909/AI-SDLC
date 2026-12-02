/**
 * Preview access tokens: `base64url(JSON {p: previewId, e: expiry epoch seconds}) + "." + base64url(HMAC-SHA256)`.
 * The platform signs one for a viewer who may see the change set; the proxy checks it, then keeps it in a host-only
 * cookie of that preview's subdomain. Same format in platform/src/reviews/preview.ts (keep both in sync).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signAccess(secret: string, previewId: string, expiresAtSec: number): string {
  const body = b64(JSON.stringify({ p: previewId, e: expiresAtSec }));
  return `${body}.${b64(createHmac('sha256', secret).update(body).digest())}`;
}

/** The preview id the token grants, or null (bad signature, expired, malformed). */
export function verifyAccess(secret: string, token: string, nowSec = Math.floor(Date.now() / 1000)): { previewId: string; expiresAt: number } | null {
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined || token.length > 2000) return null;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { p?: unknown; e?: unknown };
    if (typeof v.p !== 'string' || typeof v.e !== 'number' || v.e <= nowSec) return null;
    return { previewId: v.p, expiresAt: v.e };
  } catch { return null; }
}
