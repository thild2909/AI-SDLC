/**
 * Persistence for requirement dependencies and attachments (migration 0037). The Pg store runs inside the
 * transaction of PgWorkStore.runInTx (same Db, RLS by tenant); the in-memory store backs unit tests.
 */
import type { SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { iso, optStr } from '../common/util.js';

export interface DepEdge { workItemId: string; dependsOn: string }

export interface AttachmentRecord {
  attachmentId: string; tenantId: string; workItemId: string; filename: string; contentType: string; sourceKind: string;
  sizeBytes: number; sha256: string; blobKey: string; textExtracted: boolean; textSource?: 'platform' | 'client';
  extractedText?: string; extractedChars: number; extractionNote?: string; uploadedBy: string; createdAt: string;
}

export interface BacklogStore {
  /** Edges whose `workItemId` (from) or `dependsOn` (to) is in the given ids. */
  listDeps(ctx: TxContext, q: { from?: string[]; to?: string[] }): Promise<DepEdge[]>;
  replaceDeps(ctx: TxContext, workItemId: string, dependsOn: string[], by: string, at: string): Promise<void>;
  insertAttachment(ctx: TxContext, a: AttachmentRecord): Promise<void>;
  /** Attachments of a work item, oldest first; `withText` loads the extracted text. */
  listAttachments(ctx: TxContext, workItemId: string, withText?: boolean): Promise<AttachmentRecord[]>;
  getAttachment(ctx: TxContext, attachmentId: string): Promise<AttachmentRecord | null>;
  deleteAttachment(ctx: TxContext, attachmentId: string): Promise<boolean>;
}

type Row = Record<string, unknown>;
function x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgBacklogStore requires a transaction context (use runInTx)'); return ctx.tx; }

const toAttachment = (r: Row): AttachmentRecord => {
  const a: AttachmentRecord = {
    attachmentId: String(r.attachment_id), tenantId: String(r.tenant_id), workItemId: String(r.work_item_id), filename: String(r.filename), contentType: String(r.content_type),
    sourceKind: String(r.source_kind), sizeBytes: Number(r.size_bytes), sha256: String(r.sha256), blobKey: String(r.blob_key), textExtracted: r.text_extracted === true,
    extractedChars: Number(r.extracted_chars ?? 0), uploadedBy: String(r.uploaded_by), createdAt: iso(r.created_at),
  };
  const ts = optStr(r.text_source); if (ts) a.textSource = ts as 'platform' | 'client';
  const t = optStr(r.extracted_text); if (t !== undefined) a.extractedText = t;
  const n = optStr(r.extraction_note); if (n) a.extractionNote = n;
  return a;
};
const META_COLS = 'attachment_id, tenant_id, work_item_id, filename, content_type, source_kind, size_bytes, sha256, blob_key, text_extracted, text_source, extracted_chars, extraction_note, uploaded_by, created_at';

export class PgBacklogStore implements BacklogStore {
  async listDeps(ctx: TxContext, q: { from?: string[]; to?: string[] }) {
    const r = await x(ctx).query<{ work_item_id: string; depends_on: string }>(
      `SELECT work_item_id, depends_on FROM work.work_item_deps WHERE ($1::text[] IS NOT NULL AND work_item_id = ANY($1::text[])) OR ($2::text[] IS NOT NULL AND depends_on = ANY($2::text[])) ORDER BY work_item_id, depends_on`,
      [q.from ?? null, q.to ?? null]);
    return r.rows.map((y) => ({ workItemId: y.work_item_id, dependsOn: y.depends_on }));
  }
  async replaceDeps(ctx: TxContext, workItemId: string, dependsOn: string[], by: string, at: string) {
    const t = x(ctx);
    await t.query('DELETE FROM work.work_item_deps WHERE work_item_id = $1', [workItemId]);
    for (const d of dependsOn) await t.query('INSERT INTO work.work_item_deps (work_item_id, depends_on, tenant_id, created_by, created_at) VALUES ($1,$2,$3,$4,$5)', [workItemId, d, ctx.tenantId, by, at]);
  }
  async insertAttachment(ctx: TxContext, a: AttachmentRecord) {
    await x(ctx).query(`INSERT INTO work.work_item_attachments (attachment_id, tenant_id, work_item_id, filename, content_type, source_kind, size_bytes, sha256, blob_key, text_extracted, text_source, extracted_text, extracted_chars, extraction_note, uploaded_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [a.attachmentId, a.tenantId, a.workItemId, a.filename, a.contentType, a.sourceKind, a.sizeBytes, a.sha256, a.blobKey, a.textExtracted, a.textSource ?? null, a.extractedText ?? null, a.extractedChars, a.extractionNote ?? null, a.uploadedBy, a.createdAt]);
  }
  async listAttachments(ctx: TxContext, workItemId: string, withText = false) {
    const r = await x(ctx).query<Row>(`SELECT ${META_COLS}${withText ? ', extracted_text' : ''} FROM work.work_item_attachments WHERE work_item_id = $1 ORDER BY created_at, attachment_id`, [workItemId]);
    return r.rows.map(toAttachment);
  }
  async getAttachment(ctx: TxContext, id: string) {
    const r = await x(ctx).query<Row>('SELECT * FROM work.work_item_attachments WHERE attachment_id = $1', [id]);
    return r.rows[0] ? toAttachment(r.rows[0]) : null;
  }
  async deleteAttachment(ctx: TxContext, id: string) { return (await x(ctx).query('DELETE FROM work.work_item_attachments WHERE attachment_id = $1', [id])).rowCount === 1; }
}

/** In-memory BacklogStore for unit tests (per tenant; no rollback). */
export class InMemoryBacklogStore implements BacklogStore {
  private readonly deps = new Map<string, DepEdge[]>();
  private readonly atts = new Map<string, AttachmentRecord[]>();
  private d<T>(m: Map<string, T[]>, t: string): T[] { let v = m.get(t); if (!v) { v = []; m.set(t, v); } return v; }
  async listDeps(ctx: TxContext, q: { from?: string[]; to?: string[] }) {
    return this.d(this.deps, ctx.tenantId).filter((e) => (q.from?.includes(e.workItemId) ?? false) || (q.to?.includes(e.dependsOn) ?? false)).map((e) => ({ ...e }))
      .sort((a, b) => a.workItemId.localeCompare(b.workItemId) || a.dependsOn.localeCompare(b.dependsOn));
  }
  async replaceDeps(ctx: TxContext, workItemId: string, dependsOn: string[]) {
    const all = this.d(this.deps, ctx.tenantId);
    const keep = all.filter((e) => e.workItemId !== workItemId);
    all.length = 0; all.push(...keep, ...dependsOn.map((d) => ({ workItemId, dependsOn: d })));
  }
  async insertAttachment(ctx: TxContext, a: AttachmentRecord) { this.d(this.atts, ctx.tenantId).push(structuredClone(a)); }
  async listAttachments(ctx: TxContext, workItemId: string, withText = false) {
    return this.d(this.atts, ctx.tenantId).filter((a) => a.workItemId === workItemId).map((a) => {
      const c = structuredClone(a);
      if (!withText) delete c.extractedText;
      return c;
    });
  }
  async getAttachment(ctx: TxContext, id: string) { const a = this.d(this.atts, ctx.tenantId).find((y) => y.attachmentId === id); return a ? structuredClone(a) : null; }
  async deleteAttachment(ctx: TxContext, id: string) {
    const all = this.d(this.atts, ctx.tenantId); const i = all.findIndex((y) => y.attachmentId === id);
    if (i < 0) return false; all.splice(i, 1); return true;
  }
}
