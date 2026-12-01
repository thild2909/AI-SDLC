/**
 * PostgreSQL access with RLS (CONVENTIONS rule 3): every tenant-scoped statement runs inside a transaction that sets
 * `app.tenant_id` and `SET LOCAL ROLE aeip_app`.
 */
import pg from 'pg';

export type Tx = Pick<pg.PoolClient, 'query'>;

export interface Db {
  withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export class PgDb implements Db {
  readonly pool: pg.Pool;
  constructor(urlOrPool: string | pg.Pool, opts: { max?: number } = {}) {
    this.pool = typeof urlOrPool === 'string' ? new pg.Pool({ connectionString: urlOrPool, max: opts.max ?? 10 }) : urlOrPool;
  }

  async withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!tenantId) throw new Error('tenant id required for tenant-scoped access');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await client.query('SET LOCAL ROLE aeip_app');
      const r = await fn(client);
      await client.query('COMMIT');
      return r;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<boolean> {
    try { await this.pool.query('SELECT 1'); return true; } catch { return false; }
  }

  async close(): Promise<void> { await this.pool.end(); }
}

export const isUniqueViolation = (e: unknown): boolean => (e as { code?: string } | null)?.code === '23505';
