/**
 * Architecture & Diagrams domain service (docs/modules/architecture.md). Per project:
 *  - documents with IMMUTABLE, content-hashed versions (diagrams = typed model + rendered Mermaid);
 *  - T2+ documents: every new version waits for a human approval in the Inbox before it becomes current;
 *  - ADR lifecycle proposed → accepted (only via an Inbox approval by someone other than the requester) → superseded /
 *    deprecated, with supersedes links and work-item links;
 *  - component → code links (repo, paths, owners);
 *  - "generate from repo" / "draft from work item" through the Python Architect Agent (gRPC ArchitectureService).
 * Every state change emits a hash-chained event in the same transaction (outbox). All SQL runs under RLS (withTenant).
 */
import type pino from 'pino';
import type { z } from 'zod';
import { hasRole } from '../auth/authenticator.js';
import { PlatformError } from '../common/errors.js';
import type { Principal } from '../common/tx.js';
import { iso, json } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import type { EventSink } from '../events/sink.js';
import { principalRef, type InboxService } from '../inbox/inbox.service.js';
import type { ApprovalPackage } from '../inbox/types.js';
import type { ImpactPort, ImpactTarget } from '../impact/impact.service.js';
import { packageImpact, reportDigest, type ImpactReport } from '../impact/model.js';
import type { ArchitectureAi, AiDraft } from './ai.client.js';
import type { SourceChange, SourceChangeNotifier } from '../clients/memory-sources.client.js';
import { diffVersions, type VersionDiff } from './diff.js';
import { renderMermaid } from './mermaid.js';
import {
  adrContentHash, needsApproval, parseDiagrams, versionContentHash,
  type AdrOption, type AdrStatus, type DiagramKind, type DiagramModel, type NormalizedDiagram,
} from './model.js';
import type * as M from './model.js';
import { ulid } from 'ulid';

export interface ArchCaller { tenantId: string; principal: Principal; roles: string[] }
type Row = Record<string, unknown>;
type Tx = SqlExecutor;

export const APPROVER_ROLES = ['lead', 'approver', 'admin'] as const;
const newArchId = (p: 'doc' | 'adr' | 'cl') => `${p}_${ulid().toLowerCase()}`;
const optIsoOrNull = (v: unknown) => (v === null || v === undefined ? null : iso(v));
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));

export interface DocumentSummary {
  documentId: string; projectId: string; title: string; description: string; riskTier: string; status: 'active' | 'archived';
  currentVersion: number; latestVersion: number; pendingVersion: number | null; workItemId: string | null; diagramCount: number;
  approvalRequired: boolean; createdBy: string; createdAt: string; updatedAt: string;
}
export type VersionStatus = 'current' | 'superseded' | 'pending_approval' | 'rejected';
export interface VersionSummary {
  version: number; parentVersion: number | null; contentHash: string; summary: string; message: string; source: 'manual' | 'repo' | 'agent'; generator: string | null;
  workItemId: string | null; status: VersionStatus; approvalId: string | null; decidedBy: string | null; decidedAt: string | null; createdBy: string; createdAt: string; diagramCount: number;
}
export interface DiagramView { key: string; kind: DiagramKind; title: string; model: DiagramModel; mermaid: string; modelHash: string; sources: string[]; position: number }
export interface DocumentDetail { document: DocumentSummary; version: VersionSummary | null; diagrams: DiagramView[]; versions: VersionSummary[] }
export interface AdrView {
  adrId: string; projectId: string; number: number; title: string; status: AdrStatus; context: string; options: AdrOption[]; decision: string; consequences: string;
  supersedesAdrId: string | null; supersededByAdrId: string | null; documentId: string | null; revision: number; contentHash: string; pendingApprovalId: string | null;
  lastDecision: { decision: string; by: string | null; at: string; rationale: string | null } | null; source: 'manual' | 'agent'; workItemIds: string[];
  createdBy: string; createdAt: string; updatedAt: string; decidedBy: string | null; decidedAt: string | null;
}
export interface ComponentLink { linkId: string; projectId: string; componentKey: string; repo: string; paths: string[]; owners: string[]; source: string; updatedBy: string; updatedAt: string }

const toDoc = (r: Row): DocumentSummary => ({
  documentId: String(r.document_id), projectId: String(r.project_id), title: String(r.title), description: String(r.description ?? ''), riskTier: String(r.risk_tier),
  status: r.status as DocumentSummary['status'], currentVersion: Number(r.current_version), latestVersion: Number(r.latest_version),
  pendingVersion: r.pending_version === null || r.pending_version === undefined ? null : Number(r.pending_version), workItemId: strOrNull(r.work_item_id),
  diagramCount: Number(r.diagram_count ?? 0), approvalRequired: needsApproval(String(r.risk_tier)), createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const toVersion = (r: Row): VersionSummary => ({
  version: Number(r.version), parentVersion: r.parent_version === null ? null : Number(r.parent_version), contentHash: String(r.content_hash), summary: String(r.summary ?? ''),
  message: String(r.message ?? ''), source: r.source as VersionSummary['source'], generator: strOrNull(r.generator), workItemId: strOrNull(r.work_item_id), status: r.status as VersionStatus,
  approvalId: strOrNull(r.approval_id), decidedBy: strOrNull(r.decided_by), decidedAt: optIsoOrNull(r.decided_at), createdBy: String(r.created_by), createdAt: iso(r.created_at),
  diagramCount: Number(r.diagram_count ?? 0),
});
const toDiagram = (r: Row): DiagramView => ({
  key: String(r.diagram_key), kind: r.kind as DiagramKind, title: String(r.title), model: json<DiagramModel>(r.model), mermaid: String(r.mermaid), modelHash: String(r.model_hash),
  sources: (r.sources as string[] | null) ?? [], position: Number(r.position),
});
const toAdr = (r: Row, workItemIds: string[]): AdrView => ({
  adrId: String(r.adr_id), projectId: String(r.project_id), number: Number(r.number), title: String(r.title), status: r.status as AdrStatus, context: String(r.context ?? ''),
  options: json<AdrOption[]>(r.options) ?? [], decision: String(r.decision ?? ''), consequences: String(r.consequences ?? ''), supersedesAdrId: strOrNull(r.supersedes_adr_id),
  supersededByAdrId: strOrNull(r.superseded_by_adr_id), documentId: strOrNull(r.document_id), revision: Number(r.revision), contentHash: String(r.content_hash),
  pendingApprovalId: strOrNull(r.pending_approval_id), lastDecision: r.last_decision ? json<AdrView['lastDecision']>(r.last_decision) : null, source: r.source as AdrView['source'],
  workItemIds, createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), decidedBy: strOrNull(r.decided_by), decidedAt: optIsoOrNull(r.decided_at),
});
const toLink = (r: Row): ComponentLink => ({
  linkId: String(r.link_id), projectId: String(r.project_id), componentKey: String(r.component_key), repo: String(r.repo), paths: (r.paths as string[]) ?? [], owners: (r.owners as string[]) ?? [],
  source: String(r.source), updatedBy: String(r.updated_by), updatedAt: iso(r.updated_at),
});

const DOC_SELECT = `SELECT d.*, (SELECT count(*) FROM arch.diagrams g WHERE g.document_id = d.document_id AND g.version = d.current_version) AS diagram_count,
  (SELECT max(v.version) FROM arch.document_versions v WHERE v.document_id = d.document_id AND v.status = 'pending_approval') AS pending_version FROM arch.documents d`;
const VERSION_SELECT = `SELECT v.*, (SELECT count(*) FROM arch.diagrams g WHERE g.document_id = v.document_id AND g.version = v.version) AS diagram_count FROM arch.document_versions v`;

export interface ArchitectureDeps {
  db: Db; events: EventSink; inbox: InboxService; ai: ArchitectureAi; logger?: Pick<pino.Logger, 'warn'>;
  /** Change impact from the Knowledge Graph for approval packages; absent / no graph data ⇒ risk-tier heuristic. */
  impact?: ImpactPort;
  /** Memory revalidation trigger (MemoryService.SourceChanged) when an ADR is accepted / a document version is approved; best effort. */
  sources?: SourceChangeNotifier;
}

export class ArchitectureService {
  private stopped = false;
  constructor(private readonly d: ArchitectureDeps) {}
  /** Stops the deferred approval reconciliation (app shutdown); reads still reconcile lazily. */
  stop() { this.stopped = true; }

  private actor(c: ArchCaller) { return principalRef(c.principal); }
  private requireApprover(c: ArchCaller, what: string) {
    if (!hasRole(c, [...APPROVER_ROLES])) throw new PlatformError('PERMISSION_DENIED', `${what} requires role lead|approver|admin`, 'RBAC');
  }
  private emit(c: { tenantId: string }, tx: Tx, eventType: string, actor: string, projectId: string, payload: Record<string, unknown>, workItemId?: string | null) {
    return this.d.events.emit({ eventType, tenantId: c.tenantId, actor, projectId, payload, ...(workItemId ? { workItemId } : {}) }, { tenantId: c.tenantId, tx });
  }
  private async requireProject(tx: Tx, projectId: string) {
    if (!(await tx.query('SELECT 1 FROM core.projects WHERE project_id = $1', [projectId])).rows.length) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
  }
  private async requireWorkItem(tx: Tx, workItemId: string, projectId?: string): Promise<{ projectId: string; title: string; description: string; riskTier: string }> {
    const r = await tx.query<Row>('SELECT project_id, title, description, risk_tier FROM work.work_items WHERE work_item_id = $1', [workItemId]);
    const w = r.rows[0];
    if (!w) throw new PlatformError('NOT_FOUND', `work item ${workItemId} not found`);
    if (projectId && String(w.project_id) !== projectId) throw new PlatformError('BAD_INPUT', `work item ${workItemId} belongs to project ${String(w.project_id)}, not ${projectId}`, 'CROSS_PROJECT');
    return { projectId: String(w.project_id), title: String(w.title), description: String(w.description ?? ''), riskTier: String(w.risk_tier) };
  }
  private async lockDoc(tx: Tx, documentId: string): Promise<Row> {
    const r = await tx.query<Row>('SELECT * FROM arch.documents WHERE document_id = $1 FOR UPDATE', [documentId]);
    if (!r.rows[0]) throw new PlatformError('NOT_FOUND', `architecture document ${documentId} not found`);
    return r.rows[0];
  }

  // ================================================================== documents
  async listDocuments(c: ArchCaller, q: z.infer<typeof M.ListDocumentsInput>) {
    await this.reconcileProject(c.tenantId, q.projectId);
    const items = await this.d.db.withTenant(c.tenantId, async (tx) => {
      await this.requireProject(tx, q.projectId);
      return (await tx.query<Row>(`${DOC_SELECT} WHERE d.project_id = $1 ${q.includeArchived ? '' : `AND d.status = 'active'`} ORDER BY d.updated_at DESC, d.document_id`, [q.projectId])).rows.map(toDoc);
    });
    return { items, nextCursor: null as string | null };
  }

  async getDocument(c: ArchCaller, documentId: string, version?: number): Promise<DocumentDetail> {
    const projectId = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>('SELECT project_id FROM arch.documents WHERE document_id = $1', [documentId])).rows[0]?.project_id);
    if (!projectId) throw new PlatformError('NOT_FOUND', `architecture document ${documentId} not found`);
    await this.reconcileProject(c.tenantId, String(projectId));
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const doc = (await tx.query<Row>(`${DOC_SELECT} WHERE d.document_id = $1`, [documentId])).rows[0];
      if (!doc) throw new PlatformError('NOT_FOUND', `architecture document ${documentId} not found`);
      const versions = (await tx.query<Row>(`${VERSION_SELECT} WHERE v.document_id = $1 ORDER BY v.version DESC`, [documentId])).rows.map(toVersion);
      const want = version ?? (Number(doc.current_version) || Number(doc.latest_version));
      const v = versions.find((x) => x.version === want) ?? null;
      if (version !== undefined && !v) throw new PlatformError('NOT_FOUND', `version ${version} of ${documentId} not found`);
      const diagrams = v ? await this.diagramsOf(tx, documentId, v.version) : [];
      return { document: toDoc(doc), version: v, diagrams, versions };
    });
  }

  private async diagramsOf(tx: Tx, documentId: string, version: number) {
    return (await tx.query<Row>('SELECT * FROM arch.diagrams WHERE document_id = $1 AND version = $2 ORDER BY position, diagram_key', [documentId, version])).rows.map(toDiagram);
  }

  async createDocument(c: ArchCaller, input: z.infer<typeof M.CreateDocumentInput>, opts: { source?: VersionSummary['source']; generator?: string } = {}): Promise<DocumentDetail> {
    const diagrams = input.initial?.diagrams ? parseDiagrams(input.initial.diagrams) : null;
    const documentId = await this.d.db.withTenant(c.tenantId, async (tx) => {
      await this.requireProject(tx, input.projectId);
      const project = (await tx.query<Row>('SELECT default_risk_floor FROM core.projects WHERE project_id = $1', [input.projectId])).rows[0]!;
      if (input.workItemId) await this.requireWorkItem(tx, input.workItemId, input.projectId);
      const documentId = newArchId('doc');
      const tier = input.riskTier ?? String(project.default_risk_floor ?? 'T1');
      await tx.query(`INSERT INTO arch.documents (document_id, tenant_id, project_id, title, description, risk_tier, work_item_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [documentId, c.tenantId, input.projectId, input.title, input.description ?? '', tier, input.workItemId ?? null, this.actor(c)]);
      await this.emit(c, tx, 'architecture.document_created', this.actor(c), input.projectId, { documentId, title: input.title, riskTier: tier }, input.workItemId);
      if (diagrams) {
        await this.insertVersion(c, tx, documentId, { baseVersion: 0, summary: input.initial?.summary ?? '', message: input.initial?.message ?? 'initial version', diagrams, source: opts.source ?? 'manual', ...(opts.generator ? { generator: opts.generator } : {}), ...(input.workItemId ? { workItemId: input.workItemId } : {}) });
      }
      return documentId;
    });
    return this.getDocument(c, documentId);
  }

  async updateDocument(c: ArchCaller, documentId: string, input: z.infer<typeof M.UpdateDocumentInput>): Promise<DocumentSummary> {
    await this.d.db.withTenant(c.tenantId, async (tx) => {
      const doc = await this.lockDoc(tx, documentId);
      // lowering the risk tier (escaping the approval requirement) or archiving is a lead decision
      const lowering = input.riskTier !== undefined && input.riskTier < String(doc.risk_tier) && needsApproval(String(doc.risk_tier));
      if (lowering || input.status !== undefined) this.requireApprover(c, lowering ? 'lowering the risk tier of a T2+ architecture' : 'archiving / restoring a document');
      const next = { title: input.title ?? String(doc.title), description: input.description ?? String(doc.description), riskTier: input.riskTier ?? String(doc.risk_tier), status: input.status ?? String(doc.status) };
      await tx.query('UPDATE arch.documents SET title = $2, description = $3, risk_tier = $4, status = $5, updated_at = now() WHERE document_id = $1', [documentId, next.title, next.description, next.riskTier, next.status]);
      await this.emit(c, tx, 'architecture.document_updated', this.actor(c), String(doc.project_id), {
        documentId, changes: Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)), from: { title: doc.title, riskTier: doc.risk_tier, status: doc.status },
      });
    });
    return (await this.getDocument(c, documentId)).document;
  }

  // ================================================================== versions
  async saveVersion(c: ArchCaller, documentId: string, input: z.infer<typeof M.SaveVersionInput>, opts: { source?: VersionSummary['source']; generator?: string } = {}) {
    const diagrams = parseDiagrams(input.diagrams);
    const v = await this.d.db.withTenant(c.tenantId, async (tx) => {
      if (input.workItemId) {
        const doc = (await tx.query<Row>('SELECT project_id FROM arch.documents WHERE document_id = $1', [documentId])).rows[0];
        if (doc) await this.requireWorkItem(tx, input.workItemId, String(doc.project_id));
      }
      return this.insertVersion(c, tx, documentId, {
        baseVersion: input.baseVersion, summary: input.summary ?? '', message: input.message ?? '', diagrams, source: opts.source ?? 'manual',
        ...(opts.generator ? { generator: opts.generator } : {}), ...(input.workItemId ? { workItemId: input.workItemId } : {}),
      });
    });
    return { ...(await this.getDocument(c, documentId, v.version)), saved: v };
  }

  /**
   * Inserts version N+1 (immutable). Optimistic concurrency on `baseVersion` (= the latest version the editor saw).
   * T2+ → status pending_approval + Inbox approval (package pins the content hash); else it becomes current at once.
   */
  private async insertVersion(c: ArchCaller, tx: Tx, documentId: string, v: {
    baseVersion: number; summary: string; message: string; diagrams: NormalizedDiagram[]; source: VersionSummary['source']; generator?: string; workItemId?: string;
  }): Promise<{ version: number; status: VersionStatus; contentHash: string; approvalId: string | null; inboxItemId: string | null }> {
    const doc = await this.lockDoc(tx, documentId);
    if (doc.status !== 'active') throw new PlatformError('BAD_INPUT', `document ${documentId} is archived`, 'ARCHIVED');
    const latest = Number(doc.latest_version);
    if (v.baseVersion !== latest) throw new PlatformError('CONFLICT', `document ${documentId} is at version ${latest}, not ${v.baseVersion}; reload and re-apply your change`, 'STALE_BASE_VERSION');
    const pending = (await tx.query<Row>(`SELECT version FROM arch.document_versions WHERE document_id = $1 AND status = 'pending_approval'`, [documentId])).rows[0];
    if (pending) throw new PlatformError('BUSY', `version ${String(pending.version)} of ${documentId} is awaiting approval in the Inbox`, 'PENDING_APPROVAL');
    const contentHash = versionContentHash(v.summary, v.diagrams);
    const current = Number(doc.current_version);
    let currentDiagrams: DiagramView[] = [];
    if (current) {
      const cur = (await tx.query<Row>('SELECT content_hash, summary FROM arch.document_versions WHERE document_id = $1 AND version = $2', [documentId, current])).rows[0]!;
      if (String(cur.content_hash) === contentHash) throw new PlatformError('BAD_INPUT', `no changes: identical to the current version ${current}`, 'NO_CHANGES');
      currentDiagrams = await this.diagramsOf(tx, documentId, current);
    }
    const version = latest + 1;
    const projectId = String(doc.project_id);
    const tier = String(doc.risk_tier);
    const approval = needsApproval(tier);
    const status: VersionStatus = approval ? 'pending_approval' : 'current';
    await tx.query(`INSERT INTO arch.document_versions (tenant_id, document_id, version, parent_version, content_hash, summary, message, source, generator, work_item_id, status, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [c.tenantId, documentId, version, current || null, contentHash, v.summary, v.message, v.source, v.generator ?? null, v.workItemId ?? null, status, this.actor(c)]);
    let pos = 0;
    for (const d of v.diagrams) {
      await tx.query(`INSERT INTO arch.diagrams (tenant_id, document_id, version, diagram_key, kind, title, model, mermaid, model_hash, sources, position) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [c.tenantId, documentId, version, d.key, d.kind, d.title, JSON.stringify(d.model), renderMermaid(d.kind, d.model), d.modelHash, d.sources, pos++]);
    }
    const diff = diffVersions({ version: current, summary: '', diagrams: currentDiagrams }, { version, summary: v.summary, diagrams: v.diagrams });
    await tx.query('UPDATE arch.documents SET latest_version = $2, updated_at = now() WHERE document_id = $1', [documentId, version]);
    await this.emit(c, tx, 'architecture.version_saved', this.actor(c), projectId, {
      documentId, version, parentVersion: current || null, contentHash, status, source: v.source, generator: v.generator ?? null, diagrams: v.diagrams.length, totals: diff.totals,
    }, v.workItemId);
    if (!approval) {
      await this.promote(c, tx, documentId, projectId, version, current, this.actor(c), null);
      return { version, status, contentHash, approvalId: null, inboxItemId: null };
    }
    const touched = diff.diagrams.flatMap((g) => [...g.diff.nodes.added, ...g.diff.nodes.removed].map((n) => n.id).concat(g.diff.nodes.changed.map((x) => x.id)));
    const heuristic = tier === 'T2' ? 'low' as const : tier === 'T3' ? 'medium' as const : 'high' as const;
    const graph = await this.graphImpact(c.tenantId, { projectId, componentKeys: [...new Set(touched)], ...(v.workItemId ? { workItemIds: [v.workItemId] } : {}) }, tx);
    const pi = packageImpact(graph, heuristic);
    const pkg: ApprovalPackage = {
      action: `architecture:version:${documentId}@${version}`, sideEffectClass: tier === 'T4' ? 'SE3' : 'SE2',
      impact: {
        summary: `Architecture "${String(doc.title)}" v${version}${current ? ` (vs v${current})` : ''}: diagrams +${diff.totals.diagrams.added}/-${diff.totals.diagrams.removed}/~${diff.totals.diagrams.changed}, nodes +${diff.totals.nodes.added}/-${diff.totals.nodes.removed}/~${diff.totals.nodes.changed}, edges +${diff.totals.edges.added}/-${diff.totals.edges.removed}/~${diff.totals.edges.changed}`,
        affectedComponents: [...new Set(touched)].slice(0, 50), blastRadius: pi.blastRadius, basis: pi.basis,
        ...(pi.basis === 'graph' ? { affectedServices: pi.affectedServices ?? [], affectedWorkItems: pi.affectedWorkItems ?? [], affectedTests: pi.affectedTests ?? [] } : {}),
      },
      evidenceIds: [], risk: { tier: tier as 'T2', notes: `T2+ architecture change (${v.source}${v.generator ? ` · ${v.generator}` : ''})` },
      ...(tier === 'T4' ? { twoPersonRule: true } : {}),
      details: { kind: 'architecture_version', documentId, projectId, version, baseVersion: current || null, contentHash, message: v.message, workItemId: v.workItemId ?? null, impactAnalysis: reportDigest(graph) },
    };
    const { item, approval: ap } = await this.d.inbox.requestApproval(c.tenantId, { requestedBy: this.actor(c), projectId, title: `Approve architecture change: ${String(doc.title)} v${version}`, package: pkg }, { tenantId: c.tenantId, tx });
    await tx.query('UPDATE arch.document_versions SET approval_id = $3 WHERE document_id = $1 AND version = $2', [documentId, version, ap.approvalId]);
    await this.emit(c, tx, 'architecture.version_approval_requested', this.actor(c), projectId, { documentId, version, approvalId: ap.approvalId, inboxItemId: item.itemId, contentHash, riskTier: tier }, v.workItemId);
    return { version, status, contentHash, approvalId: ap.approvalId, inboxItemId: item.itemId };
  }

  /** Graph impact for an approval package (inside the caller's transaction for the link lookup); failures ⇒ null (heuristic). */
  private async graphImpact(tenantId: string, target: ImpactTarget, tx: Tx): Promise<ImpactReport | null> {
    if (!this.d.impact) return null;
    try { return await this.d.impact.analyze(tenantId, target, { tx }); } catch (e) {
      this.d.logger?.warn({ tenantId, err: e instanceof Error ? e.message : String(e) }, 'architecture impact analysis failed (risk-tier heuristic used)');
      return null;
    }
  }

  private async promote(c: { tenantId: string }, tx: Tx, documentId: string, projectId: string, version: number, previous: number, by: string, approvalId: string | null) {
    if (previous) await tx.query(`UPDATE arch.document_versions SET status = 'superseded' WHERE document_id = $1 AND version = $2 AND status = 'current'`, [documentId, previous]);
    await tx.query(`UPDATE arch.document_versions SET status = 'current', decided_by = $3, decided_at = now() WHERE document_id = $1 AND version = $2`, [documentId, version, by]);
    await tx.query('UPDATE arch.documents SET current_version = $2, updated_at = now() WHERE document_id = $1', [documentId, version]);
    await this.emit(c, tx, 'architecture.version_current', by, projectId, { documentId, version, previousVersion: previous || null, approvalId });
  }

  async listVersions(c: ArchCaller, documentId: string) { return { items: (await this.getDocument(c, documentId)).versions, nextCursor: null as string | null }; }

  async diff(c: ArchCaller, documentId: string, from: number, to: number): Promise<VersionDiff> {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const load = async (version: number) => {
        const r = (await tx.query<Row>('SELECT summary FROM arch.document_versions WHERE document_id = $1 AND version = $2', [documentId, version])).rows[0];
        if (!r) throw new PlatformError('NOT_FOUND', `version ${version} of ${documentId} not found`);
        return { version, summary: String(r.summary ?? ''), diagrams: await this.diagramsOf(tx, documentId, version) };
      };
      return diffVersions(await load(from), await load(to));
    });
  }

  // ================================================================== ADRs
  private async adrWorkItems(tx: Tx, adrIds: string[]) {
    const m = new Map<string, string[]>();
    if (!adrIds.length) return m;
    for (const r of (await tx.query<Row>('SELECT adr_id, work_item_id FROM arch.adr_work_items WHERE adr_id = ANY($1) ORDER BY work_item_id', [adrIds])).rows) {
      const k = String(r.adr_id); m.set(k, [...(m.get(k) ?? []), String(r.work_item_id)]);
    }
    return m;
  }
  private async lockAdr(tx: Tx, adrId: string): Promise<Row> {
    const r = await tx.query<Row>('SELECT * FROM arch.adrs WHERE adr_id = $1 FOR UPDATE', [adrId]);
    if (!r.rows[0]) throw new PlatformError('NOT_FOUND', `ADR ${adrId} not found`);
    return r.rows[0];
  }
  private async adrView(tx: Tx, adrId: string) {
    const r = (await tx.query<Row>('SELECT * FROM arch.adrs WHERE adr_id = $1', [adrId])).rows[0];
    if (!r) throw new PlatformError('NOT_FOUND', `ADR ${adrId} not found`);
    return toAdr(r, (await this.adrWorkItems(tx, [adrId])).get(adrId) ?? []);
  }

  async listAdrs(c: ArchCaller, q: z.infer<typeof M.ListAdrsInput>) {
    await this.reconcileProject(c.tenantId, q.projectId);
    const items = await this.d.db.withTenant(c.tenantId, async (tx) => {
      await this.requireProject(tx, q.projectId);
      const params: unknown[] = [q.projectId];
      let where = 'a.project_id = $1';
      if (q.status) { params.push(q.status); where += ` AND a.status = $${params.length}`; }
      if (q.workItemId) { params.push(q.workItemId); where += ` AND EXISTS (SELECT 1 FROM arch.adr_work_items w WHERE w.adr_id = a.adr_id AND w.work_item_id = $${params.length})`; }
      const rows = (await tx.query<Row>(`SELECT a.* FROM arch.adrs a WHERE ${where} ORDER BY a.number DESC`, params)).rows;
      const wis = await this.adrWorkItems(tx, rows.map((r) => String(r.adr_id)));
      return rows.map((r) => toAdr(r, wis.get(String(r.adr_id)) ?? []));
    });
    return { items, nextCursor: null as string | null };
  }

  async getAdr(c: ArchCaller, adrId: string) {
    const projectId = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>('SELECT project_id FROM arch.adrs WHERE adr_id = $1', [adrId])).rows[0]?.project_id);
    if (!projectId) throw new PlatformError('NOT_FOUND', `ADR ${adrId} not found`);
    await this.reconcileProject(c.tenantId, String(projectId));
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const adr = await this.adrView(tx, adrId);
      const related = (await tx.query<Row>('SELECT adr_id, number, title, status FROM arch.adrs WHERE adr_id = ANY($1)', [[adr.supersedesAdrId, adr.supersededByAdrId].filter(Boolean)])).rows
        .map((r) => ({ adrId: String(r.adr_id), number: Number(r.number), title: String(r.title), status: r.status as AdrStatus }));
      return { ...adr, related };
    });
  }

  async createAdr(c: ArchCaller, input: z.infer<typeof M.CreateAdrInput>, opts: { source?: 'manual' | 'agent' } = {}, outer?: Tx): Promise<AdrView> {
    const run = async (tx: Tx) => {
      await this.requireProject(tx, input.projectId);
      if (input.supersedesAdrId) {
        const s = (await tx.query<Row>('SELECT project_id, status FROM arch.adrs WHERE adr_id = $1', [input.supersedesAdrId])).rows[0];
        if (!s) throw new PlatformError('NOT_FOUND', `superseded ADR ${input.supersedesAdrId} not found`);
        if (String(s.project_id) !== input.projectId) throw new PlatformError('BAD_INPUT', 'an ADR can only supersede an ADR of the same project', 'CROSS_PROJECT');
        if (s.status !== 'accepted') throw new PlatformError('BAD_INPUT', `only an accepted ADR can be superseded (${input.supersedesAdrId} is ${String(s.status)})`, 'INVALID_STATE');
      }
      if (input.documentId) {
        const d = (await tx.query<Row>('SELECT project_id FROM arch.documents WHERE document_id = $1', [input.documentId])).rows[0];
        if (!d || String(d.project_id) !== input.projectId) throw new PlatformError('BAD_INPUT', `document ${input.documentId} is not in project ${input.projectId}`, 'CROSS_PROJECT');
      }
      for (const wi of input.workItemIds) await this.requireWorkItem(tx, wi, input.projectId);
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`arch.adr:${c.tenantId}:${input.projectId}`]);
      const number = Number((await tx.query<Row>('SELECT coalesce(max(number), 0) + 1 AS n FROM arch.adrs WHERE project_id = $1', [input.projectId])).rows[0]!.n);
      const adrId = newArchId('adr');
      const body = { title: input.title, context: input.context, options: input.options, decision: input.decision, consequences: input.consequences, supersedesAdrId: input.supersedesAdrId ?? null };
      await tx.query(`INSERT INTO arch.adrs (adr_id, tenant_id, project_id, number, title, context, options, decision, consequences, supersedes_adr_id, document_id, content_hash, source, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [adrId, c.tenantId, input.projectId, number, input.title, input.context, JSON.stringify(input.options), input.decision, input.consequences, input.supersedesAdrId ?? null, input.documentId ?? null, adrContentHash(body), opts.source ?? 'manual', this.actor(c)]);
      for (const wi of [...new Set(input.workItemIds)]) await tx.query('INSERT INTO arch.adr_work_items (tenant_id, adr_id, work_item_id, linked_by) VALUES ($1,$2,$3,$4)', [c.tenantId, adrId, wi, this.actor(c)]);
      await this.emit(c, tx, 'architecture.adr_created', this.actor(c), input.projectId, { adrId, number, title: input.title, supersedesAdrId: input.supersedesAdrId ?? null, source: opts.source ?? 'manual', workItemIds: input.workItemIds });
      return this.adrView(tx, adrId);
    };
    return outer ? run(outer) : this.d.db.withTenant(c.tenantId, run);
  }

  async updateAdr(c: ArchCaller, adrId: string, input: z.infer<typeof M.UpdateAdrInput>): Promise<AdrView> {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const a = await this.lockAdr(tx, adrId);
      if (a.status !== 'proposed') throw new PlatformError('BAD_INPUT', `ADR ${adrId} is ${String(a.status)}; only proposed ADRs can be edited (supersede it with a new ADR instead)`, 'INVALID_STATE');
      if (a.pending_approval_id) throw new PlatformError('BUSY', `ADR ${adrId} is awaiting acceptance in the Inbox`, 'PENDING_APPROVAL');
      if (Number(a.revision) !== input.revision) throw new PlatformError('CONFLICT', `ADR ${adrId} is at revision ${String(a.revision)}, not ${input.revision}`, 'STALE_REVISION');
      const supersedes = input.supersedesAdrId === undefined ? strOrNull(a.supersedes_adr_id) : input.supersedesAdrId;
      if (supersedes && supersedes !== a.supersedes_adr_id) {
        if (supersedes === adrId) throw new PlatformError('BAD_INPUT', 'an ADR cannot supersede itself');
        const s = (await tx.query<Row>('SELECT project_id, status FROM arch.adrs WHERE adr_id = $1', [supersedes])).rows[0];
        if (!s || String(s.project_id) !== String(a.project_id) || s.status !== 'accepted') throw new PlatformError('BAD_INPUT', `${supersedes} is not an accepted ADR of this project`, 'INVALID_STATE');
      }
      const body = {
        title: input.title ?? String(a.title), context: input.context ?? String(a.context), options: input.options ?? json<AdrOption[]>(a.options), decision: input.decision ?? String(a.decision),
        consequences: input.consequences ?? String(a.consequences), supersedesAdrId: supersedes,
      };
      const hash = adrContentHash(body);
      if (hash === String(a.content_hash)) return this.adrView(tx, adrId);
      await tx.query(`UPDATE arch.adrs SET title = $2, context = $3, options = $4, decision = $5, consequences = $6, supersedes_adr_id = $7, content_hash = $8, revision = revision + 1, updated_at = now() WHERE adr_id = $1`,
        [adrId, body.title, body.context, JSON.stringify(body.options), body.decision, body.consequences, body.supersedesAdrId, hash]);
      await this.emit(c, tx, 'architecture.adr_updated', this.actor(c), String(a.project_id), { adrId, revision: Number(a.revision) + 1, contentHash: hash, fields: Object.keys(input).filter((k) => k !== 'revision') });
      return this.adrView(tx, adrId);
    });
  }

  /** request_acceptance → Inbox approval (lead/approver/admin request; a DIFFERENT approver decides). deprecate → direct (lead/approver/admin). */
  async transitionAdr(c: ArchCaller, adrId: string, input: z.infer<typeof M.AdrTransitionInput>) {
    this.requireApprover(c, input.action === 'deprecate' ? 'deprecating an ADR' : 'requesting ADR acceptance');
    await this.reconcileAdr(c.tenantId, adrId);
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const a = await this.lockAdr(tx, adrId);
      const projectId = String(a.project_id);
      if (input.action === 'request_acceptance') {
        if (a.status !== 'proposed') throw new PlatformError('BAD_INPUT', `ADR ${adrId} is ${String(a.status)}; only proposed ADRs can be accepted`, 'INVALID_STATE');
        if (a.pending_approval_id) throw new PlatformError('BUSY', `ADR ${adrId} already awaits acceptance (approval ${String(a.pending_approval_id)})`, 'PENDING_APPROVAL');
        if (!String(a.decision).trim()) throw new PlatformError('BAD_INPUT', 'an ADR needs a decision before it can be accepted', 'INCOMPLETE');
        const wis = (await this.adrWorkItems(tx, [adrId])).get(adrId) ?? [];
        const adrGraph = wis.length ? await this.graphImpact(c.tenantId, { projectId, workItemIds: wis }, tx) : null;
        const adrPi = packageImpact(adrGraph, a.supersedes_adr_id ? 'medium' : 'low');
        const pkg: ApprovalPackage = {
          action: `adr:accept:${adrId}`, sideEffectClass: 'SE1',
          impact: {
            summary: `Accept ADR-${String(a.number)}: ${String(a.title)}${a.supersedes_adr_id ? ` (supersedes ${String(a.supersedes_adr_id)})` : ''}`,
            affectedComponents: adrPi.graphComponents ?? [], blastRadius: adrPi.blastRadius, basis: adrPi.basis,
            ...(adrPi.basis === 'graph' ? { affectedServices: adrPi.affectedServices ?? [], affectedWorkItems: adrPi.affectedWorkItems ?? [], affectedTests: adrPi.affectedTests ?? [] } : {}),
          },
          evidenceIds: [],
          details: { kind: 'adr_acceptance', adrId, projectId, number: Number(a.number), revision: Number(a.revision), contentHash: String(a.content_hash), supersedesAdrId: strOrNull(a.supersedes_adr_id), workItemIds: wis, reason: input.reason ?? null },
        };
        const { item, approval } = await this.d.inbox.requestApproval(c.tenantId, { requestedBy: this.actor(c), projectId, title: `Accept ADR-${String(a.number)}: ${String(a.title)}`.slice(0, 300), package: pkg }, { tenantId: c.tenantId, tx });
        await tx.query('UPDATE arch.adrs SET pending_approval_id = $2, updated_at = now() WHERE adr_id = $1', [adrId, approval.approvalId]);
        await this.emit(c, tx, 'architecture.adr_acceptance_requested', this.actor(c), projectId, { adrId, approvalId: approval.approvalId, inboxItemId: item.itemId, contentHash: String(a.content_hash) });
        return { adr: await this.adrView(tx, adrId), approvalId: approval.approvalId, inboxItemId: item.itemId };
      }
      if (a.status !== 'proposed' && a.status !== 'accepted') throw new PlatformError('BAD_INPUT', `ADR ${adrId} is ${String(a.status)} and cannot be deprecated`, 'INVALID_STATE');
      if (a.pending_approval_id) {
        const item = (await this.d.inbox.list(c.tenantId, { kind: 'approval', status: 'open' })).find((i) => i.approvalId === a.pending_approval_id);
        if (item) await this.d.inbox.cancel(c.tenantId, item.itemId, this.actor(c), `ADR ${adrId} deprecated`, { tenantId: c.tenantId, tx });
      }
      await tx.query(`UPDATE arch.adrs SET status = 'deprecated', pending_approval_id = NULL, decided_by = $2, decided_at = now(), updated_at = now(), last_decision = $3 WHERE adr_id = $1`,
        [adrId, this.actor(c), JSON.stringify({ decision: 'deprecated', by: this.actor(c), at: new Date().toISOString(), rationale: input.reason ?? null })]);
      await this.emit(c, tx, 'architecture.adr_deprecated', this.actor(c), projectId, { adrId, from: String(a.status), reason: input.reason ?? null });
      return { adr: await this.adrView(tx, adrId), approvalId: null, inboxItemId: null };
    });
  }

  async linkAdrWorkItem(c: ArchCaller, adrId: string, workItemId: string, link: boolean): Promise<AdrView> {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const a = await this.lockAdr(tx, adrId);
      if (link) {
        await this.requireWorkItem(tx, workItemId, String(a.project_id));
        const r = await tx.query('INSERT INTO arch.adr_work_items (tenant_id, adr_id, work_item_id, linked_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [c.tenantId, adrId, workItemId, this.actor(c)]);
        if (r.rowCount) await this.emit(c, tx, 'architecture.adr_work_item_linked', this.actor(c), String(a.project_id), { adrId, workItemId }, workItemId);
      } else {
        const r = await tx.query('DELETE FROM arch.adr_work_items WHERE adr_id = $1 AND work_item_id = $2', [adrId, workItemId]);
        if (!r.rowCount) throw new PlatformError('NOT_FOUND', `ADR ${adrId} is not linked to ${workItemId}`);
        await this.emit(c, tx, 'architecture.adr_work_item_unlinked', this.actor(c), String(a.project_id), { adrId, workItemId }, workItemId);
      }
      return this.adrView(tx, adrId);
    });
  }

  // ================================================================== approvals → state (Inbox decisions)
  /** Applies decided Inbox approvals to pending ADRs / versions of a project. Idempotent; safe to call on every read. */
  async reconcileProject(tenantId: string, projectId: string): Promise<number> {
    const pending = await this.d.db.withTenant(tenantId, async (tx) => ({
      adrs: (await tx.query<Row>('SELECT adr_id FROM arch.adrs WHERE project_id = $1 AND pending_approval_id IS NOT NULL', [projectId])).rows.map((r) => String(r.adr_id)),
      versions: (await tx.query<Row>(`SELECT v.document_id, v.version FROM arch.document_versions v JOIN arch.documents d ON d.document_id = v.document_id
        WHERE d.project_id = $1 AND v.status = 'pending_approval' AND v.approval_id IS NOT NULL`, [projectId])).rows.map((r) => ({ documentId: String(r.document_id), version: Number(r.version) })),
    }));
    let n = 0;
    for (const a of pending.adrs) n += (await this.reconcileAdr(tenantId, a)) ? 1 : 0;
    for (const v of pending.versions) n += (await this.reconcileVersion(tenantId, v.documentId, v.version)) ? 1 : 0;
    return n;
  }

  /** Reconciles whatever pending ADR / version an approval belongs to (called from the `approval.decided` subscription). */
  async reconcileApproval(tenantId: string, approvalId: string): Promise<boolean> {
    const target = await this.d.db.withTenant(tenantId, async (tx) => ({
      adr: (await tx.query<Row>('SELECT adr_id FROM arch.adrs WHERE pending_approval_id = $1', [approvalId])).rows[0]?.adr_id,
      version: (await tx.query<Row>(`SELECT document_id, version FROM arch.document_versions WHERE approval_id = $1 AND status = 'pending_approval'`, [approvalId])).rows[0],
    }));
    if (target.adr) return this.reconcileAdr(tenantId, String(target.adr));
    if (target.version) return this.reconcileVersion(tenantId, String(target.version.document_id), Number(target.version.version));
    return false;
  }

  async reconcileAdr(tenantId: string, adrId: string): Promise<boolean> {
    const changes: SourceChange[] = [];
    const done = await this.d.db.withTenant(tenantId, async (tx) => {
      const a = (await tx.query<Row>('SELECT * FROM arch.adrs WHERE adr_id = $1 FOR UPDATE', [adrId])).rows[0];
      if (!a?.pending_approval_id) return false;
      const ap = await this.d.inbox.getApproval(tenantId, String(a.pending_approval_id), { tenantId, tx });
      if (!ap?.decision) return false;
      const by = ap.secondApprover ?? ap.approver ?? 'system:inbox';
      const decision = { decision: ap.decision, by: ap.decision === 'expired' ? null : by, at: ap.decidedAt ?? new Date().toISOString(), rationale: ap.rationale ?? null, approvalId: ap.approvalId };
      const pinned = (ap.package.details as { contentHash?: string } | undefined)?.contentHash;
      const projectId = String(a.project_id);
      if (ap.decision === 'approved' && pinned === String(a.content_hash) && a.status === 'proposed') {
        await tx.query(`UPDATE arch.adrs SET status = 'accepted', pending_approval_id = NULL, decided_by = $2, decided_at = $3, last_decision = $4, updated_at = now() WHERE adr_id = $1`,
          [adrId, by, decision.at, JSON.stringify(decision)]);
        await this.emit({ tenantId }, tx, 'architecture.adr_accepted', by, projectId, { adrId, approvalId: ap.approvalId, contentHash: pinned, number: Number(a.number) });
        changes.push({ tenantId, projectId, kind: 'adr', ref: adrId, reason: `ADR-${Number(a.number)} accepted` }, { tenantId, projectId, kind: 'adr', ref: `ADR-${Number(a.number)}`, reason: `ADR ${adrId} accepted` });
        if (a.supersedes_adr_id) {
          const old = (await tx.query<Row>(`UPDATE arch.adrs SET status = 'superseded', superseded_by_adr_id = $2, updated_at = now() WHERE adr_id = $1 AND status = 'accepted' RETURNING adr_id`, [a.supersedes_adr_id, adrId])).rows[0];
          if (old) {
            await this.emit({ tenantId }, tx, 'architecture.adr_superseded', by, projectId, { adrId: String(a.supersedes_adr_id), supersededBy: adrId });
            changes.push({ tenantId, projectId, kind: 'adr', ref: String(a.supersedes_adr_id), reason: `superseded by ${adrId}` });
          }
        }
      } else {
        // rejected / expired / package no longer matches → stays proposed; the decision is kept for the record
        await tx.query('UPDATE arch.adrs SET pending_approval_id = NULL, last_decision = $2, updated_at = now() WHERE adr_id = $1', [adrId, JSON.stringify(decision)]);
        await this.emit({ tenantId }, tx, 'architecture.adr_acceptance_declined', decision.by ?? 'system:inbox', projectId, { adrId, approvalId: ap.approvalId, decision: ap.decision, hashMismatch: ap.decision === 'approved' });
      }
      return true;
    });
    this.d.sources?.notify(changes); // after commit; best effort, non-blocking
    return done;
  }

  async reconcileVersion(tenantId: string, documentId: string, version: number): Promise<boolean> {
    const changes: SourceChange[] = [];
    const done = await this.d.db.withTenant(tenantId, async (tx) => {
      const doc = (await tx.query<Row>('SELECT * FROM arch.documents WHERE document_id = $1 FOR UPDATE', [documentId])).rows[0];
      const v = (await tx.query<Row>('SELECT * FROM arch.document_versions WHERE document_id = $1 AND version = $2', [documentId, version])).rows[0];
      if (!doc || !v || v.status !== 'pending_approval' || !v.approval_id) return false;
      const ap = await this.d.inbox.getApproval(tenantId, String(v.approval_id), { tenantId, tx });
      if (!ap?.decision) return false;
      const by = ap.secondApprover ?? ap.approver ?? 'system:inbox';
      const pinned = (ap.package.details as { contentHash?: string } | undefined)?.contentHash;
      if (ap.decision === 'approved' && pinned === String(v.content_hash)) {
        await this.promote({ tenantId }, tx, documentId, String(doc.project_id), version, Number(doc.current_version), by, ap.approvalId);
        // an approved architecture document version is a new authoritative design source (kind `spec`)
        const projectId = String(doc.project_id);
        changes.push({ tenantId, projectId, kind: 'spec', ref: documentId, reason: `architecture document v${version} approved` }, { tenantId, projectId, kind: 'spec', ref: `${documentId}@${version}`, reason: 'architecture document version approved' });
        if (Number(doc.current_version)) changes.push({ tenantId, projectId, kind: 'spec', ref: `${documentId}@${Number(doc.current_version)}`, reason: `superseded by v${version}` });
      } else {
        await tx.query(`UPDATE arch.document_versions SET status = 'rejected', decided_by = $3, decided_at = now() WHERE document_id = $1 AND version = $2`, [documentId, version, ap.decision === 'expired' ? 'system:inbox-sla' : by]);
        await this.emit({ tenantId }, tx, 'architecture.version_rejected', ap.decision === 'expired' ? 'system:inbox-sla' : by, String(doc.project_id), { documentId, version, approvalId: ap.approvalId, decision: ap.decision, rationale: ap.rationale ?? null });
      }
      return true;
    });
    this.d.sources?.notify(changes); // after commit; best effort, non-blocking
    return done;
  }

  // ================================================================== component → code links
  async listLinks(c: ArchCaller, q: z.infer<typeof M.ListLinksInput>) {
    const items = await this.d.db.withTenant(c.tenantId, async (tx) => {
      await this.requireProject(tx, q.projectId);
      const rows = q.componentKey
        ? await tx.query<Row>('SELECT * FROM arch.component_links WHERE project_id = $1 AND component_key = $2 ORDER BY repo', [q.projectId, q.componentKey])
        : await tx.query<Row>('SELECT * FROM arch.component_links WHERE project_id = $1 ORDER BY component_key, repo', [q.projectId]);
      return rows.rows.map(toLink);
    });
    return { items, nextCursor: null as string | null };
  }

  async upsertLink(c: ArchCaller, input: z.infer<typeof M.ComponentLinkInput>, source = 'manual', outer?: Tx): Promise<ComponentLink> {
    const run = async (tx: Tx) => {
      await this.requireProject(tx, input.projectId);
      const paths = [...new Set(input.paths)].sort(); const owners = [...new Set(input.owners)].sort();
      if (paths.some((p) => p.includes('..') || p.startsWith('/') || /^[A-Za-z]:/.test(p))) throw new PlatformError('BAD_INPUT', 'paths must be repository-relative (no "..", no absolute paths)', 'INVALID_PATH');
      const r = (await tx.query<Row>(`INSERT INTO arch.component_links (link_id, tenant_id, project_id, component_key, repo, paths, owners, source, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (tenant_id, project_id, component_key, repo) DO UPDATE SET paths = EXCLUDED.paths, owners = EXCLUDED.owners, source = EXCLUDED.source, updated_by = EXCLUDED.updated_by, updated_at = now()
        RETURNING *`, [newArchId('cl'), c.tenantId, input.projectId, input.componentKey, input.repo, paths, owners, source, this.actor(c)])).rows[0]!;
      await this.emit(c, tx, 'architecture.component_linked', this.actor(c), input.projectId, { linkId: String(r.link_id), componentKey: input.componentKey, repo: input.repo, paths: paths.length, owners, source });
      return toLink(r);
    };
    return outer ? run(outer) : this.d.db.withTenant(c.tenantId, run);
  }

  async deleteLink(c: ArchCaller, linkId: string) {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const r = (await tx.query<Row>('DELETE FROM arch.component_links WHERE link_id = $1 RETURNING project_id, component_key, repo', [linkId])).rows[0];
      if (!r) throw new PlatformError('NOT_FOUND', `component link ${linkId} not found`);
      await this.emit(c, tx, 'architecture.component_unlinked', this.actor(c), String(r.project_id), { linkId, componentKey: String(r.component_key), repo: String(r.repo) });
      return { linkId, deleted: true };
    });
  }

  // ================================================================== Architect Agent
  /** Deterministic extraction from a configured repository (ERD / API / containers) → new document or new version. */
  async generateFromRepo(c: ArchCaller, input: z.infer<typeof M.GenerateFromRepoInput>) {
    await this.d.db.withTenant(c.tenantId, async (tx) => {
      await this.requireProject(tx, input.projectId);
      if (input.documentId) {
        const d = (await tx.query<Row>('SELECT project_id FROM arch.documents WHERE document_id = $1', [input.documentId])).rows[0];
        if (!d) throw new PlatformError('NOT_FOUND', `architecture document ${input.documentId} not found`);
        if (String(d.project_id) !== input.projectId) throw new PlatformError('BAD_INPUT', `document ${input.documentId} is not in project ${input.projectId}`, 'CROSS_PROJECT');
      }
    });
    const draft = await this.d.ai.generateFromRepo({ scope: { tenantId: c.tenantId, projectId: input.projectId, principal: this.actor(c) }, repo: input.repo, kinds: input.kinds, useKnowledgeGraph: input.useKnowledgeGraph });
    if (!draft.diagrams.length) throw new PlatformError('BAD_INPUT', `the architect agent produced no diagrams for ${input.repo}${draft.warnings.length ? `: ${draft.warnings.join('; ')}` : ''}`, 'EMPTY_DRAFT');
    const result = await this.applyDraft(c, draft, {
      projectId: input.projectId, ...(input.documentId ? { documentId: input.documentId } : {}), title: input.title ?? `${input.repo} — generated architecture`,
      message: `generated from repository ${input.repo} (${draft.generator || 'architect'}${draft.sourceDigest ? ` · ${draft.sourceDigest.slice(0, 12)}` : ''})`, source: 'repo',
    });
    return { ...result, warnings: draft.warnings, generator: draft.generator, sourceDigest: draft.sourceDigest };
  }

  /** LLM-backed drafting (C4 / sequence / ADRs) from a work item and its latest spec. Model output is data, validated twice (AI + here). */
  async draftFromWorkItem(c: ArchCaller, input: z.infer<typeof M.DraftFromWorkItemInput>) {
    const ctx = await this.d.db.withTenant(c.tenantId, async (tx) => {
      const wi = await this.requireWorkItem(tx, input.workItemId);
      if (input.documentId) {
        const d = (await tx.query<Row>('SELECT project_id FROM arch.documents WHERE document_id = $1', [input.documentId])).rows[0];
        if (!d || String(d.project_id) !== wi.projectId) throw new PlatformError('BAD_INPUT', `document ${input.documentId} is not in project ${wi.projectId}`, 'CROSS_PROJECT');
      }
      const spec = (await tx.query<Row>(`SELECT sv.body FROM work.specs s JOIN work.spec_versions sv ON sv.spec_id = s.spec_id AND sv.version = s.current_version WHERE s.work_item_id = $1`, [input.workItemId])).rows[0];
      // context: containers + tables known from the project's current architecture (names only)
      const nodes = (await tx.query<Row>(`SELECT g.kind, g.model FROM arch.diagrams g JOIN arch.documents d ON d.document_id = g.document_id AND g.version = d.current_version
        WHERE d.project_id = $1 AND d.status = 'active' AND g.kind IN ('c4_container','erd')`, [wi.projectId])).rows;
      const containers = new Set<string>(); const tables = new Set<string>();
      for (const n of nodes) for (const x of json<DiagramModel>(n.model).nodes ?? []) (n.kind === 'erd' ? tables : containers).add(x.label);
      return { wi, spec: spec ? json<Record<string, unknown>>(spec.body) : null, context: { containers: [...containers].sort().slice(0, 100), tables: [...tables].sort().slice(0, 200) } };
    });
    const specText = [
      `# ${ctx.wi.title}`, ctx.wi.description,
      ctx.spec ? `## Goal\n${String(ctx.spec.goal ?? '')}` : '',
      ctx.spec && Array.isArray(ctx.spec.acceptanceCriteria) ? `## Acceptance criteria\n${(ctx.spec.acceptanceCriteria as Array<{ acId?: string; statement?: string }>).map((a) => `- ${a.acId ?? ''}: ${a.statement ?? ''}`).join('\n')}` : '',
      ctx.spec && Array.isArray(ctx.spec.rules) && ctx.spec.rules.length ? `## Rules\n${(ctx.spec.rules as string[]).map((r) => `- ${r}`).join('\n')}` : '',
    ].filter(Boolean).join('\n\n').slice(0, 60_000);
    const draft = await this.d.ai.draftFromSpec({
      scope: { tenantId: c.tenantId, projectId: ctx.wi.projectId, principal: this.actor(c) }, title: ctx.wi.title, specText, workItemId: input.workItemId, kinds: input.kinds, includeAdrs: input.includeAdrs, context: ctx.context,
    });
    const result = draft.diagrams.length ? await this.applyDraft(c, draft, {
      projectId: ctx.wi.projectId, ...(input.documentId ? { documentId: input.documentId } : {}), title: `${ctx.wi.title} — design`, message: `drafted from work item ${input.workItemId} (${draft.generator || 'architect'})`,
      source: 'agent', workItemId: input.workItemId,
    }) : null;
    const adrs: AdrView[] = [];
    if (input.includeAdrs && draft.adrs.length) {
      await this.d.db.withTenant(c.tenantId, async (tx) => {
        for (const a of draft.adrs.slice(0, 10)) {
          adrs.push(await this.createAdr(c, {
            projectId: ctx.wi.projectId, title: a.title.slice(0, 300) || 'Untitled decision', context: a.context.slice(0, 20_000), decision: a.decision.slice(0, 20_000), consequences: a.consequences.slice(0, 20_000),
            options: a.options.slice(0, 20).map((o) => ({ title: o.title.slice(0, 300) || 'Option', pros: o.pros.slice(0, 30).map((p) => p.slice(0, 1000)), cons: o.cons.slice(0, 30).map((p) => p.slice(0, 1000)) })),
            workItemIds: [input.workItemId], ...(result ? { documentId: result.document.documentId } : {}),
          }, { source: 'agent' }, tx));
        }
      });
    }
    return { document: result?.document ?? null, version: result?.version ?? null, unchanged: result?.unchanged ?? false, links: result?.links ?? 0, adrs, warnings: draft.warnings, generator: draft.generator, sourceDigest: draft.sourceDigest };
  }

  private async applyDraft(c: ArchCaller, draft: AiDraft, t: { projectId: string; documentId?: string; title: string; message: string; source: 'repo' | 'agent'; workItemId?: string }) {
    const diagrams = draft.diagrams.map((d) => ({ key: d.key, kind: d.kind, title: d.title, model: d.model, sources: d.sources }));
    let detail: DocumentDetail; let unchanged = false;
    if (t.documentId) {
      const cur = await this.getDocument(c, t.documentId);
      try {
        detail = await this.saveVersion(c, t.documentId, { baseVersion: cur.document.latestVersion, summary: draft.summary, message: t.message, diagrams, ...(t.workItemId ? { workItemId: t.workItemId } : {}) }, { source: t.source, generator: draft.generator });
      } catch (e) {
        if (!(e instanceof PlatformError && e.reason === 'NO_CHANGES')) throw e;
        detail = cur; unchanged = true;
      }
    } else {
      detail = await this.createDocument(c, { projectId: t.projectId, title: t.title.slice(0, 300), ...(t.workItemId ? { workItemId: t.workItemId } : {}), initial: { summary: draft.summary, message: t.message, diagrams } }, { source: t.source, generator: draft.generator });
    }
    let links = 0;
    if (draft.links.length) {
      await this.d.db.withTenant(c.tenantId, async (tx) => {
        for (const l of draft.links.slice(0, 2000)) {
          if (!l.componentKey || !l.repo) continue;
          const source = ['extractor', 'kg', 'agent'].includes(l.source) ? l.source : 'extractor';
          await this.upsertLink(c, { projectId: t.projectId, componentKey: l.componentKey.slice(0, 200), repo: l.repo.slice(0, 300), paths: l.paths.slice(0, 200).map((p) => p.slice(0, 500)), owners: l.owners.slice(0, 50) }, source, tx);
          links++;
        }
      });
    }
    return { document: detail.document, version: detail.version, unchanged, links };
  }

  /** Architecture touching a work item: linked ADRs + versions/documents drafted for it (work item page). */
  async forWorkItem(c: ArchCaller, workItemId: string) {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const wi = await this.requireWorkItem(tx, workItemId);
      const adrRows = (await tx.query<Row>(`SELECT a.* FROM arch.adrs a JOIN arch.adr_work_items w ON w.adr_id = a.adr_id WHERE w.work_item_id = $1 ORDER BY a.number`, [workItemId])).rows;
      const wis = await this.adrWorkItems(tx, adrRows.map((r) => String(r.adr_id)));
      const versions = (await tx.query<Row>(`SELECT d.document_id, d.title, d.risk_tier, v.version, v.status, v.created_at FROM arch.document_versions v JOIN arch.documents d ON d.document_id = v.document_id
        WHERE v.work_item_id = $1 OR (d.work_item_id = $1 AND v.version = 1) ORDER BY v.created_at DESC`, [workItemId])).rows
        .map((r) => ({ documentId: String(r.document_id), title: String(r.title), riskTier: String(r.risk_tier), version: Number(r.version), status: r.status as VersionStatus, createdAt: iso(r.created_at) }));
      return { workItemId, projectId: wi.projectId, adrs: adrRows.map((r) => toAdr(r, wis.get(String(r.adr_id)) ?? [])), versions };
    });
  }

  /** In-process hook: decided approvals for architecture actions are applied right after the deciding transaction commits. */
  onEvent(e: { eventType: string; tenantId: string; payload: unknown }) {
    if (e.eventType !== 'approval.decided' && e.eventType !== 'approval.expired') return;
    const p = e.payload as { approvalId?: string; action?: string };
    if (!p.approvalId || !(p.action?.startsWith('adr:accept:') || p.action?.startsWith('architecture:version:'))) return;
    const attempt = (n: number) => setTimeout(() => {
      if (this.stopped) return;
      this.reconcileApproval(e.tenantId, p.approvalId!).then((done) => { if (!done && n < 5) attempt(n + 1); })
        .catch((err) => { if (this.stopped) return; if (n < 5) attempt(n + 1); else this.d.logger?.warn({ err: String(err), approvalId: p.approvalId }, 'architecture approval reconcile failed (applied lazily on next read)'); });
    }, 50 * 2 ** n).unref?.();
    attempt(0);
  }
}
