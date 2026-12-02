import { createHash } from 'node:crypto';
import type { Ctx } from '../../context.ts';
import { error, json, type Response } from '../../http.ts';

export const TTL_MS = 24 * 3600_000;
const KEY_RE = /^[\x20-\x7e]{1,255}$/;

export const isValidKey = (key: string): boolean => KEY_RE.test(key);

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  }
  return v;
}

export const requestHash = (method: string, path: string, body: unknown): string =>
  createHash('sha256').update(JSON.stringify([method, path, canonical(body ?? null)])).digest('hex');

interface KeyRow {
  request_hash: string;
  state: 'in_progress' | 'completed';
  response_status: number | null;
  response_body: string | null;
  expires_at: string;
}

export type Claim = { kind: 'claimed' } | { kind: 'respond'; response: Response };

/**
 * Atomically claims (tenant, key). The INSERT is the lock: sqlite serialises it, so of N concurrent duplicates
 * exactly one claims the key; the others see the in-progress / completed row.
 */
export function claim(ctx: Ctx, tenant: string, key: string, hash: string): Claim {
  const now = ctx.now();
  ctx.sql.prepare('DELETE FROM idempotency_keys WHERE tenant_id = ? AND key = ? AND expires_at <= ?')
    .run(tenant, key, now.toISOString());
  const ins = ctx.sql.prepare(`INSERT INTO idempotency_keys (tenant_id, key, request_hash, state, created_at, expires_at)
    VALUES (?, ?, ?, 'in_progress', ?, ?) ON CONFLICT (tenant_id, key) DO NOTHING`)
    .run(tenant, key, hash, now.toISOString(), new Date(now.getTime() + TTL_MS).toISOString());
  if (Number(ins.changes) === 1) return { kind: 'claimed' };
  const row = ctx.sql.prepare(`SELECT request_hash, state, response_status, response_body, expires_at
    FROM idempotency_keys WHERE tenant_id = ? AND key = ?`).get(tenant, key) as KeyRow | undefined;
  if (!row) return claim(ctx, tenant, key, hash);
  if (row.request_hash !== hash) return { kind: 'respond', response: error(422, 'IDEMPOTENCY_KEY_REUSED') };
  if (row.state === 'in_progress') return { kind: 'respond', response: error(409, 'IDEMPOTENCY_IN_PROGRESS') };
  return { kind: 'respond',
    response: json(row.response_status ?? 200, JSON.parse(row.response_body ?? 'null'), { 'idempotent-replayed': 'true' }) };
}

export function complete(ctx: Ctx, tenant: string, key: string, res: Response): void {
  ctx.sql.prepare(`UPDATE idempotency_keys SET state = 'completed', response_status = ?, response_body = ?
    WHERE tenant_id = ? AND key = ?`).run(res.status, JSON.stringify(res.body), tenant, key);
}

/** Releases the key after a failure so the client can retry. */
export function release(ctx: Ctx, tenant: string, key: string): void {
  ctx.sql.prepare("DELETE FROM idempotency_keys WHERE tenant_id = ? AND key = ? AND state = 'in_progress'").run(tenant, key);
}

/** Runs `fn` at most once per (tenant, Idempotency-Key, request) within the TTL. */
export async function withIdempotency(ctx: Ctx, tenant: string, key: string | undefined, hash: string,
  fn: () => Promise<Response>): Promise<Response> {
  if (key === undefined) return fn();
  if (!isValidKey(key)) return error(400, 'INVALID_IDEMPOTENCY_KEY');
  const c = claim(ctx, tenant, key, hash);
  if (c.kind === 'respond') return c.response;
  let res: Response;
  try {
    res = await fn();
  } catch (e) {
    release(ctx, tenant, key);
    throw e;
  }
  if (res.status >= 500) release(ctx, tenant, key);
  else complete(ctx, tenant, key, res);
  return res;
}
