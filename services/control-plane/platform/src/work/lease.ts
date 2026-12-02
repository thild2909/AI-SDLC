/**
 * Leases with fencing tokens — docs/03 §5.1 (H10/AX7): claim → lease + token (heartbeat 30s, TTL 90s).
 * Tokens come from a globally monotonic sequence, so a reclaimed lease always carries a larger token; stale tokens are rejected.
 */
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { Lease, WorkStore } from './types.js';

export const DEFAULT_LEASE_TTL_MS = 90_000;
export const DEFAULT_HEARTBEAT_MS = 30_000;
export interface LeaseGrant { lease: Lease; reclaimed: boolean; previous?: Lease; renewed: boolean }

const stale = (msg: string) => new PlatformError('STALE_FENCING_TOKEN', msg, 'STALE_FENCING_TOKEN');

export class LeaseManager {
  readonly ttlMs: number;
  constructor(private readonly store: WorkStore, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock, ttlMs = DEFAULT_LEASE_TTL_MS) {
    this.ttlMs = ttlMs;
  }
  private live(l: Lease, now: Date) { return new Date(l.expiresAt).getTime() > now.getTime(); }

  /** Live lease of another holder → BUSY; same holder → idempotent renew (no new token); none/expired → new, larger token. */
  claim(tenantId: string, taskId: string, holder: string, ttlMs = this.ttlMs, outer?: TxContext): Promise<LeaseGrant> {
    return this.store.runInTx(tenantId, async (ctx) => {
      if (!holder.trim()) throw new PlatformError('BAD_INPUT', 'lease holder required', 'INVALID_INPUT');
      const now = this.clock.now();
      const cur = await this.store.getLease(ctx, taskId);
      if (cur && this.live(cur, now)) {
        if (cur.holder === holder) {
          // renewal by the same holder: same token, extended expiry (the orchestrator re-claims every TTL/3)
          const renewed: Lease = { ...cur, heartbeatAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttlMs).toISOString() };
          if (!(await this.store.casLease(ctx, cur.fencingToken, renewed))) throw new PlatformError('BUSY', `lease of ${taskId} changed concurrently`, 'CONCURRENT_MODIFICATION');
          return { lease: renewed, reclaimed: false, renewed: true };
        }
        throw new PlatformError('BUSY', `task ${taskId} is leased by ${cur.holder} until ${cur.expiresAt}`, 'LEASE_HELD');
      }
      const token = await this.store.nextFencingToken(ctx);
      if (cur && token <= cur.fencingToken) throw new PlatformError('INTERNAL', `fencing sequence went backwards (${token} ≤ ${cur.fencingToken})`);
      const lease: Lease = { taskId, tenantId, holder, fencingToken: token, heartbeatAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttlMs).toISOString() };
      if (!(await this.store.casLease(ctx, cur ? cur.fencingToken : null, lease))) throw new PlatformError('BUSY', `lost lease race for task ${taskId}`, 'CONCURRENT_MODIFICATION');
      await this.events.emit({
        eventType: 'task.leased', tenantId, taskId, actor: `worker:${holder}`,
        payload: { holder, token, expiresAt: lease.expiresAt, reclaimedFrom: cur ? { holder: cur.holder, token: cur.fencingToken } : null },
        idempotencyKey: `task.leased:${taskId}:${token}`,
      }, ctx);
      return { lease, reclaimed: !!cur, ...(cur ? { previous: cur } : {}), renewed: false };
    }, outer);
  }

  /**
   * STALE_FENCING_TOKEN unless `token` is the current, live lease token. `allowExpired`: the current token of a lease
   * that has expired is still accepted — only for transitions that LEAVE execution (→ recovering / cancelled): the lease
   * owner reporting its own lease dead must not be refused because it is dead. A superseded token is always refused.
   */
  validateFencing(tenantId: string, taskId: string, token: number, outer?: TxContext, opts: { allowExpired?: boolean } = {}): Promise<Lease> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const cur = await this.store.getLease(ctx, taskId);
      if (!cur) throw stale(`task ${taskId} has no lease; token ${token} rejected`);
      if (cur.fencingToken !== token) throw stale(`stale fencing token ${token} for task ${taskId} (current ${cur.fencingToken})`);
      if (!opts.allowExpired && !this.live(cur, this.clock.now())) throw stale(`lease for task ${taskId} expired at ${cur.expiresAt}; token ${token} rejected`);
      return cur;
    }, outer);
  }

  heartbeat(tenantId: string, taskId: string, holder: string, token: number, outer?: TxContext): Promise<Lease> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const cur = await this.validateFencing(tenantId, taskId, token, ctx);
      if (cur.holder !== holder) throw stale(`holder ${holder} does not own the lease of ${taskId}`);
      const now = this.clock.now();
      const next: Lease = { ...cur, heartbeatAt: now.toISOString(), expiresAt: new Date(now.getTime() + this.ttlMs).toISOString() };
      if (!(await this.store.casLease(ctx, token, next))) throw stale(`lease of ${taskId} changed concurrently`);
      return next;
    }, outer);
  }

  expireDue(tenantId: string, outer?: TxContext): Promise<Lease[]> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const expired = await this.store.listExpiredLeases(ctx, this.clock.now().toISOString());
      for (const l of expired) {
        await this.events.emit({ eventType: 'task.lease_expired', tenantId, taskId: l.taskId, actor: 'system:lease-manager', payload: { holder: l.holder, token: l.fencingToken, expiredAt: l.expiresAt }, idempotencyKey: `task.lease_expired:${l.taskId}:${l.fencingToken}` }, ctx);
      }
      return expired;
    }, outer);
  }
}
