/**
 * Knowledge Infrastructure service (0050): caller-scoped operations shared by tRPC (`knowledge.*`). Tenancy always
 * comes from the authenticated caller; RLS enforces it again in the store.
 *
 * Rules enforced here (unit-tested):
 *  - approval of an item version requires a HUMAN principal with lead / approver / admin (never an agent / service,
 *    and never the stage-gate projector) — model.canApproveKnowledge;
 *  - organization / agent / harness knowledge (tenant-wide) is written by leads and admins only;
 *  - versions are immutable: edits append a version (optimistic concurrency on `expectedVersion`);
 *  - document upload keeps the original bytes in the content-addressed blob store, then asks the AI service to
 *    extract / chunk / embed; an unreachable / failing AI service marks the source `failed` with the error.
 */
import type pino from 'pino';
import type { Caller } from '../api/facade.js';
import { hasRole } from '../auth/authenticator.js';
import { PlatformError } from '../common/errors.js';
import { sha256 } from '../common/util.js';
import type { BlobStore } from '../evidence/blob.js';
import { principalRef } from '../inbox/inbox.service.js';
import { KnowledgeAiError, type KnowledgeAi } from './ai.client.js';
import {
  canApproveKnowledge, contentHash, DEFAULT_DOMAIN, DOMAINS, KBS, renderBody, SOURCE_STATUSES, TENANT_WIDE_KBS, UPLOAD_CONTENT_TYPES,
  type AddVersion, type CatalogFilter, type CreateItem, type ListItemsFilter, type ListSourcesFilter, type Relation, type SdlcDomain, type SourceStatus, type Traverse, type UploadSource,
} from './model.js';
import { newSourceId, type KnowledgeStore, type NewVersion } from './store.js';

export interface KnowledgeServiceDeps { store: KnowledgeStore; blobs: BlobStore; ai: KnowledgeAi; maxUploadBytes: number; log?: Pick<pino.Logger, 'warn' | 'info'> }

const actorOf = (c: Caller) => principalRef(c.principal);
const denied = (msg: string) => new PlatformError('PERMISSION_DENIED', msg, 'KNOWLEDGE_RBAC');

export class KnowledgeService {
  constructor(private readonly d: KnowledgeServiceDeps) {}

  domains(c: Caller) { return this.d.store.domains(c.tenantId); }

  /** Catalog over the 5 knowledge bases (items, sources, memory, ADRs, requirements, skills, policy bundles, context templates). */
  async catalog(c: Caller, f: CatalogFilter) {
    const r = await this.d.store.catalog(c.tenantId, f);
    const byKb = Object.fromEntries(KBS.map((k) => [k, 0])) as Record<string, number>;
    const byDomain = Object.fromEntries(DOMAINS.map((k) => [k, 0])) as Record<string, number>;
    let unclassified = 0;
    for (const x of r.counts) { byKb[x.kb] = (byKb[x.kb] ?? 0) + x.count; if (x.sdlcDomain) byDomain[x.sdlcDomain] = (byDomain[x.sdlcDomain] ?? 0) + x.count; else unclassified += x.count; }
    return { entries: r.entries, counts: r.counts, totals: { byKb, byDomain, unclassified, total: r.counts.reduce((n, x) => n + x.count, 0) } };
  }

  async listItems(c: Caller, f: ListItemsFilter) { return { items: await this.d.store.listItems(c.tenantId, f) }; }

  async getItem(c: Caller, itemId: string) {
    const item = await this.d.store.getItem(c.tenantId, itemId);
    if (!item) throw new PlatformError('NOT_FOUND', `knowledge item ${itemId} not found`);
    const [versions, outgoing, incoming] = await Promise.all([
      this.d.store.versions(c.tenantId, itemId),
      this.d.store.listRelations(c.tenantId, { ref: item.ref, direction: 'out', limit: 200 }),
      this.d.store.listRelations(c.tenantId, { ref: item.ref, direction: 'in', limit: 200 }),
    ]);
    return { item, versions, relations: { outgoing, incoming } };
  }

  private version(c: Caller, title: string, input: { content: Record<string, unknown>; body?: string | undefined; changeNote: string }): NewVersion {
    const body = input.body?.trim() ? input.body : renderBody(title, input.content);
    return { content: input.content, body, contentHash: contentHash(input.content, body), changeNote: input.changeNote, sourceEvent: null, createdBy: actorOf(c) };
  }

  async createItem(c: Caller, input: CreateItem) {
    if (TENANT_WIDE_KBS.has(input.kb) && !hasRole(c, ['lead', 'admin'])) throw denied(`${input.kb} knowledge is tenant-wide: requires role lead|admin`);
    const sdlcDomain = (input.sdlcDomain ?? DEFAULT_DOMAIN[input.itemType]) as SdlcDomain;
    const item = await this.d.store.createItem(c.tenantId, {
      kb: input.kb, projectId: input.projectId ?? null, sdlcDomain, itemType: input.itemType, itemKey: input.itemKey, title: input.title, status: input.status,
      classification: input.classification, tags: input.tags, accessRoles: input.accessRoles, sourceRef: input.sourceRef ?? null, createdBy: actorOf(c),
    }, this.version(c, input.title, input));
    return item;
  }

  async addVersion(c: Caller, itemId: string, input: AddVersion) {
    const item = await this.d.store.getItem(c.tenantId, itemId);
    if (!item) throw new PlatformError('NOT_FOUND', `knowledge item ${itemId} not found`);
    if (TENANT_WIDE_KBS.has(item.kb) && !hasRole(c, ['lead', 'admin'])) throw denied(`${item.kb} knowledge is tenant-wide: requires role lead|admin`);
    return this.d.store.addVersion(c.tenantId, itemId, this.version(c, input.title ?? item.title, input), { expectedVersion: input.expectedVersion, title: input.title, status: input.status });
  }

  /** Human approval of a version (default: the current one). Never an agent / service principal. */
  async approve(c: Caller, itemId: string, version?: number) {
    const ok = canApproveKnowledge(c.principal, c.roles);
    if (!ok.ok) throw denied(ok.reason);
    const by = actorOf(c);
    return this.d.store.setStatus(c.tenantId, itemId, (item) => {
      const v = version ?? item.currentVersion;
      if (item.status === 'retired') throw new PlatformError('CONFLICT', `knowledge item ${itemId} is retired`, 'RETIRED');
      if (v > item.currentVersion) throw new PlatformError('BAD_INPUT', `knowledge item ${itemId} has no version ${v} (current ${item.currentVersion})`);
      if (item.status === 'approved' && item.approvedVersion === v) throw new PlatformError('CONFLICT', `version ${v} of ${itemId} is already approved`, 'ALREADY_APPROVED');
      return { status: 'approved', approvedVersion: v, approvedBy: by, approvedAt: new Date().toISOString() };
    });
  }

  async retire(c: Caller, itemId: string, _reason: string) {
    if (!hasRole(c, ['lead', 'admin'])) throw denied('retiring knowledge requires role lead|admin');
    return this.d.store.setStatus(c.tenantId, itemId, (item) => {
      if (item.status === 'retired') throw new PlatformError('CONFLICT', `knowledge item ${itemId} is already retired`, 'RETIRED');
      return { status: 'retired' };
    });
  }

  async relations(c: Caller, q: { ref: string; direction: 'out' | 'in' | 'both'; relation?: Relation | undefined; limit: number }) {
    return { items: await this.d.store.listRelations(c.tenantId, q) };
  }
  async addRelation(c: Caller, r: { fromRef: string; toRef: string; relation: Relation }) {
    const added = await this.d.store.addRelations(c.tenantId, [{ ...r, createdBy: actorOf(c) }]);
    return { added: added > 0, ...r };
  }
  async traverse(c: Caller, q: Traverse) {
    const rows = await this.d.store.traverse(c.tenantId, q);
    const nodes = [...new Set([q.ref, ...rows.flatMap((r) => [r.fromRef, r.toRef])])];
    return { root: q.ref, edges: rows, nodes };
  }

  /** Role × domain matrix (effective: the tenant's override of a role replaces the platform default of that role). */
  async accessMatrix(c: Caller, role?: string) {
    const rows = await this.d.store.access(c.tenantId, role);
    const roles = [...new Set(rows.map((r) => r.role))].sort();
    return { domains: DOMAINS, roles, rows, overridden: [...new Set(rows.filter((r) => r.source === 'tenant').map((r) => r.role))].sort() };
  }
  async setAccess(c: Caller, input: { role: string; entries: Array<{ domainId: SdlcDomain; access: 'read' | 'write' }> }) {
    if (!hasRole(c, ['admin'])) throw denied('editing the knowledge access matrix requires role admin');
    const rows = await this.d.store.setAccess(c.tenantId, input.role, input.entries, actorOf(c));
    return { role: input.role, rows };
  }

  async listSources(c: Caller, f: ListSourcesFilter) { return { items: await this.d.store.listSources(c.tenantId, f) }; }

  /** Upload: blob (content-addressed) → source row `pending` → AI ingest → `indexed`/`extracted` or `failed` (with the error). */
  async uploadSource(c: Caller, input: UploadSource) {
    const contentType = input.contentType.toLowerCase().split(';')[0]!.trim();
    if (!(UPLOAD_CONTENT_TYPES as readonly string[]).includes(contentType) && !contentType.startsWith('text/')) {
      throw new PlatformError('BAD_INPUT', `unsupported document type ${contentType} (supported: ${UPLOAD_CONTENT_TYPES.join(', ')}, text/*)`, 'UNSUPPORTED_TYPE');
    }
    if (TENANT_WIDE_KBS.has(input.kb) && !hasRole(c, ['lead', 'admin'])) throw denied(`${input.kb} knowledge is tenant-wide: requires role lead|admin`);
    const bytes = new Uint8Array(Buffer.from(input.contentBase64, 'base64'));
    if (!bytes.byteLength) throw new PlatformError('BAD_INPUT', 'the document is empty');
    if (bytes.byteLength > this.d.maxUploadBytes) throw new PlatformError('BAD_INPUT', `the document is ${bytes.byteLength} bytes; the limit is ${this.d.maxUploadBytes}`, 'TOO_LARGE');
    if (input.itemId && !(await this.d.store.getItem(c.tenantId, input.itemId))) throw new PlatformError('NOT_FOUND', `knowledge item ${input.itemId} not found`);
    const blob = await this.d.blobs.put(c.tenantId, bytes, { contentType });
    const sourceId = newSourceId();
    const created = await this.d.store.createSource(c.tenantId, {
      sourceId, projectId: input.projectId ?? null, kb: input.kb, sdlcDomain: input.sdlcDomain, itemId: input.itemId ?? null, kind: 'document', title: input.title,
      blobSha256: blob.sha256, contentType, bytes: bytes.byteLength, contentHash: sha256(bytes), accessRoles: input.accessRoles, createdBy: actorOf(c),
    });
    const fail = async (error: string) => {
      this.d.log?.warn({ tenantId: c.tenantId, sourceId, err: error }, 'knowledge document ingestion failed');
      return { source: (await this.d.store.updateSource(c.tenantId, sourceId, { status: 'failed', error })) ?? { ...created, status: 'failed' as const, error }, ingested: false };
    };
    let r;
    try {
      r = await this.d.ai.ingest(c.tenantId, {
        sourceId, title: input.title, kb: input.kb, sdlcDomain: input.sdlcDomain, ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.itemId ? { itemId: input.itemId } : {}),
        contentType, contentBase64: Buffer.from(bytes).toString('base64'), blobSha256: blob.sha256, accessRoles: input.accessRoles,
      });
    } catch (e) {
      return fail(e instanceof KnowledgeAiError ? e.message : `AI service ingest failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const status = (SOURCE_STATUSES as readonly string[]).includes(r.status) ? r.status as SourceStatus : null;
    if (!status) return fail(`AI service returned an unknown source status '${r.status}'`);
    if (status === 'failed' || status === 'pending' && r.error) return fail(r.error ?? 'AI service reported the ingestion as failed');
    if (r.sourceId && r.sourceId !== sourceId) {
      // the AI service registered the document under its own id: keep one row (theirs)
      const theirs = await this.d.store.getSource(c.tenantId, r.sourceId);
      if (theirs) { await this.d.store.deleteSource(c.tenantId, sourceId); return { source: theirs, ingested: status === 'indexed' || status === 'extracted' }; }
    }
    const source = await this.d.store.updateSource(c.tenantId, sourceId, { status, extractor: r.extractor, chunkCount: r.chunkCount, error: r.error, indexed: status === 'indexed' });
    return { source: source ?? created, ingested: status === 'indexed' || status === 'extracted' };
  }
}
