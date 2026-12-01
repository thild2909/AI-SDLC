/**
 * PostgreSQL access. Every tenant-scoped access goes through `withTenant`, which opens a transaction,
 * sets `app.tenant_id` (read by RLS policies via aeip_tenant()) and `SET LOCAL ROLE <app role>` so the
 * NOBYPASSRLS application role is in force even though the pool connects as the owner.
 */
import pg from 'pg';

export interface SqlResult<T> { rows: T[]; rowCount: number | null }
export interface SqlExecutor { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlResult<T>> }

const TENANT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

// jsonb/timestamptz parsers: keep timestamptz as Date (default) and bigint as string → callers convert.
export class Db {
  readonly pool: pg.Pool;
  constructor(url: string, private readonly appRole = 'aeip_app', max = 10) {
    if (!/^[a-z_][a-z0-9_]*$/.test(appRole)) throw new Error(`invalid app role ${appRole}`);
    this.pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
    this.pool.on('error', () => undefined); // idle client errors are surfaced on next use
  }

  /** Tenant-scoped transaction under RLS. */
  async withTenant<T>(tenantId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    if (!TENANT_RE.test(tenantId)) throw Object.assign(new Error(`invalid tenant id '${tenantId}'`), { code: 'BAD_INPUT' });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      await client.query(`SET LOCAL ROLE ${this.appRole}`);
      const out = await fn(client as unknown as SqlExecutor);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /**
   * System transaction WITHOUT tenant scope (owner role, RLS not applied). Only for platform-internal
   * cross-tenant jobs: outbox relay and SLA sweeps enumerating tenants. Never reachable from request paths.
   */
  async system<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client as unknown as SqlExecutor);
      await client.query('COMMIT');
      return out;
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
