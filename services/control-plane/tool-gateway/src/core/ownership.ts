/**
 * Resource ownership ledger (Agent Reach AR7, tools.resource_ownership): every resource a tool creates (branch, PR,
 * preview env …) is recorded with its owner task and TTL. Only the owner may mutate/release it ("touch only what you
 * created"); expired resources are garbage-collected through per-kind reapers.
 */
import { ulid } from 'ulid';
import type { Db } from '../db/pg.js';
import { isUniqueViolation } from '../db/pg.js';
import { systemClock, type Clock } from './clock.js';
import { GatewayError } from './errors.js';
import type { ResourceKind } from './types.js';

export const RESOURCE_KINDS: readonly ResourceKind[] = ['branch', 'pr', 'preview_env', 'cloud_resource', 'sandbox', 'file'];

export interface OwnedResource {
  resourceId: string;
  tenantId: string;
  kind: ResourceKind;
  externalRef: string;
  ownerTaskId: string;
  createdByTool?: string;
  createdAt: string;
  ttlUntil?: string;
  releasedAt?: string;
  releasedBy?: string;
}

export interface OwnershipStore {
  insert(r: OwnedResource): Promise<void>;
  get(tenantId: string, resourceId: string): Promise<OwnedResource | undefined>;
  findActive(tenantId: string, kind: ResourceKind, externalRef: string): Promise<OwnedResource | undefined>;
  markReleased(tenantId: string, resourceId: string, at: string, by: string): Promise<boolean>;
  listActive(tenantId: string, ownerTaskId?: string): Promise<OwnedResource[]>;
  listExpired(tenantId: string, nowIso: string): Promise<OwnedResource[]>;
}

export class InMemoryOwnershipStore implements OwnershipStore {
  private rows = new Map<string, OwnedResource>();
  async insert(r: OwnedResource) {
    if (this.rows.has(r.resourceId)) throw new Error(`resource ${r.resourceId} exists`);
    if (await this.findActive(r.tenantId, r.kind, r.externalRef)) throw Object.assign(new Error(`active ownership exists for ${r.kind}:${r.externalRef}`), { code: '23505' });
    this.rows.set(r.resourceId, { ...r });
  }
  async get(tenantId: string, id: string) { const r = this.rows.get(id); return r && r.tenantId === tenantId ? { ...r } : undefined; }
  async findActive(tenantId: string, kind: ResourceKind, ref: string) {
    const r = [...this.rows.values()].find((x) => x.tenantId === tenantId && x.kind === kind && x.externalRef === ref && !x.releasedAt);
    return r ? { ...r } : undefined;
  }
  async markReleased(tenantId: string, id: string, at: string, by: string) {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== tenantId || r.releasedAt) return false;
    r.releasedAt = at; r.releasedBy = by;
    return true;
  }
  async listActive(tenantId: string, owner?: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && !r.releasedAt && (!owner || r.ownerTaskId === owner)).map((r) => ({ ...r }));
  }
  async listExpired(tenantId: string, nowIso: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && !r.releasedAt && r.ttlUntil !== undefined && r.ttlUntil <= nowIso).map((r) => ({ ...r }));
  }
}

interface Row { resource_id: string; tenant_id: string; kind: string; external_ref: string; owner_task_id: string; created_by_tool: string | null; created_at: Date | string; ttl_until: Date | string | null; released_at: Date | string | null; released_by: string | null }
const fromRow = (r: Row): OwnedResource => {
  const o: OwnedResource = {
    resourceId: r.resource_id, tenantId: r.tenant_id, kind: r.kind as ResourceKind, externalRef: r.external_ref, ownerTaskId: r.owner_task_id,
    createdAt: new Date(r.created_at).toISOString(),
  };
  if (r.created_by_tool) o.createdByTool = r.created_by_tool;
  if (r.ttl_until) o.ttlUntil = new Date(r.ttl_until).toISOString();
  if (r.released_at) o.releasedAt = new Date(r.released_at).toISOString();
  if (r.released_by) o.releasedBy = r.released_by;
  return o;
};

export class PgOwnershipStore implements OwnershipStore {
  constructor(private readonly db: Db) {}
  async insert(r: OwnedResource) {
    await this.db.withTenant(r.tenantId, (tx) => tx.query(
      `INSERT INTO tools.resource_ownership (resource_id, tenant_id, kind, external_ref, owner_task_id, created_by_tool, created_at, ttl_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [r.resourceId, r.tenantId, r.kind, r.externalRef, r.ownerTaskId, r.createdByTool ?? null, r.createdAt, r.ttlUntil ?? null],
    ));
  }
  async get(tenantId: string, id: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>('SELECT * FROM tools.resource_ownership WHERE resource_id = $1', [id]));
    return r.rows[0] ? fromRow(r.rows[0]) : undefined;
  }
  async findActive(tenantId: string, kind: ResourceKind, ref: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(
      'SELECT * FROM tools.resource_ownership WHERE kind = $1 AND external_ref = $2 AND released_at IS NULL', [kind, ref]));
    return r.rows[0] ? fromRow(r.rows[0]) : undefined;
  }
  async markReleased(tenantId: string, id: string, at: string, by: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query(
      'UPDATE tools.resource_ownership SET released_at = $2, released_by = $3 WHERE resource_id = $1 AND released_at IS NULL', [id, at, by]));
    return (r.rowCount ?? 0) > 0;
  }
  async listActive(tenantId: string, owner?: string) {
    const r = await this.db.withTenant(tenantId, (tx) => owner
      ? tx.query<Row>('SELECT * FROM tools.resource_ownership WHERE released_at IS NULL AND owner_task_id = $1 ORDER BY created_at, resource_id', [owner])
      : tx.query<Row>('SELECT * FROM tools.resource_ownership WHERE released_at IS NULL ORDER BY created_at, resource_id'));
    return r.rows.map(fromRow);
  }
  async listExpired(tenantId: string, nowIso: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(
      'SELECT * FROM tools.resource_ownership WHERE released_at IS NULL AND ttl_until IS NOT NULL AND ttl_until <= $1 ORDER BY ttl_until, resource_id', [nowIso]));
    return r.rows.map(fromRow);
  }
}

/** Deletes/closes the external resource during GC (e.g. delete a GitHub branch, close a PR). */
export type ResourceReaper = (r: OwnedResource) => Promise<void>;

export class OwnershipLedger {
  constructor(
    readonly store: OwnershipStore = new InMemoryOwnershipStore(),
    private readonly clock: Clock = systemClock,
    private readonly newId: () => string = () => `res_${ulid().toLowerCase()}`,
  ) {}

  async record(input: { tenantId: string; kind: ResourceKind; externalRef: string; ownerTaskId: string; createdByTool?: string; ttlMs?: number }): Promise<OwnedResource> {
    if (!RESOURCE_KINDS.includes(input.kind)) throw new GatewayError('BAD_INPUT', `unknown resource kind ${String(input.kind)}`);
    if (!input.ownerTaskId) throw new GatewayError('BAD_INPUT', 'owner task id required to record ownership');
    const existing = await this.store.findActive(input.tenantId, input.kind, input.externalRef);
    if (existing) {
      if (existing.ownerTaskId === input.ownerTaskId) return existing; // idempotent
      throw new GatewayError('PERMISSION_DENIED', `${input.kind} '${input.externalRef}' is already owned by task ${existing.ownerTaskId}`);
    }
    const now = this.clock.now();
    const r: OwnedResource = {
      resourceId: this.newId(), tenantId: input.tenantId, kind: input.kind, externalRef: input.externalRef, ownerTaskId: input.ownerTaskId,
      createdAt: now.toISOString(),
    };
    if (input.createdByTool) r.createdByTool = input.createdByTool;
    if (input.ttlMs !== undefined) r.ttlUntil = new Date(now.getTime() + input.ttlMs).toISOString();
    try {
      await this.store.insert(r);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const winner = await this.store.findActive(input.tenantId, input.kind, input.externalRef);
      if (winner?.ownerTaskId === input.ownerTaskId) return winner;
      throw new GatewayError('PERMISSION_DENIED', `${input.kind} '${input.externalRef}' is already owned by another task`);
    }
    return r;
  }

  /** Throws PERMISSION_DENIED unless `taskId` owns the active resource — guard before mutating/deleting it. */
  async assertOwned(tenantId: string, kind: ResourceKind, externalRef: string, taskId: string | undefined): Promise<OwnedResource> {
    if (!taskId) throw new GatewayError('PERMISSION_DENIED', `${kind} '${externalRef}': a task id is required to prove ownership`);
    const r = await this.store.findActive(tenantId, kind, externalRef);
    if (!r) throw new GatewayError('PERMISSION_DENIED', `${kind} '${externalRef}' was not created by a tool for this task (no ownership record); refusing to touch it`);
    if (r.ownerTaskId !== taskId) throw new GatewayError('PERMISSION_DENIED', `${kind} '${externalRef}' is owned by task ${r.ownerTaskId}`);
    return r;
  }

  /** Release by its owner, or by the system GC (`by: 'system:gc'`) once expired. */
  async release(tenantId: string, resourceId: string, by: string): Promise<OwnedResource> {
    const r = await this.store.get(tenantId, resourceId);
    if (!r) throw new GatewayError('NOT_FOUND', `resource ${resourceId} not found`);
    if (r.releasedAt) return r;
    const now = this.clock.now().toISOString();
    const isGc = by === 'system:gc';
    if (isGc ? !(r.ttlUntil && r.ttlUntil <= now) : by !== r.ownerTaskId) {
      throw new GatewayError('PERMISSION_DENIED', isGc ? `resource ${resourceId} has not expired` : `only owner task ${r.ownerTaskId} may release ${resourceId}`);
    }
    await this.store.markReleased(tenantId, resourceId, now, by);
    return { ...r, releasedAt: now, releasedBy: by };
  }

  /** Active resources whose TTL has passed — candidates for garbage collection. */
  async gcCandidates(tenantId: string): Promise<OwnedResource[]> {
    return this.store.listExpired(tenantId, this.clock.now().toISOString());
  }

  /**
   * GC: reap each expired resource with its kind's reaper, then release it. A reaper failure leaves the record active
   * (retried next run) — we never forget a resource we could not clean up.
   */
  async gc(tenantId: string, reapers: Partial<Record<ResourceKind, ResourceReaper>>): Promise<{ released: string[]; failed: { resourceId: string; error: string }[] }> {
    const released: string[] = [];
    const failed: { resourceId: string; error: string }[] = [];
    for (const r of await this.gcCandidates(tenantId)) {
      try {
        const reap = reapers[r.kind];
        if (reap) await reap(r);
        await this.release(tenantId, r.resourceId, 'system:gc');
        released.push(r.resourceId);
      } catch (e) {
        failed.push({ resourceId: r.resourceId, error: (e as Error).message });
      }
    }
    return { released, failed };
  }

  listActive(tenantId: string, ownerTaskId?: string) { return this.store.listActive(tenantId, ownerTaskId); }
}
