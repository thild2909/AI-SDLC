/**
 * PostgreSQL side of the Knowledge Infrastructure (0050): knowledge.items / item_versions (immutable) / relations /
 * role_domain_access / sources and the knowledge.catalog view. Every access runs in a tenant transaction under RLS
 * (`Db.withTenant`: app.tenant_id + SET LOCAL ROLE aeip_app). An in-memory twin backs the unit tests.
 */
import { ulid } from 'ulid';
import { PlatformError } from '../common/errors.js';
import { iso, json, optIso, optStr } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import {
  DOMAINS, type AccessRow, type CatalogEntry, type CatalogFilter, type DomainView, type ItemStatus, type ItemType, type ItemView, type Kb, type ListItemsFilter,
  type ListSourcesFilter, type Relation, type RelationView, type SdlcDomain, type SourceStatus, type SourceView, type Traverse, type TraverseRow, type VersionView,
} from './model.js';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
export const newItemId = () => `ki_${ulid().toLowerCase()}`;
export const newSourceId = () => `ks_${ulid().toLowerCase()}`;

// ------------------------------------------------------------------ write shapes
export interface NewItem {
  itemId?: string; kb: Kb; projectId: string | null; sdlcDomain: SdlcDomain; itemType: ItemType; itemKey: string; title: string; status: 'draft' | 'proposed';
  classification: string; tags: string[]; accessRoles: string[]; sourceRef: string | null; createdBy: string;
}
export interface NewVersion { content: Record<string, unknown>; body: string; contentHash: string; changeNote: string; sourceEvent: string | null; createdBy: string; blobSha256?: string | null; contentType?: string | null }
export interface StatusPatch { status: ItemStatus; approvedVersion?: number | null; approvedBy?: string | null; approvedAt?: string | null }
export interface NewRelation { fromRef: string; toRef: string; relation: Relation; createdBy: string }

/** One item the stage-gate projector upserts: found by (projectId, itemType, itemKey), created when absent. */
export interface ProjectedItem {
  kb: Kb; projectId: string; sdlcDomain: SdlcDomain; itemType: ItemType; itemKey: string; title: string; sourceRef: string;
  /** Status of a CREATED item / of the item after a new version (draft items the human completes stay draft). */
  status: 'draft' | 'proposed';
  /** Create the item only when it does not exist yet; never add a version to an existing one (drafts for a human). */
  onlyIfAbsent?: boolean;
  version: { content: Record<string, unknown>; body: string; contentHash: string; changeNote: string };
}
/** Relations may reference the projected items as `@<index>` (resolved to `ki:<itemId>` in the same transaction). */
export interface ProjectionWrite { sourceEvent: string; createdBy: string; items: ProjectedItem[]; relations: Array<{ fromRef: string; toRef: string; relation: Relation }> }
export type ItemOutcome = 'created' | 'versioned' | 'unchanged' | 'duplicate_event' | 'retired' | 'exists';
export interface ProjectionResult { items: Array<{ itemKey: string; itemType: ItemType; itemId: string | null; outcome: ItemOutcome; version: number | null }>; relations: number }

export interface SourceInsert {
  sourceId: string; projectId: string | null; kb: Kb; sdlcDomain: SdlcDomain; itemId: string | null; kind: 'document'; title: string; blobSha256: string;
  contentType: string; bytes: number; contentHash: string; accessRoles: string[]; createdBy: string;
}
export interface SourcePatch { status: SourceStatus; extractor?: string | null; chunkCount?: number; error?: string | null; indexed?: boolean }

export interface KnowledgeStore {
  domains(tenantId: string): Promise<DomainView[]>;
  catalog(tenantId: string, f: CatalogFilter): Promise<{ entries: CatalogEntry[]; counts: Array<{ kb: Kb; sdlcDomain: SdlcDomain | null; count: number }> }>;
  listItems(tenantId: string, f: ListItemsFilter): Promise<ItemView[]>;
  getItem(tenantId: string, itemId: string): Promise<ItemView | null>;
  versions(tenantId: string, itemId: string): Promise<VersionView[]>;
  createItem(tenantId: string, item: NewItem, v: NewVersion): Promise<ItemView>;
  addVersion(tenantId: string, itemId: string, v: NewVersion, opts: { expectedVersion?: number | undefined; title?: string | undefined; status: 'draft' | 'proposed' }): Promise<{ item: ItemView; version: VersionView }>;
  /** `patch` runs on the locked current row (it may throw to refuse the transition). */
  setStatus(tenantId: string, itemId: string, patch: (item: ItemView) => StatusPatch): Promise<ItemView>;
  applyProjection(tenantId: string, w: ProjectionWrite): Promise<ProjectionResult>;
  listRelations(tenantId: string, q: { ref: string; direction: 'out' | 'in' | 'both'; relation?: Relation | undefined; limit: number }): Promise<RelationView[]>;
  addRelations(tenantId: string, rels: NewRelation[]): Promise<number>;
  traverse(tenantId: string, q: Traverse): Promise<TraverseRow[]>;
  access(tenantId: string, role?: string): Promise<AccessRow[]>;
  setAccess(tenantId: string, role: string, entries: Array<{ domainId: SdlcDomain; access: 'read' | 'write' }>, by: string): Promise<AccessRow[]>;
  listSources(tenantId: string, f: ListSourcesFilter): Promise<SourceView[]>;
  getSource(tenantId: string, sourceId: string): Promise<SourceView | null>;
  createSource(tenantId: string, src: SourceInsert): Promise<SourceView>;
  updateSource(tenantId: string, sourceId: string, p: SourcePatch): Promise<SourceView | null>;
  deleteSource(tenantId: string, sourceId: string): Promise<void>;
}

// ------------------------------------------------------------------ row mapping
const toItem = (r: Row): ItemView => ({
  itemId: s(r.item_id), ref: `ki:${s(r.item_id)}`, projectId: optStr(r.project_id) ?? null, kb: s(r.kb) as Kb, sdlcDomain: s(r.sdlc_domain) as SdlcDomain,
  itemType: s(r.item_type) as ItemType, itemKey: s(r.item_key), title: s(r.title), status: s(r.status) as ItemStatus, currentVersion: Number(r.current_version),
  approvedVersion: n(r.approved_version), accessRoles: (r.access_roles as string[]) ?? [], classification: s(r.classification), tags: (r.tags as string[]) ?? [],
  sourceRef: optStr(r.source_ref) ?? null, createdBy: s(r.created_by), approvedBy: optStr(r.approved_by) ?? null, approvedAt: optIso(r.approved_at) ?? null,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const toVersion = (r: Row): VersionView => ({
  itemId: s(r.item_id), version: Number(r.version), content: json<Record<string, unknown>>(r.content) ?? {}, body: s(r.body), blobSha256: optStr(r.blob_sha256) ?? null,
  contentType: optStr(r.content_type) ?? null, contentHash: s(r.content_hash), changeNote: s(r.change_note), sourceEvent: optStr(r.source_event) ?? null,
  createdBy: s(r.created_by), createdAt: iso(r.created_at),
});
const toRelation = (r: Row): RelationView => ({ fromRef: s(r.from_ref), toRef: s(r.to_ref), relation: s(r.relation) as Relation, createdBy: s(r.created_by), createdAt: iso(r.created_at) });
const toSource = (r: Row): SourceView => ({
  sourceId: s(r.source_id), ref: `ks:${s(r.source_id)}`, projectId: optStr(r.project_id) ?? null, kb: s(r.kb) as Kb, sdlcDomain: s(r.sdlc_domain) as SdlcDomain,
  itemId: optStr(r.item_id) ?? null, kind: s(r.kind), title: s(r.title), uri: optStr(r.uri) ?? null, blobSha256: optStr(r.blob_sha256) ?? null,
  contentType: optStr(r.content_type) ?? null, bytes: Number(r.bytes ?? 0), contentHash: s(r.content_hash), version: Number(r.version ?? 1), status: s(r.status) as SourceStatus,
  extractor: optStr(r.extractor) ?? null, chunkCount: Number(r.chunk_count ?? 0), accessRoles: (r.access_roles as string[]) ?? [], error: optStr(r.error) ?? null,
  createdBy: s(r.created_by), createdAt: iso(r.created_at), indexedAt: optIso(r.indexed_at) ?? null,
});

/** Tenant rows of a role replace the platform default (`global_msn`) rows of that role. */
export function effectiveAccess(tenantId: string, rows: Array<{ tenantId: string; role: string; domainId: SdlcDomain; access: 'read' | 'write'; updatedBy: string; updatedAt: string }>): AccessRow[] {
  const overridden = new Set(rows.filter((r) => r.tenantId === tenantId).map((r) => r.role));
  return rows
    .filter((r) => (overridden.has(r.role) ? r.tenantId === tenantId : r.tenantId === 'global_msn'))
    .map((r) => ({ role: r.role, domainId: r.domainId, access: r.access, source: r.tenantId === tenantId ? 'tenant' as const : 'default' as const, updatedBy: r.updatedBy, updatedAt: r.updatedAt }))
    .sort((a, b) => a.role.localeCompare(b.role) || DOMAINS.indexOf(a.domainId) - DOMAINS.indexOf(b.domainId));
}

const conflict = (msg: string, reason = 'VERSION_CONFLICT') => new PlatformError('CONFLICT', msg, reason);
const notFound = (id: string) => new PlatformError('NOT_FOUND', `knowledge item ${id} not found`);

// ------------------------------------------------------------------ PostgreSQL
export class PgKnowledgeStore implements KnowledgeStore {
  constructor(private readonly db: Db) {}

  domains(tenantId: string): Promise<DomainView[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM knowledge.domains ORDER BY position')).rows.map((r) => ({
      domainId: s(r.domain_id) as SdlcDomain, stageNo: Number(r.stage_no), stage: s(r.stage), title: s(r.title), description: s(r.description),
      examples: (r.examples as string[]) ?? [], position: Number(r.position),
    })));
  }

  catalog(tenantId: string, f: CatalogFilter) {
    const where = `($1::text IS NULL OR kb = $1) AND ($2::text IS NULL OR sdlc_domain = $2) AND ($3::text IS NULL OR project_id = $3) AND ($4::text IS NULL OR title ILIKE '%' || $4 || '%')`;
    const p = [f.kb ?? null, f.domain ?? null, f.projectId ?? null, f.q ? f.q.replace(/[%_\\]/g, (c) => `\\${c}`) : null];
    return this.db.withTenant(tenantId, async (tx) => {
      const entries = (await tx.query<Row>(`SELECT kb, sdlc_domain, project_id, ref, kind, title, status, version, updated_at FROM knowledge.catalog WHERE ${where}
        ORDER BY updated_at DESC NULLS LAST, ref LIMIT $5`, [...p, f.limit])).rows.map((r): CatalogEntry => ({
        kb: s(r.kb) as Kb, sdlcDomain: (optStr(r.sdlc_domain) ?? null) as SdlcDomain | null, projectId: optStr(r.project_id) ?? null, ref: s(r.ref), kind: s(r.kind),
        title: s(r.title), status: optStr(r.status) ?? null, version: n(r.version), updatedAt: optIso(r.updated_at) ?? null,
      }));
      const counts = (await tx.query<Row>(`SELECT kb, sdlc_domain, count(*) AS n FROM knowledge.catalog WHERE ${where} GROUP BY kb, sdlc_domain ORDER BY kb, sdlc_domain`, p)).rows
        .map((r) => ({ kb: s(r.kb) as Kb, sdlcDomain: (optStr(r.sdlc_domain) ?? null) as SdlcDomain | null, count: Number(r.n) }));
      return { entries, counts };
    });
  }

  listItems(tenantId: string, f: ListItemsFilter): Promise<ItemView[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT * FROM knowledge.items
      WHERE ($1::text IS NULL OR kb = $1) AND ($2::text IS NULL OR sdlc_domain = $2) AND ($3::text IS NULL OR project_id = $3) AND ($4::text IS NULL OR item_type = $4)
        AND ($5::text IS NULL OR status = $5) AND ($6::text IS NULL OR title ILIKE '%' || $6 || '%' OR item_key ILIKE '%' || $6 || '%')
      ORDER BY updated_at DESC, item_id LIMIT $7`, [f.kb ?? null, f.domain ?? null, f.projectId ?? null, f.itemType ?? null, f.status ?? null,
      f.q ? f.q.replace(/[%_\\]/g, (c) => `\\${c}`) : null, f.limit])).rows.map(toItem));
  }

  getItem(tenantId: string, itemId: string): Promise<ItemView | null> {
    return this.db.withTenant(tenantId, async (tx) => { const r = (await tx.query<Row>('SELECT * FROM knowledge.items WHERE item_id = $1', [itemId])).rows[0]; return r ? toItem(r) : null; });
  }

  versions(tenantId: string, itemId: string): Promise<VersionView[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM knowledge.item_versions WHERE item_id = $1 ORDER BY version DESC', [itemId])).rows.map(toVersion));
  }

  createItem(tenantId: string, item: NewItem, v: NewVersion): Promise<ItemView> {
    return this.db.withTenant(tenantId, async (tx) => {
      const dup = (await tx.query<Row>(`SELECT item_id FROM knowledge.items WHERE COALESCE(project_id, '') = COALESCE($1, '') AND item_type = $2 AND item_key = $3`, [item.projectId, item.itemType, item.itemKey])).rows[0];
      if (dup) throw new PlatformError('CONFLICT', `a ${item.itemType} with key ${item.itemKey} already exists (${s(dup.item_id)})`, 'DUPLICATE_KEY');
      return insertItemTx(tx, tenantId, { ...item, itemId: item.itemId ?? newItemId() }, v);
    });
  }

  addVersion(tenantId: string, itemId: string, v: NewVersion, opts: { expectedVersion?: number | undefined; title?: string | undefined; status: 'draft' | 'proposed' }) {
    return this.db.withTenant(tenantId, async (tx) => {
      const cur = (await tx.query<Row>('SELECT * FROM knowledge.items WHERE item_id = $1 FOR UPDATE', [itemId])).rows[0];
      if (!cur) throw notFound(itemId);
      const item = toItem(cur);
      if (item.status === 'retired') throw conflict(`knowledge item ${itemId} is retired`, 'RETIRED');
      if (opts.expectedVersion !== undefined && opts.expectedVersion !== item.currentVersion) throw conflict(`knowledge item ${itemId} is at version ${item.currentVersion}, not ${opts.expectedVersion}`);
      return addVersionTx(tx, tenantId, item, v, opts.status, opts.title);
    });
  }

  setStatus(tenantId: string, itemId: string, fn: (item: ItemView) => StatusPatch): Promise<ItemView> {
    return this.db.withTenant(tenantId, async (tx) => {
      const cur = (await tx.query<Row>('SELECT * FROM knowledge.items WHERE item_id = $1 FOR UPDATE', [itemId])).rows[0];
      if (!cur) throw notFound(itemId);
      const patch = fn(toItem(cur));
      const r = (await tx.query<Row>(`UPDATE knowledge.items SET status = $2,
          approved_version = CASE WHEN $3::boolean THEN $4::int ELSE approved_version END,
          approved_by = CASE WHEN $3::boolean THEN $5 ELSE approved_by END,
          approved_at = CASE WHEN $3::boolean THEN $6::timestamptz ELSE approved_at END, updated_at = now()
        WHERE item_id = $1 RETURNING *`, [itemId, patch.status, patch.approvedVersion !== undefined, patch.approvedVersion ?? null, patch.approvedBy ?? null, patch.approvedAt ?? null])).rows[0]!;
      return toItem(r);
    });
  }

  applyProjection(tenantId: string, w: ProjectionWrite): Promise<ProjectionResult> {
    return this.db.withTenant(tenantId, async (tx) => {
      const out: ProjectionResult = { items: [], relations: 0 };
      const ids: Array<string | null> = [];
      for (const p of w.items) {
        const cur = (await tx.query<Row>(`SELECT * FROM knowledge.items WHERE COALESCE(project_id, '') = $1 AND item_type = $2 AND item_key = $3 FOR UPDATE`, [p.projectId, p.itemType, p.itemKey])).rows[0];
        const v: NewVersion = { ...p.version, sourceEvent: w.sourceEvent, createdBy: w.createdBy };
        if (!cur) {
          const item = await insertItemTx(tx, tenantId, { itemId: newItemId(), kb: p.kb, projectId: p.projectId, sdlcDomain: p.sdlcDomain, itemType: p.itemType, itemKey: p.itemKey, title: p.title,
            status: p.status, classification: 'internal', tags: ['stage-gate'], accessRoles: [], sourceRef: p.sourceRef, createdBy: w.createdBy }, v);
          ids.push(item.itemId); out.items.push({ itemKey: p.itemKey, itemType: p.itemType, itemId: item.itemId, outcome: 'created', version: 1 });
          continue;
        }
        const item = toItem(cur);
        ids.push(item.itemId);
        const push = (outcome: ItemOutcome, version: number | null) => out.items.push({ itemKey: p.itemKey, itemType: p.itemType, itemId: item.itemId, outcome, version });
        if (p.onlyIfAbsent) { push('exists', item.currentVersion); continue; }
        if (item.status === 'retired') { push('retired', null); continue; }
        const seen = (await tx.query<Row>('SELECT version FROM knowledge.item_versions WHERE item_id = $1 AND source_event = $2 LIMIT 1', [item.itemId, w.sourceEvent])).rows[0];
        if (seen) { push('duplicate_event', Number(seen.version)); continue; }
        const last = (await tx.query<Row>('SELECT content_hash FROM knowledge.item_versions WHERE item_id = $1 AND version = $2', [item.itemId, item.currentVersion])).rows[0];
        if (last && s(last.content_hash) === p.version.contentHash) { push('unchanged', item.currentVersion); continue; }
        const r = await addVersionTx(tx, tenantId, item, v, p.status, p.title, p.sourceRef);
        push('versioned', r.version.version);
      }
      const resolve = (ref: string) => { const m = /^@(\d+)$/.exec(ref); if (!m) return ref; const id = ids[Number(m[1])]; return id ? `ki:${id}` : null; };
      const rels: NewRelation[] = [];
      for (const r of w.relations) { const f = resolve(r.fromRef); const t = resolve(r.toRef); if (f && t && f !== t) rels.push({ fromRef: f, toRef: t, relation: r.relation, createdBy: w.createdBy }); }
      out.relations = await insertRelationsTx(tx, tenantId, rels);
      return out;
    });
  }

  listRelations(tenantId: string, q: { ref: string; direction: 'out' | 'in' | 'both'; relation?: Relation | undefined; limit: number }): Promise<RelationView[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT * FROM knowledge.relations
      WHERE ((($2::text = 'out' OR $2::text = 'both') AND from_ref = $1) OR (($2::text = 'in' OR $2::text = 'both') AND to_ref = $1)) AND ($3::text IS NULL OR relation = $3)
      ORDER BY created_at, from_ref, to_ref LIMIT $4`, [q.ref, q.direction, q.relation ?? null, q.limit])).rows.map(toRelation));
  }

  addRelations(tenantId: string, rels: NewRelation[]): Promise<number> {
    return this.db.withTenant(tenantId, (tx) => insertRelationsTx(tx, tenantId, rels));
  }

  /** Recursive CTE walk (no graph database, ADR-003): cycle-safe via the visited path, bounded by depth and row limit. */
  traverse(tenantId: string, q: Traverse): Promise<TraverseRow[]> {
    const other = (node: string) => `CASE WHEN r.from_ref = ${node} THEN r.to_ref ELSE r.from_ref END`;
    const step = (node: string) => `((($2::text = 'out' OR $2::text = 'both') AND r.from_ref = ${node}) OR (($2::text = 'in' OR $2::text = 'both') AND r.to_ref = ${node}))`;
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`WITH RECURSIVE walk (from_ref, to_ref, relation, depth, node, path) AS (
        SELECT r.from_ref, r.to_ref, r.relation, 1, ${other('$1::text')}, ARRAY[$1::text, ${other('$1::text')}]
        FROM knowledge.relations r WHERE ${step('$1::text')} AND ($3::text[] IS NULL OR r.relation = ANY($3::text[]))
        UNION ALL
        SELECT r.from_ref, r.to_ref, r.relation, w.depth + 1, ${other('w.node')}, w.path || ${other('w.node')}
        FROM walk w JOIN knowledge.relations r ON ${step('w.node')}
        WHERE w.depth < $4 AND ($3::text[] IS NULL OR r.relation = ANY($3::text[])) AND NOT (${other('w.node')} = ANY(w.path)))
      SELECT from_ref, to_ref, relation, min(depth) AS depth FROM walk GROUP BY from_ref, to_ref, relation ORDER BY min(depth), from_ref, to_ref LIMIT $5`,
    [q.ref, q.direction, q.relations?.length ? q.relations : null, q.maxDepth, q.limit])).rows.map((r) => ({ fromRef: s(r.from_ref), toRef: s(r.to_ref), relation: s(r.relation) as Relation, depth: Number(r.depth) })));
  }

  async access(tenantId: string, role?: string): Promise<AccessRow[]> {
    const rows = await this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT tenant_id, role, domain_id, access, updated_by, updated_at FROM knowledge.role_domain_access
      WHERE ($1::text IS NULL OR role = $1)`, [role ?? null])).rows);
    return effectiveAccess(tenantId, rows.map((r) => ({ tenantId: s(r.tenant_id), role: s(r.role), domainId: s(r.domain_id) as SdlcDomain, access: s(r.access) as 'read' | 'write', updatedBy: s(r.updated_by), updatedAt: iso(r.updated_at) })));
  }

  async setAccess(tenantId: string, role: string, entries: Array<{ domainId: SdlcDomain; access: 'read' | 'write' }>, by: string): Promise<AccessRow[]> {
    await this.db.withTenant(tenantId, async (tx) => {
      // always scoped to the caller tenant: the platform default rows ('global_msn') are never touched from here
      await tx.query('DELETE FROM knowledge.role_domain_access WHERE tenant_id = $1 AND role = $2', [tenantId, role]);
      for (const e of entries) {
        await tx.query(`INSERT INTO knowledge.role_domain_access (tenant_id, role, domain_id, access, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,now())`, [tenantId, role, e.domainId, e.access, by]);
      }
    });
    return this.access(tenantId, role);
  }

  listSources(tenantId: string, f: ListSourcesFilter): Promise<SourceView[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(`SELECT * FROM knowledge.sources
      WHERE ($1::text IS NULL OR kb = $1) AND ($2::text IS NULL OR sdlc_domain = $2) AND ($3::text IS NULL OR project_id = $3) AND ($4::text IS NULL OR status = $4)
        AND ($5::text IS NULL OR item_id = $5)
      ORDER BY created_at DESC, source_id LIMIT $6`, [f.kb ?? null, f.domain ?? null, f.projectId ?? null, f.status ?? null, f.itemId ?? null, f.limit])).rows.map(toSource));
  }

  getSource(tenantId: string, sourceId: string): Promise<SourceView | null> {
    return this.db.withTenant(tenantId, async (tx) => { const r = (await tx.query<Row>('SELECT * FROM knowledge.sources WHERE source_id = $1', [sourceId])).rows[0]; return r ? toSource(r) : null; });
  }

  createSource(tenantId: string, x: SourceInsert): Promise<SourceView> {
    return this.db.withTenant(tenantId, async (tx) => toSource((await tx.query<Row>(`INSERT INTO knowledge.sources
        (tenant_id, source_id, project_id, kb, sdlc_domain, item_id, kind, title, blob_sha256, content_type, bytes, content_hash, status, access_roles, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',$13,$14) RETURNING *`,
    [tenantId, x.sourceId, x.projectId, x.kb, x.sdlcDomain, x.itemId, x.kind, x.title, x.blobSha256, x.contentType, x.bytes, x.contentHash, x.accessRoles, x.createdBy])).rows[0]!));
  }

  updateSource(tenantId: string, sourceId: string, p: SourcePatch): Promise<SourceView | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = (await tx.query<Row>(`UPDATE knowledge.sources SET status = $2, extractor = COALESCE($3, extractor), chunk_count = COALESCE($4, chunk_count), error = $5,
          indexed_at = CASE WHEN $6::boolean THEN now() ELSE indexed_at END WHERE source_id = $1 RETURNING *`,
      [sourceId, p.status, p.extractor ?? null, p.chunkCount ?? null, p.error?.slice(0, 4000) ?? null, !!p.indexed])).rows[0];
      return r ? toSource(r) : null;
    });
  }

  async deleteSource(tenantId: string, sourceId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('DELETE FROM knowledge.sources WHERE source_id = $1', [sourceId]));
  }
}

async function insertItemTx(tx: SqlExecutor, tenantId: string, item: NewItem & { itemId: string }, v: NewVersion): Promise<ItemView> {
  const r = (await tx.query<Row>(`INSERT INTO knowledge.items (tenant_id, item_id, project_id, kb, sdlc_domain, item_type, item_key, title, status, current_version,
      access_roles, classification, tags, source_ref, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,$12,$13,$14) RETURNING *`,
  [tenantId, item.itemId, item.projectId, item.kb, item.sdlcDomain, item.itemType, item.itemKey, item.title, item.status, item.accessRoles, item.classification, item.tags, item.sourceRef, item.createdBy])).rows[0]!;
  await insertVersionTx(tx, tenantId, item.itemId, 1, v);
  return toItem(r);
}

async function insertVersionTx(tx: SqlExecutor, tenantId: string, itemId: string, version: number, v: NewVersion): Promise<VersionView> {
  return toVersion((await tx.query<Row>(`INSERT INTO knowledge.item_versions (tenant_id, item_id, version, content, body, blob_sha256, content_type, content_hash, change_note, source_event, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
  [tenantId, itemId, version, JSON.stringify(v.content), v.body, v.blobSha256 ?? null, v.contentType ?? null, v.contentHash, v.changeNote, v.sourceEvent, v.createdBy])).rows[0]!);
}

/** New immutable version + item pointer. An approved version stays approved (approved_version) while the new one awaits review. */
async function addVersionTx(tx: SqlExecutor, tenantId: string, item: ItemView, v: NewVersion, status: 'draft' | 'proposed', title?: string, sourceRef?: string) {
  const next = item.currentVersion + 1;
  const version = await insertVersionTx(tx, tenantId, item.itemId, next, v);
  const r = (await tx.query<Row>(`UPDATE knowledge.items SET current_version = $2, status = $3, title = COALESCE($4, title), source_ref = COALESCE($5, source_ref), updated_at = now()
    WHERE item_id = $1 RETURNING *`, [item.itemId, next, status, title ?? null, sourceRef ?? null])).rows[0]!;
  return { item: toItem(r), version };
}

async function insertRelationsTx(tx: SqlExecutor, tenantId: string, rels: NewRelation[]): Promise<number> {
  let added = 0;
  for (const r of rels) {
    const res = await tx.query(`INSERT INTO knowledge.relations (tenant_id, from_ref, to_ref, relation, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [tenantId, r.fromRef, r.toRef, r.relation, r.createdBy]);
    added += res.rowCount ?? 0;
  }
  return added;
}

// ------------------------------------------------------------------ in-memory twin (unit tests)
export class InMemoryKnowledgeStore implements KnowledgeStore {
  readonly items = new Map<string, ItemView & { tenantId: string }>();
  readonly versionRows: Array<VersionView & { tenantId: string }> = [];
  readonly relations: Array<RelationView & { tenantId: string }> = [];
  readonly accessRows: Array<{ tenantId: string; role: string; domainId: SdlcDomain; access: 'read' | 'write'; updatedBy: string; updatedAt: string }> = [];
  readonly sources = new Map<string, SourceView & { tenantId: string }>();
  private now = () => new Date().toISOString();

  async domains(): Promise<DomainView[]> {
    return DOMAINS.map((d, i) => ({ domainId: d, stageNo: 0, stage: 'cross', title: d, description: d, examples: [], position: i + 1 }));
  }
  async catalog(tenantId: string, f: CatalogFilter) {
    const items = (await this.listItems(tenantId, { ...f, limit: 10_000 }));
    const entries: CatalogEntry[] = items.map((i) => ({ kb: i.kb, sdlcDomain: i.sdlcDomain, projectId: i.projectId, ref: i.ref, kind: i.itemType, title: i.title, status: i.status, version: i.currentVersion, updatedAt: i.updatedAt }));
    const counts = new Map<string, { kb: Kb; sdlcDomain: SdlcDomain | null; count: number }>();
    for (const e of entries) { const k = `${e.kb}|${e.sdlcDomain}`; const c = counts.get(k) ?? { kb: e.kb, sdlcDomain: e.sdlcDomain, count: 0 }; c.count++; counts.set(k, c); }
    return { entries: entries.slice(0, f.limit), counts: [...counts.values()] };
  }
  async listItems(tenantId: string, f: ListItemsFilter) {
    return [...this.items.values()].filter((i) => i.tenantId === tenantId && (!f.kb || i.kb === f.kb) && (!f.domain || i.sdlcDomain === f.domain) && (!f.projectId || i.projectId === f.projectId)
      && (!f.itemType || i.itemType === f.itemType) && (!f.status || i.status === f.status) && (!f.q || `${i.title} ${i.itemKey}`.toLowerCase().includes(f.q.toLowerCase())))
      .slice(0, f.limit).map(({ tenantId: _t, ...i }) => ({ ...i }));
  }
  async getItem(tenantId: string, itemId: string) { const i = this.items.get(itemId); if (!i || i.tenantId !== tenantId) return null; const { tenantId: _t, ...v } = i; return { ...v }; }
  async versions(tenantId: string, itemId: string) {
    return this.versionRows.filter((v) => v.tenantId === tenantId && v.itemId === itemId).sort((a, b) => b.version - a.version).map(({ tenantId: _t, ...v }) => ({ ...v }));
  }
  private byKey(tenantId: string, projectId: string | null, itemType: ItemType, itemKey: string) {
    return [...this.items.values()].find((i) => i.tenantId === tenantId && (i.projectId ?? '') === (projectId ?? '') && i.itemType === itemType && i.itemKey === itemKey);
  }
  private insert(tenantId: string, item: NewItem & { itemId: string }, v: NewVersion): ItemView {
    const at = this.now();
    const row = { tenantId, itemId: item.itemId, ref: `ki:${item.itemId}`, projectId: item.projectId, kb: item.kb, sdlcDomain: item.sdlcDomain, itemType: item.itemType, itemKey: item.itemKey,
      title: item.title, status: item.status as ItemStatus, currentVersion: 1, approvedVersion: null, accessRoles: item.accessRoles, classification: item.classification, tags: item.tags,
      sourceRef: item.sourceRef, createdBy: item.createdBy, approvedBy: null, approvedAt: null, createdAt: at, updatedAt: at };
    this.items.set(item.itemId, row);
    this.pushVersion(tenantId, item.itemId, 1, v);
    const { tenantId: _t, ...view } = row;
    return { ...view };
  }
  private pushVersion(tenantId: string, itemId: string, version: number, v: NewVersion): VersionView {
    const row = { tenantId, itemId, version, content: structuredClone(v.content), body: v.body, blobSha256: v.blobSha256 ?? null, contentType: v.contentType ?? null, contentHash: v.contentHash,
      changeNote: v.changeNote, sourceEvent: v.sourceEvent, createdBy: v.createdBy, createdAt: this.now() };
    this.versionRows.push(row);
    const { tenantId: _t, ...view } = row;
    return view;
  }
  private bump(item: ItemView & { tenantId: string }, v: NewVersion, status: 'draft' | 'proposed', title?: string, sourceRef?: string) {
    item.currentVersion += 1; item.status = status; if (title) item.title = title; if (sourceRef) item.sourceRef = sourceRef; item.updatedAt = this.now();
    const version = this.pushVersion(item.tenantId, item.itemId, item.currentVersion, v);
    const { tenantId: _t, ...view } = item;
    return { item: { ...view }, version };
  }
  async createItem(tenantId: string, item: NewItem, v: NewVersion) {
    const dup = this.byKey(tenantId, item.projectId, item.itemType, item.itemKey);
    if (dup) throw new PlatformError('CONFLICT', `a ${item.itemType} with key ${item.itemKey} already exists (${dup.itemId})`, 'DUPLICATE_KEY');
    return this.insert(tenantId, { ...item, itemId: item.itemId ?? newItemId() }, v);
  }
  async addVersion(tenantId: string, itemId: string, v: NewVersion, opts: { expectedVersion?: number | undefined; title?: string | undefined; status: 'draft' | 'proposed' }) {
    const item = this.items.get(itemId);
    if (!item || item.tenantId !== tenantId) throw notFound(itemId);
    if (item.status === 'retired') throw conflict(`knowledge item ${itemId} is retired`, 'RETIRED');
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== item.currentVersion) throw conflict(`knowledge item ${itemId} is at version ${item.currentVersion}, not ${opts.expectedVersion}`);
    return this.bump(item, v, opts.status, opts.title);
  }
  async setStatus(tenantId: string, itemId: string, fn: (item: ItemView) => StatusPatch) {
    const item = this.items.get(itemId);
    if (!item || item.tenantId !== tenantId) throw notFound(itemId);
    const { tenantId: _t, ...view } = item;
    const patch = fn({ ...view });
    item.status = patch.status;
    if (patch.approvedVersion !== undefined) { item.approvedVersion = patch.approvedVersion; item.approvedBy = patch.approvedBy ?? null; item.approvedAt = patch.approvedAt ?? null; }
    item.updatedAt = this.now();
    const { tenantId: _t2, ...out } = item;
    return { ...out };
  }
  async applyProjection(tenantId: string, w: ProjectionWrite): Promise<ProjectionResult> {
    const out: ProjectionResult = { items: [], relations: 0 };
    const ids: Array<string | null> = [];
    for (const p of w.items) {
      const v: NewVersion = { ...p.version, sourceEvent: w.sourceEvent, createdBy: w.createdBy };
      const cur = this.byKey(tenantId, p.projectId, p.itemType, p.itemKey);
      if (!cur) {
        const it = this.insert(tenantId, { itemId: newItemId(), kb: p.kb, projectId: p.projectId, sdlcDomain: p.sdlcDomain, itemType: p.itemType, itemKey: p.itemKey, title: p.title, status: p.status,
          classification: 'internal', tags: ['stage-gate'], accessRoles: [], sourceRef: p.sourceRef, createdBy: w.createdBy }, v);
        ids.push(it.itemId); out.items.push({ itemKey: p.itemKey, itemType: p.itemType, itemId: it.itemId, outcome: 'created', version: 1 });
        continue;
      }
      ids.push(cur.itemId);
      const push = (outcome: ItemOutcome, version: number | null) => out.items.push({ itemKey: p.itemKey, itemType: p.itemType, itemId: cur.itemId, outcome, version });
      if (p.onlyIfAbsent) { push('exists', cur.currentVersion); continue; }
      if (cur.status === 'retired') { push('retired', null); continue; }
      const seen = this.versionRows.find((x) => x.tenantId === tenantId && x.itemId === cur.itemId && x.sourceEvent === w.sourceEvent);
      if (seen) { push('duplicate_event', seen.version); continue; }
      const last = this.versionRows.find((x) => x.tenantId === tenantId && x.itemId === cur.itemId && x.version === cur.currentVersion);
      if (last?.contentHash === p.version.contentHash) { push('unchanged', cur.currentVersion); continue; }
      push('versioned', this.bump(cur, v, p.status, p.title, p.sourceRef).version.version);
    }
    const resolve = (ref: string) => { const m = /^@(\d+)$/.exec(ref); if (!m) return ref; const id = ids[Number(m[1])]; return id ? `ki:${id}` : null; };
    const rels: NewRelation[] = [];
    for (const r of w.relations) { const f = resolve(r.fromRef); const t = resolve(r.toRef); if (f && t && f !== t) rels.push({ fromRef: f, toRef: t, relation: r.relation, createdBy: w.createdBy }); }
    out.relations = await this.addRelations(tenantId, rels);
    return out;
  }
  async listRelations(tenantId: string, q: { ref: string; direction: 'out' | 'in' | 'both'; relation?: Relation | undefined; limit: number }) {
    return this.relations.filter((r) => r.tenantId === tenantId && (!q.relation || r.relation === q.relation)
      && ((q.direction !== 'in' && r.fromRef === q.ref) || (q.direction !== 'out' && r.toRef === q.ref))).slice(0, q.limit).map(({ tenantId: _t, ...r }) => r);
  }
  async addRelations(tenantId: string, rels: NewRelation[]) {
    let added = 0;
    for (const r of rels) {
      if (this.relations.some((x) => x.tenantId === tenantId && x.fromRef === r.fromRef && x.toRef === r.toRef && x.relation === r.relation)) continue;
      this.relations.push({ tenantId, ...r, createdAt: this.now() }); added++;
    }
    return added;
  }
  async traverse(tenantId: string, q: Traverse): Promise<TraverseRow[]> {
    const best = new Map<string, TraverseRow>();
    const walk = (node: string, depth: number, path: string[]) => {
      if (depth > q.maxDepth) return;
      for (const r of this.relations) {
        if (r.tenantId !== tenantId || (q.relations?.length && !q.relations.includes(r.relation))) continue;
        const out = q.direction !== 'in' && r.fromRef === node; const inn = q.direction !== 'out' && r.toRef === node;
        if (!out && !inn) continue;
        const next = r.fromRef === node ? r.toRef : r.fromRef;
        if (path.includes(next)) continue;
        const k = `${r.fromRef}|${r.toRef}|${r.relation}`;
        if (!best.has(k) || best.get(k)!.depth > depth) best.set(k, { fromRef: r.fromRef, toRef: r.toRef, relation: r.relation, depth });
        walk(next, depth + 1, [...path, next]);
      }
    };
    walk(q.ref, 1, [q.ref]);
    return [...best.values()].sort((a, b) => a.depth - b.depth).slice(0, q.limit);
  }
  async access(tenantId: string, role?: string) {
    return effectiveAccess(tenantId, this.accessRows.filter((r) => (r.tenantId === tenantId || r.tenantId === 'global_msn') && (!role || r.role === role)));
  }
  async setAccess(tenantId: string, role: string, entries: Array<{ domainId: SdlcDomain; access: 'read' | 'write' }>, by: string) {
    for (let i = this.accessRows.length - 1; i >= 0; i--) if (this.accessRows[i]!.tenantId === tenantId && this.accessRows[i]!.role === role) this.accessRows.splice(i, 1);
    for (const e of entries) this.accessRows.push({ tenantId, role, domainId: e.domainId, access: e.access, updatedBy: by, updatedAt: this.now() });
    return this.access(tenantId, role);
  }
  async listSources(tenantId: string, f: ListSourcesFilter) {
    return [...this.sources.values()].filter((x) => x.tenantId === tenantId && (!f.kb || x.kb === f.kb) && (!f.domain || x.sdlcDomain === f.domain) && (!f.projectId || x.projectId === f.projectId)
      && (!f.status || x.status === f.status) && (!f.itemId || x.itemId === f.itemId)).slice(0, f.limit).map(({ tenantId: _t, ...x }) => ({ ...x }));
  }
  async getSource(tenantId: string, sourceId: string) { const x = this.sources.get(sourceId); if (!x || x.tenantId !== tenantId) return null; const { tenantId: _t, ...v } = x; return { ...v }; }
  async createSource(tenantId: string, x: SourceInsert) {
    const row = { tenantId, sourceId: x.sourceId, ref: `ks:${x.sourceId}`, projectId: x.projectId, kb: x.kb, sdlcDomain: x.sdlcDomain, itemId: x.itemId, kind: x.kind, title: x.title, uri: null,
      blobSha256: x.blobSha256, contentType: x.contentType, bytes: x.bytes, contentHash: x.contentHash, version: 1, status: 'pending' as SourceStatus, extractor: null, chunkCount: 0,
      accessRoles: x.accessRoles, error: null, createdBy: x.createdBy, createdAt: this.now(), indexedAt: null };
    this.sources.set(x.sourceId, row);
    const { tenantId: _t, ...v } = row;
    return { ...v };
  }
  async updateSource(tenantId: string, sourceId: string, p: SourcePatch) {
    const x = this.sources.get(sourceId);
    if (!x || x.tenantId !== tenantId) return null;
    x.status = p.status; if (p.extractor) x.extractor = p.extractor; if (p.chunkCount !== undefined) x.chunkCount = p.chunkCount; x.error = p.error ?? null; if (p.indexed) x.indexedAt = this.now();
    const { tenantId: _t, ...v } = x;
    return { ...v };
  }
  async deleteSource(tenantId: string, sourceId: string) { const x = this.sources.get(sourceId); if (x?.tenantId === tenantId) this.sources.delete(sourceId); }
}
