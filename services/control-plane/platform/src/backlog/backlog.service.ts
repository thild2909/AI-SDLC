/**
 * Product backlog (SDLC stages 1–2): hierarchy (epic → feature → story), business priority (MoSCoW + value score),
 * requirement dependencies (same project, acyclic) and requirement attachments (blob store + extracted text).
 *
 * Only stories run the delivery lifecycle; epics / features are planning containers whose status is a rollup of
 * their descendant stories (computed on read, never stored).
 */
import { ulid } from 'ulid';
import { PlatformError } from '../common/errors.js';
import { actorRef, type Actor, type TxContext } from '../common/tx.js';
import { systemClock, type Clock } from '../common/util.js';
import type { BlobStore } from '../evidence/blob.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { BacklogLevel, MoscowPriority, WorkItemRecord, WorkStore } from '../work/types.js';
import { assertParent } from '../work/work-items.service.js';
import { ATTACHMENT_LIMITS, capText, checkContent, extractText, isExtractable, parentGoalsBlock, resolveType, sanitizeFilename, sourceDocumentsBlock, type ParentGoal, type SourceKind } from './extract.js';
import type { AttachmentRecord, BacklogStore, DepEdge } from './store.js';

export const MAX_DEPENDENCIES = 50;
const CLOSED = new Set(['cancelled', 'rejected']);
const PRIORITY_RANK: Record<MoscowPriority, number> = { must: 0, should: 1, could: 2, wont: 3 };

export type RollupStatus = 'empty' | 'not_started' | 'in_progress' | 'done' | 'closed';
export interface Rollup {
  status: RollupStatus;
  /** Descendant stories (all depths) and their count per work-item status. */
  stories: number; byStatus: Record<string, number>;
  done: number; closed: number; inProgress: number; notStarted: number;
  /** done / (stories − closed), 0 when nothing is open. */
  progress: number;
}

/** Status rollup of a planning container from its descendant stories. */
export function rollupOf(stories: ReadonlyArray<Pick<WorkItemRecord, 'status'>>): Rollup {
  const byStatus: Record<string, number> = {};
  let done = 0; let closed = 0; let notStarted = 0;
  for (const s of stories) {
    byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
    if (s.status === 'done') done++; else if (CLOSED.has(s.status)) closed++; else if (s.status === 'intake') notStarted++;
  }
  const open = stories.length - closed;
  const inProgress = open - done - notStarted;
  const status: RollupStatus = stories.length === 0 ? 'empty' : open === 0 ? 'closed' : done === open ? 'done' : notStarted === open ? 'not_started' : 'in_progress';
  return { status, stories: stories.length, byStatus, done, closed, inProgress, notStarted, progress: open > 0 ? done / open : 0 };
}

/** Backlog order: MoSCoW (must first, unprioritised last), then value score (high first), then oldest first. */
export function compareBacklog(a: Pick<WorkItemRecord, 'priority' | 'valueScore' | 'createdAt' | 'workItemId'>, b: Pick<WorkItemRecord, 'priority' | 'valueScore' | 'createdAt' | 'workItemId'>): number {
  const pa = a.priority ? PRIORITY_RANK[a.priority] : 4; const pb = b.priority ? PRIORITY_RANK[b.priority] : 4;
  if (pa !== pb) return pa - pb;
  const va = a.valueScore ?? -1; const vb = b.valueScore ?? -1;
  if (va !== vb) return vb - va;
  return a.createdAt.localeCompare(b.createdAt) || a.workItemId.localeCompare(b.workItemId);
}

export interface UpdateBacklogInput {
  parentWorkItemId?: string | null; priority?: MoscowPriority | null; valueScore?: number | null; title?: string; description?: string;
  /** Replaces the work item's requirement dependencies. */
  dependsOn?: string[];
}
export interface UploadAttachmentInput {
  filename: string; contentType?: string; contentBase64: string; sourceKind?: SourceKind;
  /** Text extracted by the uploader (the console server) — accepted only for types the platform cannot extract (PDF, Word). */
  extractedText?: string;
}

export interface BacklogNode {
  item: WorkItemRecord; level: BacklogLevel; dependsOn: string[]; children: BacklogNode[]; rollup: Rollup | null;
}

const levelOf = (w: Pick<WorkItemRecord, 'level'>): BacklogLevel => w.level ?? 'story';
export const isPlanningContainer = (w: Pick<WorkItemRecord, 'level'>) => levelOf(w) !== 'story';
const B64_RE = /^[A-Za-z0-9+/\r\n]*={0,2}\s*$/;

export class BacklogService {
  private readonly clock: Clock;
  private readonly events: EventSink;
  constructor(private readonly d: { store: WorkStore; backlog: BacklogStore; blobs: BlobStore; events?: EventSink; clock?: Clock }) {
    this.clock = d.clock ?? systemClock;
    this.events = d.events ?? nullEventSink;
  }

  private async item(ctx: TxContext, id: string) {
    const w = await this.d.store.getWorkItem(ctx, id);
    if (!w) throw new PlatformError('NOT_FOUND', `work item ${id} not found`, 'NOT_FOUND');
    return w;
  }

  // ------------------------------------------------------------------ dependencies
  /** Validates (exist, same project, no self, acyclic) and replaces the dependencies of a work item. */
  setDependencies(tenantId: string, workItemId: string, dependsOn: string[], actor: Actor, outer?: TxContext): Promise<string[]> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.item(ctx, workItemId);
      const next = [...new Set(dependsOn)];
      if (next.length > MAX_DEPENDENCIES) throw new PlatformError('BAD_INPUT', `at most ${MAX_DEPENDENCIES} dependencies per work item`, 'INVALID_DEPENDENCY');
      if (next.includes(workItemId)) throw new PlatformError('BAD_INPUT', 'a work item cannot depend on itself', 'INVALID_DEPENDENCY');
      const project = await this.d.store.listWorkItems(ctx, { projectId: wi.projectId });
      const ids = new Set(project.map((w) => w.workItemId));
      for (const dep of next) {
        if (ids.has(dep)) continue;
        const other = await this.d.store.getWorkItem(ctx, dep);
        throw other ? new PlatformError('BAD_INPUT', `dependency ${dep} belongs to another project`, 'INVALID_DEPENDENCY') : new PlatformError('NOT_FOUND', `dependency ${dep} not found`, 'INVALID_DEPENDENCY');
      }
      const edges = (await this.d.backlog.listDeps(ctx, { from: [...ids] })).filter((e) => e.workItemId !== workItemId);
      const cycle = findCycle([...edges, ...next.map((dep) => ({ workItemId, dependsOn: dep }))], workItemId);
      if (cycle) throw new PlatformError('BAD_INPUT', `dependency cycle: ${cycle.join(' → ')}`, 'DEPENDENCY_CYCLE', { cycle });
      const at = this.clock.now().toISOString();
      await this.d.backlog.replaceDeps(ctx, workItemId, next, actorRef(actor), at);
      await this.events.emit({ eventType: 'work_item.dependencies_changed', tenantId, projectId: wi.projectId, workItemId, actor: actorRef(actor), payload: { dependsOn: next } }, ctx);
      return next;
    }, outer);
  }

  async dependencies(tenantId: string, workItemId: string): Promise<{ dependsOn: string[]; dependents: string[] }> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      await this.item(ctx, workItemId);
      const edges = await this.d.backlog.listDeps(ctx, { from: [workItemId], to: [workItemId] });
      return { dependsOn: edges.filter((e) => e.workItemId === workItemId).map((e) => e.dependsOn), dependents: edges.filter((e) => e.dependsOn === workItemId).map((e) => e.workItemId) };
    });
  }

  // ------------------------------------------------------------------ update
  /** Re-parent, re-prioritise, edit title / description (stories only before submission) and replace dependencies. */
  update(tenantId: string, workItemId: string, input: UpdateBacklogInput, actor: Actor): Promise<WorkItemRecord> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.item(ctx, workItemId);
      const level = levelOf(wi);
      if (input.parentWorkItemId) assertParent(level, wi.projectId, await this.d.store.getWorkItem(ctx, input.parentWorkItemId), input.parentWorkItemId);
      if ((input.title !== undefined || input.description !== undefined) && level === 'story' && wi.status !== 'intake') {
        throw new PlatformError('BAD_INPUT', `the story is ${wi.status}: its title and description are fixed once it left intake (use rework feedback instead)`, 'INVALID_STATE');
      }
      if (input.title !== undefined && !input.title.trim()) throw new PlatformError('BAD_INPUT', 'title must not be empty', 'INVALID_INPUT');
      if (input.valueScore !== undefined && input.valueScore !== null && !(Number.isFinite(input.valueScore) && input.valueScore >= 0 && input.valueScore <= 1000)) throw new PlatformError('BAD_INPUT', 'valueScore must be between 0 and 1000', 'INVALID_INPUT');
      const patch = {
        ...(input.parentWorkItemId !== undefined ? { parentWorkItemId: input.parentWorkItemId } : {}), ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.valueScore !== undefined ? { valueScore: input.valueScore } : {}), ...(input.title !== undefined ? { title: input.title.trim() } : {}), ...(input.description !== undefined ? { description: input.description } : {}),
      };
      const at = this.clock.now().toISOString();
      if (Object.keys(patch).length) {
        if (!(await this.d.store.updateWorkItemBacklog(ctx, workItemId, patch, at))) throw new PlatformError('BUSY', `work item ${workItemId} changed concurrently`, 'CONCURRENT_MODIFICATION');
        await this.events.emit({ eventType: 'work_item.backlog_updated', tenantId, projectId: wi.projectId, workItemId, actor: actorRef(actor),
          payload: { changed: Object.keys(patch), parentWorkItemId: patch.parentWorkItemId, priority: patch.priority, valueScore: patch.valueScore } }, ctx);
      }
      if (input.dependsOn) await this.setDependencies(tenantId, workItemId, input.dependsOn, actor, ctx);
      return this.item(ctx, workItemId);
    });
  }

  // ------------------------------------------------------------------ tree & rollup
  /**
   * Backlog tree of a project (or the subtree under `rootId`): children sorted by priority, each container with its
   * status rollup over all descendant stories, each node with its dependencies.
   */
  tree(tenantId: string, q: { projectId?: string; rootId?: string }): Promise<{ roots: BacklogNode[]; projectId: string | null }> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const root = q.rootId ? await this.item(ctx, q.rootId) : undefined;
      const projectId = root?.projectId ?? q.projectId;
      const items = await this.d.store.listWorkItems(ctx, projectId ? { projectId } : {});
      const edges = items.length ? await this.d.backlog.listDeps(ctx, { from: items.map((w) => w.workItemId) }) : [];
      const deps = new Map<string, string[]>();
      for (const e of edges) deps.set(e.workItemId, [...(deps.get(e.workItemId) ?? []), e.dependsOn]);
      const children = new Map<string, WorkItemRecord[]>();
      const byId = new Map(items.map((w) => [w.workItemId, w]));
      for (const w of items) if (w.parentWorkItemId && byId.has(w.parentWorkItemId)) children.set(w.parentWorkItemId, [...(children.get(w.parentWorkItemId) ?? []), w]);
      const build = (w: WorkItemRecord, depth: number): BacklogNode => {
        const kids = depth < 4 ? (children.get(w.workItemId) ?? []).sort(compareBacklog).map((c) => build(c, depth + 1)) : [];
        const level = levelOf(w);
        return { item: w, level, dependsOn: deps.get(w.workItemId) ?? [], children: kids, rollup: level === 'story' ? null : rollupOf(storiesUnder(kids)) };
      };
      const roots = root ? [root] : items.filter((w) => !w.parentWorkItemId || !byId.has(w.parentWorkItemId)).sort(compareBacklog);
      return { roots: roots.map((w) => build(w, 0)), projectId: projectId ?? null };
    });
  }

  /** Rollup of one container (null for a story). */
  async rollup(tenantId: string, workItemId: string): Promise<Rollup | null> {
    const t = await this.tree(tenantId, { rootId: workItemId });
    return t.roots[0]?.rollup ?? null;
  }

  // ------------------------------------------------------------------ attachments
  /** Validates an upload (name, allow-list, size, magic bytes) without storing it — create checks before intake. */
  preflightUpload(input: UploadAttachmentInput): void {
    const { type } = resolveType(sanitizeFilename(input.filename), input.contentType);
    if (!B64_RE.test(input.contentBase64)) throw new PlatformError('BAD_INPUT', 'contentBase64 is not valid base64', 'INVALID_ATTACHMENT');
    checkContent(type, new Uint8Array(Buffer.from(input.contentBase64, 'base64')));
  }

  /** Dependencies of a work item about to be created: each must exist in the same project. */
  preflightDependencies(tenantId: string, projectId: string, ids: readonly string[]): Promise<void> {
    if (ids.length > MAX_DEPENDENCIES) throw new PlatformError('BAD_INPUT', `at most ${MAX_DEPENDENCIES} dependencies per work item`, 'INVALID_DEPENDENCY');
    return this.d.store.runInTx(tenantId, async (ctx) => {
      for (const id of new Set(ids)) {
        const w = await this.d.store.getWorkItem(ctx, id);
        if (!w) throw new PlatformError('NOT_FOUND', `dependency ${id} not found`, 'INVALID_DEPENDENCY');
        if (w.projectId !== projectId) throw new PlatformError('BAD_INPUT', `dependency ${id} belongs to another project`, 'INVALID_DEPENDENCY');
      }
    });
  }

  upload(tenantId: string, workItemId: string, input: UploadAttachmentInput, uploadedBy: string, outer?: TxContext): Promise<AttachmentRecord> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.item(ctx, workItemId);
      if ((await this.d.backlog.listAttachments(ctx, workItemId)).length >= ATTACHMENT_LIMITS.maxPerWorkItem) {
        throw new PlatformError('BAD_INPUT', `a work item holds at most ${ATTACHMENT_LIMITS.maxPerWorkItem} attachments`, 'TOO_MANY_ATTACHMENTS');
      }
      const filename = sanitizeFilename(input.filename);
      const { type, contentType } = resolveType(filename, input.contentType);
      if (!B64_RE.test(input.contentBase64)) throw new PlatformError('BAD_INPUT', 'contentBase64 is not valid base64', 'INVALID_ATTACHMENT');
      if (input.contentBase64.length > Math.ceil(ATTACHMENT_LIMITS.maxBytes / 3) * 4 + 1024) throw new PlatformError('BAD_INPUT', `attachment exceeds ${ATTACHMENT_LIMITS.maxBytes} bytes`, 'ATTACHMENT_TOO_LARGE');
      const bytes = new Uint8Array(Buffer.from(input.contentBase64, 'base64'));
      checkContent(type, bytes);
      let text: string | null; let note: string | undefined; let source: 'platform' | 'client' | undefined;
      if (isExtractable(type)) {
        const r = extractText(type, bytes); text = r.text; note = r.note; source = 'platform';
        if (input.extractedText !== undefined) note = [note, 'uploader-supplied text ignored (extracted by the platform)'].filter(Boolean).join('; ');
      } else if (input.extractedText?.trim()) {
        const notes: string[] = [];
        text = capText(input.extractedText.replace(/\r\n?/g, '\n').trim(), notes).text; source = 'client';
        note = ['text extracted by the uploader', ...notes].join('; ');
      } else { text = null; note = 'stored without text: the platform has no extractor for this type'; }
      const ref = await this.d.blobs.put(tenantId, bytes, { contentType });
      const rec: AttachmentRecord = {
        attachmentId: `att_${ulid().toLowerCase()}`, tenantId, workItemId, filename, contentType, sourceKind: input.sourceKind ?? (type === 'email' ? 'email' : 'document'),
        sizeBytes: bytes.byteLength, sha256: ref.sha256, blobKey: ref.key, textExtracted: text !== null, ...(source && text !== null ? { textSource: source } : {}),
        ...(text !== null ? { extractedText: text } : {}), extractedChars: text?.length ?? 0, ...(note ? { extractionNote: note } : {}), uploadedBy, createdAt: this.clock.now().toISOString(),
      };
      await this.d.backlog.insertAttachment(ctx, rec);
      await this.events.emit({ eventType: 'work_item.attachment_added', tenantId, projectId: wi.projectId, workItemId, actor: uploadedBy,
        payload: { attachmentId: rec.attachmentId, filename, contentType, sourceKind: rec.sourceKind, sizeBytes: rec.sizeBytes, sha256: rec.sha256, textExtracted: rec.textExtracted } }, ctx);
      return rec;
    }, outer);
  }

  listAttachments(tenantId: string, workItemId: string): Promise<AttachmentRecord[]> {
    return this.d.store.runInTx(tenantId, async (ctx) => { await this.item(ctx, workItemId); return this.d.backlog.listAttachments(ctx, workItemId); });
  }

  async attachment(tenantId: string, attachmentId: string): Promise<AttachmentRecord> {
    const a = await this.d.store.runInTx(tenantId, (ctx) => this.d.backlog.getAttachment(ctx, attachmentId));
    if (!a) throw new PlatformError('NOT_FOUND', `attachment ${attachmentId} not found`, 'NOT_FOUND');
    return a;
  }

  async attachmentContent(tenantId: string, attachmentId: string): Promise<{ attachment: AttachmentRecord; bytes: Uint8Array }> {
    const a = await this.attachment(tenantId, attachmentId);
    return { attachment: a, bytes: await this.d.blobs.get(tenantId, a.sha256) };
  }

  /** Removes the attachment record (the content-addressed blob may be shared, so it stays in the blob store). */
  removeAttachment(tenantId: string, attachmentId: string, by: string): Promise<{ removed: boolean }> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const a = await this.d.backlog.getAttachment(ctx, attachmentId);
      if (!a) throw new PlatformError('NOT_FOUND', `attachment ${attachmentId} not found`, 'NOT_FOUND');
      const wi = await this.item(ctx, a.workItemId);
      const removed = await this.d.backlog.deleteAttachment(ctx, attachmentId);
      if (removed) await this.events.emit({ eventType: 'work_item.attachment_removed', tenantId, projectId: wi.projectId, workItemId: a.workItemId, actor: by, payload: { attachmentId, filename: a.filename } }, ctx);
      return { removed };
    });
  }

  /**
   * Context appended to the orchestrator description of a story: its requirement source documents followed by the goal
   * / PRD of its parent chain (feature, epic; `parentGoalsBlock`) — both bounded and delimited as untrusted ('' when the
   * story has neither).
   */
  async sourceDocuments(tenantId: string, workItemId: string): Promise<string> {
    const { atts, chain } = await this.d.store.runInTx(tenantId, async (ctx) => ({
      atts: await this.d.backlog.listAttachments(ctx, workItemId, true), chain: await this.parentChain(ctx, workItemId),
    }));
    return sourceDocumentsBlock(atts.map((a) => ({ filename: a.filename, contentType: a.contentType, sourceKind: a.sourceKind, text: a.extractedText ?? null }))) + parentGoalsBlock(chain);
  }

  /** Ancestors of a work item (nearest first, at most 3 levels, cycle-safe). */
  private async parentChain(ctx: TxContext, workItemId: string): Promise<ParentGoal[]> {
    const out: ParentGoal[] = [];
    const seen = new Set([workItemId]);
    let cur = await this.d.store.getWorkItem(ctx, workItemId);
    while (cur?.parentWorkItemId && !seen.has(cur.parentWorkItemId) && out.length < 3) {
      seen.add(cur.parentWorkItemId);
      const p = await this.d.store.getWorkItem(ctx, cur.parentWorkItemId);
      if (!p) break;
      out.push({ level: levelOf(p), workItemId: p.workItemId, title: p.title, description: p.description ?? '' });
      cur = p;
    }
    return out;
  }
}

function storiesUnder(nodes: BacklogNode[]): WorkItemRecord[] {
  const out: WorkItemRecord[] = [];
  const walk = (ns: BacklogNode[]) => { for (const n of ns) { if (n.level === 'story') out.push(n.item); walk(n.children); } };
  walk(nodes);
  return out;
}

/** A path start → … → start through the dependency edges, or null when `start` is not on a cycle. */
export function findCycle(edges: readonly DepEdge[], start: string): string[] | null {
  const adj = new Map<string, string[]>();
  for (const e of edges) adj.set(e.workItemId, [...(adj.get(e.workItemId) ?? []), e.dependsOn]);
  const seen = new Set<string>();
  const path: string[] = [start];
  const dfs = (n: string): boolean => {
    for (const m of adj.get(n) ?? []) {
      if (m === start) { path.push(m); return true; }
      if (seen.has(m)) continue;
      seen.add(m); path.push(m);
      if (dfs(m)) return true;
      path.pop();
    }
    return false;
  };
  return dfs(start) ? path : null;
}
