// Webhook contracts shared by apps/api, apps/worker and the merchants' SDK.
// Header: "Payments-Signature: t=<unix seconds>,v1=<hex hmac-sha256(secret, t + '.' + body)>"
// The HMAC key is the endpoint secret exactly as returned once by POST /v1/webhook-endpoints.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { array, check, object, oneOf, string, type Result, type Validator } from './validate.ts';

export const SIGNATURE_HEADER = 'Payments-Signature';
export const WEBHOOK_EVENT_TYPES = ['charge.created', 'charge.captured', 'charge.refunded'] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

/** Stored representation (secret_ref = packages/crypto envelope of the secret; never serialised to clients). */
export interface WebhookEndpoint {
  id: string;
  merchant_id: string;
  url: string;
  events: WebhookEventType[];
  secret_ref: string;
  created_at: string;
}

export interface WebhookEndpointInput {
  url: string;
  events: WebhookEventType[];
}

const httpsUrl = (): Validator<string> => (v, p = '$') => {
  if (typeof v !== 'string') return [{ path: p, message: 'expected string' }];
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return [{ path: p, message: 'expected absolute URL' }];
  }
  if (u.protocol !== 'https:') return [{ path: p, message: 'only https URLs are allowed' }];
  if (u.username || u.password) return [{ path: p, message: 'credentials in URL are not allowed' }];
  return [];
};

export const webhookEndpointInputSchema = object<WebhookEndpointInput>({
  url: httpsUrl(),
  events: array(oneOf(WEBHOOK_EVENT_TYPES), { min: 1 }),
});

export function validateWebhookEndpointInput(value: unknown): Result<WebhookEndpointInput> {
  return check(webhookEndpointInputSchema, value);
}

export const webhookEndpointSchema = object<WebhookEndpoint>({
  id: string({ min: 1 }),
  merchant_id: string({ min: 1 }),
  url: httpsUrl(),
  events: array(oneOf(WEBHOOK_EVENT_TYPES), { min: 1 }),
  secret_ref: string({ min: 1 }),
  created_at: string({ min: 1 }),
});

const hmacHex = (secret: string, timestampSec: number, body: string) =>
  createHmac('sha256', secret).update(`${timestampSec}.${body}`).digest('hex');

export function signWebhookPayload(secret: string, timestampSec: number, body: string): string {
  return `t=${timestampSec},v1=${hmacHex(secret, timestampSec, body)}`;
}

/** Constant-time verification of a Payments-Signature header value. */
export function verifyWebhookSignature(
  header: string,
  body: string,
  secret: string,
  toleranceSec = 300,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (typeof header !== 'string' || typeof body !== 'string' || typeof secret !== 'string') return false;
  let t: number | undefined;
  const provided: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    if (k === 't' && /^\d+$/.test(val)) t = Number(val);
    else if (k === 'v1' && /^[0-9a-f]{64}$/.test(val)) provided.push(val);
  }
  if (t === undefined || provided.length === 0) return false;
  if (Math.abs(nowSec - t) > toleranceSec) return false;
  const want = Buffer.from(hmacHex(secret, t, body), 'hex');
  let ok = false;
  for (const p of provided) ok = timingSafeEqual(Buffer.from(p, 'hex'), want) || ok;
  return ok;
}
