// DRAFT (PAY-377 webhooks spike) — started during a hack day, never reviewed, not exported from index.ts yet.
// Header format agreed with the SDK team: "Payments-Signature: t=<unix seconds>,v1=<hex hmac-sha256(secret, t + '.' + body)>"
import { createHmac } from 'node:crypto';

export function signWebhookPayload(secret: string, timestampSec: number, body: string): string {
  const mac = createHmac('sha256', secret).update(`${timestampSec}.${body}`).digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

export function verifyWebhookSignature(header: string, body: string, secret: string): boolean {
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=')));
  const expected = createHmac('sha256', secret).update(`${parts.t}.${body}`).digest('hex');
  return parts.v1 === expected;
}

export function generateWebhookSecret(): string {
  let s = 'whsec_';
  for (let i = 0; i < 64; i++) s += Math.floor(Math.random() * 16).toString(16);
  return s;
}
