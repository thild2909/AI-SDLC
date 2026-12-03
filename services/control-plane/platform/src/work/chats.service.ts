/**
 * Workspace conversations stored on the server (core.chat_threads, migration 0065). The console keeps a local cache
 * (localStorage) and syncs it here, so a conversation follows its owner to every browser and stays in its project.
 *  - Private: every query is scoped to the caller's principal; nobody else (admins included) reads them here.
 *  - Last write wins on `updatedAt` (the console's clock for that conversation): an older copy never overwrites a newer one.
 *  - A conversation in a project that no longer exists (or is being deleted) is not stored: `dropped` tells the console
 *    to forget its copy too, so a deleted project leaves no conversations behind. The project purge removes stored
 *    ones through the foreign key (ON DELETE CASCADE).
 */
import type { Db } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { iso } from '../common/util.js';

export const CHAT_MAX_BYTES = 3_000_000;
export interface ChatSummary { id: string; title: string; projectId: string | null; createdAt: number; updatedAt: number }
export interface ChatPut { id: string; title: string; projectId: string | null; createdAt: number; updatedAt: number; data: unknown }
type Row = Record<string, unknown>;

const ms = (v: unknown) => new Date(iso(v)).getTime();
const summary = (r: Row): ChatSummary => ({ id: String(r.thread_id), title: String(r.title), projectId: r.project_id ? String(r.project_id) : null, createdAt: ms(r.created_at), updatedAt: ms(r.updated_at) });

export class ChatThreadService {
  constructor(private readonly db: Db) {}

  list(tenantId: string, ownerId: string, limit: number): Promise<ChatSummary[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      'SELECT thread_id, title, project_id, created_at, updated_at FROM core.chat_threads WHERE owner_id = $1 ORDER BY updated_at DESC, thread_id LIMIT $2',
      [ownerId, limit])).rows.map(summary));
  }

  get(tenantId: string, ownerId: string, ids: string[]): Promise<{ id: string; updatedAt: number; data: unknown }[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      'SELECT thread_id, updated_at, data FROM core.chat_threads WHERE owner_id = $1 AND thread_id = ANY($2::text[])', [ownerId, ids])).rows
      .map((r) => ({ id: String(r.thread_id), updatedAt: ms(r.updated_at), data: r.data })));
  }

  /** Store (or update) one conversation. `stored: false` = a newer copy is already there (last write wins). */
  async put(tenantId: string, ownerId: string, c: ChatPut): Promise<{ stored: boolean; dropped: boolean }> {
    const json = JSON.stringify(c.data ?? null);
    const size = Buffer.byteLength(json, 'utf8');
    if (size > CHAT_MAX_BYTES) throw new PlatformError('BAD_INPUT', `conversation ${c.id} is too large to store (${size} bytes, limit ${CHAT_MAX_BYTES})`);
    return this.db.withTenant(tenantId, async (tx) => {
      if (c.projectId) {
        const p = (await tx.query<Row>('SELECT status FROM core.projects WHERE project_id = $1', [c.projectId])).rows[0];
        if (!p || p.status === 'deleting') {
          await tx.query('DELETE FROM core.chat_threads WHERE owner_id = $1 AND thread_id = $2', [ownerId, c.id]);
          return { stored: false, dropped: true };
        }
      }
      await tx.query('INSERT INTO core.tenants (tenant_id, name) VALUES ($1, $1) ON CONFLICT (tenant_id) DO NOTHING', [tenantId]);
      const r = await tx.query(
        `INSERT INTO core.chat_threads (tenant_id, owner_id, thread_id, project_id, title, data, size_bytes, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,to_timestamp($8 / 1000.0),to_timestamp($9 / 1000.0))
         ON CONFLICT (tenant_id, owner_id, thread_id) DO UPDATE SET project_id = EXCLUDED.project_id, title = EXCLUDED.title, data = EXCLUDED.data,
           size_bytes = EXCLUDED.size_bytes, updated_at = EXCLUDED.updated_at
         WHERE core.chat_threads.updated_at <= EXCLUDED.updated_at`,
        [tenantId, ownerId, c.id, c.projectId, c.title.slice(0, 300), json, size, c.createdAt, c.updatedAt]);
      return { stored: (r.rowCount ?? 0) > 0, dropped: false };
    });
  }

  remove(tenantId: string, ownerId: string, id: string): Promise<{ removed: boolean }> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query('DELETE FROM core.chat_threads WHERE owner_id = $1 AND thread_id = $2', [ownerId, id]);
      return { removed: (r.rowCount ?? 0) > 0 };
    });
  }
}
