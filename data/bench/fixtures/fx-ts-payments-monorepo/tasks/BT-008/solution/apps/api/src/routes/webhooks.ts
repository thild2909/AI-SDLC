import { randomBytes } from 'node:crypto';
import { validateWebhookEndpointInput, type WebhookEndpoint } from '../../../../packages/contracts/src/index.ts';
import { seal } from '../../../../packages/crypto/src/index.ts';
import { json, problem, type Route } from '../http.ts';
import type { Ctx } from '../ctx.ts';
import { isPublicDestination } from '../net.ts';

interface Row { id: string; merchant_id: string; url: string; events: string; secret_ref: string; created_at: string }

/** Public view: never includes the secret or its envelope. */
const view = (r: Row) => ({ id: r.id, url: r.url, events: JSON.parse(r.events) as string[], created_at: r.created_at });

const find = (ctx: Ctx, merchantId: string, id: string) =>
  ctx.db.prepare('SELECT * FROM webhook_endpoints WHERE id = ? AND merchant_id = ? AND deleted_at IS NULL').get(id, merchantId) as Row | undefined;

/** 32 random bytes from the CSPRNG, hex encoded. Returned to the merchant exactly once. */
export const generateWebhookSecret = () => `whsec_${randomBytes(32).toString('hex')}`;

export const webhookRoutes: Route[] = [
  {
    method: 'POST',
    pattern: /^\/v1\/webhook-endpoints$/,
    async handler({ ctx, req, merchantId }) {
      const input = validateWebhookEndpointInput(req.body);
      if (!input.ok) return problem(422, 'VALIDATION_FAILED', 'invalid webhook endpoint', input.issues);
      const url = new URL(input.value.url);
      if (!(await isPublicDestination(url.hostname, ctx.resolveHost)))
        return problem(422, 'DESTINATION_NOT_ALLOWED', 'webhook URL must resolve to a public address');
      const secret = generateWebhookSecret();
      const row: Row = {
        id: ctx.id('we'), merchant_id: merchantId, url: url.toString(), events: JSON.stringify([...new Set(input.value.events)]),
        secret_ref: seal(secret, ctx.secretsKey), created_at: new Date(ctx.now()).toISOString(),
      };
      ctx.db
        .prepare('INSERT INTO webhook_endpoints (id, merchant_id, url, events, secret_ref, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(row.id, row.merchant_id, row.url, row.events, row.secret_ref, row.created_at);
      return json(201, { ...view(row), secret });
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/webhook-endpoints$/,
    handler({ ctx, merchantId }) {
      const rows = ctx.db.prepare('SELECT * FROM webhook_endpoints WHERE merchant_id = ? AND deleted_at IS NULL ORDER BY created_at, id').all(merchantId) as unknown as Row[];
      return json(200, { items: rows.map(view) });
    },
  },
  {
    method: 'GET',
    pattern: /^\/v1\/webhook-endpoints\/(?<id>[\w-]+)$/,
    handler({ ctx, merchantId, params }) {
      const r = find(ctx, merchantId, params.id);
      return r ? json(200, view(r)) : problem(404, 'WEBHOOK_ENDPOINT_NOT_FOUND', 'webhook endpoint not found');
    },
  },
  {
    method: 'PATCH',
    pattern: /^\/v1\/webhook-endpoints\/(?<id>[\w-]+)$/,
    handler({ ctx, req, merchantId, params }) {
      const r = find(ctx, merchantId, params.id);
      if (!r) return problem(404, 'WEBHOOK_ENDPOINT_NOT_FOUND', 'webhook endpoint not found');
      const input = validateWebhookEndpointInput({ url: r.url, ...(req.body as object), });
      if (!input.ok) return problem(422, 'VALIDATION_FAILED', 'invalid webhook endpoint', input.issues);
      if (input.value.url !== r.url) return problem(422, 'VALIDATION_FAILED', 'url cannot be changed; create a new endpoint');
      ctx.db.prepare('UPDATE webhook_endpoints SET events = ? WHERE id = ?').run(JSON.stringify([...new Set(input.value.events)]), r.id);
      return json(200, view(find(ctx, merchantId, r.id)!));
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/v1\/webhook-endpoints\/(?<id>[\w-]+)$/,
    handler({ ctx, merchantId, params }) {
      const r = find(ctx, merchantId, params.id);
      if (!r) return problem(404, 'WEBHOOK_ENDPOINT_NOT_FOUND', 'webhook endpoint not found');
      ctx.db.prepare('UPDATE webhook_endpoints SET deleted_at = ? WHERE id = ?').run(new Date(ctx.now()).toISOString(), r.id);
      return json(204, null);
    },
  },
];

export type { WebhookEndpoint };
