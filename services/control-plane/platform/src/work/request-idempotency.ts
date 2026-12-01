/**
 * Client idempotency keys for create APIs (work.request_idempotency, migration 0026). A retried create with the same
 * (tenant, operation, key) resolves to the resource the first request created instead of creating a duplicate.
 * The claim is taken BEFORE the resource is created, with the resource id pre-allocated, so concurrent retries race on
 * the primary key and all converge on the same resource id; a reused key with a different request is a CONFLICT.
 */
import type { Db } from '../db/db.js';

export interface IdempotencyClaim { resourceId: string; requestHash: string; createdBy: string; createdAt: string }
export type ClaimResult = { claimed: true } | { claimed: false; existing: IdempotencyClaim };

export interface RequestIdempotencyStore {
  /** Atomically claims the key for `resourceId`; when the key is already taken returns the existing claim. */
  claim(tenantId: string, operation: string, key: string, c: { resourceId: string; requestHash: string; createdBy: string }): Promise<ClaimResult>;
}

export class InMemoryRequestIdempotencyStore implements RequestIdempotencyStore {
  private readonly m = new Map<string, IdempotencyClaim>();
  async claim(tenantId: string, operation: string, key: string, c: { resourceId: string; requestHash: string; createdBy: string }): Promise<ClaimResult> {
    const k = JSON.stringify([tenantId, operation, key]);
    const cur = this.m.get(k);
    if (cur) return { claimed: false, existing: { ...cur } };
    this.m.set(k, { ...c, createdAt: new Date().toISOString() });
    return { claimed: true };
  }
}

export class PgRequestIdempotencyStore implements RequestIdempotencyStore {
  constructor(private readonly db: Db) {}
  claim(tenantId: string, operation: string, key: string, c: { resourceId: string; requestHash: string; createdBy: string }): Promise<ClaimResult> {
    return this.db.withTenant(tenantId, async (tx) => {
      const ins = await tx.query(
        `INSERT INTO work.request_idempotency (tenant_id, operation, idempotency_key, resource_id, request_hash, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id, operation, idempotency_key) DO NOTHING`,
        [tenantId, operation, key, c.resourceId, c.requestHash, c.createdBy]);
      if (ins.rowCount === 1) return { claimed: true } as const;
      const r = await tx.query<{ resource_id: string; request_hash: string; created_by: string; created_at: Date }>(
        'SELECT resource_id, request_hash, created_by, created_at FROM work.request_idempotency WHERE operation = $1 AND idempotency_key = $2', [operation, key]);
      const x = r.rows[0];
      if (!x) throw new Error(`idempotency key ${key} vanished during claim`);
      return { claimed: false, existing: { resourceId: x.resource_id, requestHash: x.request_hash, createdBy: x.created_by, createdAt: new Date(x.created_at).toISOString() } } as const;
    });
  }
}
