/**
 * Product Agent backlog decomposition (human in the loop): an epic → proposed features, a feature → proposed stories.
 *
 * `propose` sends the container's title, description and requirement-source text (attachments, bounded) plus the
 * titles of its existing children to the AI service (DecomposeBacklog — an agent run of role `product`; rule twin
 * splits by headings / bullet points) and stores the result as a proposal (migration 0041). Nothing is created until
 * a human accepts selected items: `planAccept` validates the selection and orders it so every accepted dependency is
 * created first; the facade then creates each child through the normal create path (stories are submitted per the
 * usual rules, including the dependency hold). Partial progress is recorded per item, so a retried accept never
 * creates an item twice.
 */
import { ulid } from 'ulid';
import type { DecomposeResult, IntelligenceAi, BacklogProposalItem } from '../clients/intelligence.client.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { iso, json, optStr, systemClock, type Clock } from '../common/util.js';
import type { SqlExecutor } from '../db/db.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { MoscowPriority, WorkItemRecord, WorkStore } from '../work/types.js';
import type { BacklogStore } from './store.js';

export type DecompositionStatus = 'proposed' | 'accepted' | 'dismissed';
export type ProposalItem = BacklogProposalItem;
export interface DecompositionRecord {
  proposalId: string; tenantId: string; workItemId: string; status: DecompositionStatus; childLevel: 'feature' | 'story';
  decidedBy: 'model' | 'rule'; agentRunId: string | null; items: ProposalItem[]; notes: string[];
  createdBy: string; createdAt: string; decidedByPrincipal: string | null; decidedAt: string | null;
  /** proposal ref → created work item id (accepted items). */
  createdItems: Record<string, string>;
}

export interface DecompositionStore {
  insert(ctx: TxContext, r: DecompositionRecord): Promise<void>;
  get(ctx: TxContext, proposalId: string): Promise<DecompositionRecord | null>;
  list(ctx: TxContext, workItemId: string): Promise<DecompositionRecord[]>;
  update(ctx: TxContext, proposalId: string, patch: Pick<DecompositionRecord, 'status' | 'decidedByPrincipal' | 'decidedAt' | 'createdItems'>): Promise<void>;
}

/** Characters of requirement-source text sent to the Product Agent (all attachments together). */
export const DECOMPOSE_ATTACHMENT_CHARS = 20_000;
export const MAX_PROPOSALS_KEPT = 20;

/** Accept-time edits of one proposal item (the reviewer may adjust before creating). */
export interface ItemEdit { title?: string; description?: string; priority?: MoscowPriority; valueScore?: number }
export interface AcceptPlanItem { item: ProposalItem; dependsOnRefs: string[]; droppedDeps: string[] }

/** Description of a created child: proposal description + its draft acceptance criteria. */
export function childDescription(item: Pick<ProposalItem, 'description' | 'acceptanceCriteria'>, parent: Pick<WorkItemRecord, 'workItemId' | 'title'>): string {
  const acs = item.acceptanceCriteria.filter((a) => a.trim());
  return [
    item.description.trim(),
    ...(acs.length ? ['', 'Acceptance criteria (draft proposed by the Product Agent; review before delivery):', ...acs.map((a) => `- ${a}`)] : []),
    '', `Decomposed from ${parent.workItemId} "${parent.title.slice(0, 200)}".`,
  ].join('\n').trim().slice(0, 19_000);
}

/** 0–1 AI value score → backlog value score (0–1000 scale; 0–100 used). */
export const toValueScore = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 100);

/**
 * Orders the selected refs so that each item comes after the selected items it depends on. Dependencies on items
 * that are not selected (and not created by an earlier accept) are dropped and reported.
 */
export function acceptOrder(items: readonly ProposalItem[], selected: readonly string[], alreadyCreated: Readonly<Record<string, string>> = {}): AcceptPlanItem[] {
  const byRef = new Map(items.map((i) => [i.ref, i]));
  const sel = new Set(selected);
  for (const r of sel) if (!byRef.has(r)) throw new PlatformError('BAD_INPUT', `unknown proposal item ${r}`, 'UNKNOWN_PROPOSAL_ITEM');
  const out: AcceptPlanItem[] = [];
  const placed = new Set<string>();
  const visiting = new Set<string>();
  const visit = (ref: string) => {
    if (placed.has(ref)) return;
    if (visiting.has(ref)) throw new PlatformError('BAD_INPUT', `dependency cycle in the proposal at ${ref}`, 'DEPENDENCY_CYCLE');
    visiting.add(ref);
    const it = byRef.get(ref)!;
    const keep: string[] = []; const dropped: string[] = [];
    for (const d of it.dependsOn) {
      if (sel.has(d)) { visit(d); keep.push(d); } else if (alreadyCreated[d]) keep.push(d); else dropped.push(d);
    }
    visiting.delete(ref); placed.add(ref);
    out.push({ item: it, dependsOnRefs: keep, droppedDeps: dropped });
  };
  for (const it of items) if (sel.has(it.ref)) visit(it.ref);
  return out;
}

export class DecompositionService {
  private readonly clock: Clock;
  private readonly events: EventSink;
  private readonly accepting = new Set<string>();
  constructor(private readonly d: { store: WorkStore; proposals: DecompositionStore; backlog: BacklogStore; ai?: IntelligenceAi; events?: EventSink; clock?: Clock }) {
    this.clock = d.clock ?? systemClock;
    this.events = d.events ?? nullEventSink;
  }

  private async container(ctx: TxContext, id: string): Promise<WorkItemRecord> {
    const w = await this.d.store.getWorkItem(ctx, id);
    if (!w) throw new PlatformError('NOT_FOUND', `work item ${id} not found`, 'NOT_FOUND');
    if ((w.level ?? 'story') === 'story') throw new PlatformError('BAD_INPUT', 'only epics and features can be decomposed', 'NOT_A_CONTAINER');
    return w;
  }

  /** Asks the Product Agent for a decomposition and stores it as a proposal (nothing is created). */
  async propose(tenantId: string, by: string, workItemId: string, opts: { maxItems?: number; childLevel?: 'feature' | 'story' } = {}): Promise<DecompositionRecord> {
    const ai = this.d.ai;
    if (!ai) throw new PlatformError('NOT_FOUND', 'the Product Agent (AI service) is not configured', 'MODULE_MISSING');
    const { w, children, texts } = await this.d.store.runInTx(tenantId, async (ctx) => {
      const w = await this.container(ctx, workItemId);
      const children = (await this.d.store.listWorkItems(ctx, { projectId: w.projectId })).filter((c) => c.parentWorkItemId === workItemId && c.status !== 'cancelled');
      const atts = await this.d.backlog.listAttachments(ctx, workItemId, true);
      let left = DECOMPOSE_ATTACHMENT_CHARS;
      const texts: string[] = [];
      for (const a of atts) {
        if (!a.extractedText || left <= 0) continue;
        const t = `[${a.filename}]\n${a.extractedText}`.slice(0, left);
        texts.push(t); left -= t.length;
      }
      return { w, children, texts };
    });
    const level = (w.level ?? 'story') as 'epic' | 'feature';
    const childLevel = level === 'feature' ? 'story' : (opts.childLevel ?? 'feature');
    let r: DecomposeResult;
    try {
      r = await ai.decomposeBacklog({
        scope: { tenantId, projectId: w.projectId, principal: by }, workItemId, kind: level, title: w.title, description: w.description ?? '',
        attachmentTexts: texts, childKind: childLevel, ...(opts.maxItems ? { maxItems: opts.maxItems } : {}), existingChildren: children.map((c) => c.title),
      });
    } catch (e) {
      if (e instanceof PlatformError) throw e;
      const g = e as { code?: number; details?: string; message?: string };
      throw new PlatformError(g?.code === 4 ? 'TIMEOUT' : 'UPSTREAM_TRANSIENT', `Product Agent unavailable: ${g?.details || g?.message || 'error'}`, 'AI_SERVICE');
    }
    const items = r.items.filter((i) => i.title.trim()).map((i) => ({ ...i, kind: childLevel }));
    if (!items.length) throw new PlatformError('BAD_INPUT', 'the Product Agent proposed no items (add a description or requirement sources)', 'EMPTY_PROPOSAL');
    const rec: DecompositionRecord = {
      proposalId: `dcp_${ulid().toLowerCase()}`, tenantId, workItemId, status: 'proposed', childLevel, decidedBy: r.decidedBy, agentRunId: r.agentRunId || null,
      items, notes: r.notes, createdBy: by, createdAt: this.clock.now().toISOString(), decidedByPrincipal: null, decidedAt: null, createdItems: {},
    };
    await this.d.store.runInTx(tenantId, async (ctx) => {
      await this.d.proposals.insert(ctx, rec);
      await this.events.emit({ eventType: 'work_item.decomposition_proposed', tenantId, projectId: w.projectId, workItemId, actor: by,
        payload: { proposalId: rec.proposalId, items: items.length, childLevel, decidedBy: rec.decidedBy, agentRunId: rec.agentRunId } }, ctx);
    });
    return rec;
  }

  list(tenantId: string, workItemId: string): Promise<DecompositionRecord[]> {
    return this.d.store.runInTx(tenantId, async (ctx) => { await this.container(ctx, workItemId); return (await this.d.proposals.list(ctx, workItemId)).slice(0, MAX_PROPOSALS_KEPT); });
  }

  async get(tenantId: string, workItemId: string, proposalId: string): Promise<DecompositionRecord> {
    const r = await this.d.store.runInTx(tenantId, (ctx) => this.d.proposals.get(ctx, proposalId));
    if (!r || r.workItemId !== workItemId) throw new PlatformError('NOT_FOUND', `decomposition ${proposalId} not found`, 'NOT_FOUND');
    return r;
  }

  /** Validates an accept (open proposal, known refs) and returns the parent + creation order. */
  async planAccept(tenantId: string, workItemId: string, proposalId: string, refs: readonly string[]): Promise<{ record: DecompositionRecord; parent: WorkItemRecord; plan: AcceptPlanItem[] }> {
    if (!refs.length) throw new PlatformError('BAD_INPUT', 'select at least one proposal item', 'EMPTY_SELECTION');
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const parent = await this.container(ctx, workItemId);
      const record = await this.d.proposals.get(ctx, proposalId);
      if (!record || record.workItemId !== workItemId) throw new PlatformError('NOT_FOUND', `decomposition ${proposalId} not found`, 'NOT_FOUND');
      if (record.status !== 'proposed') throw new PlatformError('CONFLICT', `decomposition ${proposalId} is already ${record.status}`, 'PROPOSAL_CLOSED');
      const plan = acceptOrder(record.items, refs.filter((r) => !record.createdItems[r]), record.createdItems);
      return { record, parent, plan };
    });
  }

  /** Serialises accepts of one proposal in this process (double-submit guard; cross-instance retries are covered by createdItems). */
  async withAcceptLock<T>(proposalId: string, fn: () => Promise<T>): Promise<T> {
    if (this.accepting.has(proposalId)) throw new PlatformError('BUSY', `decomposition ${proposalId} is being accepted`, 'PROPOSAL_BUSY');
    this.accepting.add(proposalId);
    try { return await fn(); } finally { this.accepting.delete(proposalId); }
  }

  /** Records one created child (progress survives a failure half-way). */
  recordCreated(tenantId: string, proposalId: string, ref: string, workItemId: string): Promise<void> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const r = await this.d.proposals.get(ctx, proposalId);
      if (!r) return;
      await this.d.proposals.update(ctx, proposalId, { status: r.status, decidedByPrincipal: r.decidedByPrincipal, decidedAt: r.decidedAt, createdItems: { ...r.createdItems, [ref]: workItemId } });
    });
  }

  async close(tenantId: string, workItemId: string, proposalId: string, status: 'accepted' | 'dismissed', by: string): Promise<DecompositionRecord> {
    return this.d.store.runInTx(tenantId, async (ctx) => {
      const parent = await this.container(ctx, workItemId);
      const r = await this.d.proposals.get(ctx, proposalId);
      if (!r || r.workItemId !== workItemId) throw new PlatformError('NOT_FOUND', `decomposition ${proposalId} not found`, 'NOT_FOUND');
      if (r.status !== 'proposed') throw new PlatformError('CONFLICT', `decomposition ${proposalId} is already ${r.status}`, 'PROPOSAL_CLOSED');
      const at = this.clock.now().toISOString();
      await this.d.proposals.update(ctx, proposalId, { status, decidedByPrincipal: by, decidedAt: at, createdItems: r.createdItems });
      await this.events.emit({ eventType: `work_item.decomposition_${status}`, tenantId, projectId: parent.projectId, workItemId, actor: by,
        payload: { proposalId, created: r.createdItems, decidedBy: r.decidedBy, agentRunId: r.agentRunId } }, ctx);
      return { ...r, status, decidedByPrincipal: by, decidedAt: at };
    });
  }
}

// ------------------------------------------------------------------ stores
type Row = Record<string, unknown>;
function x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgDecompositionStore requires a transaction context (use runInTx)'); return ctx.tx; }
const toRecord = (r: Row): DecompositionRecord => ({
  proposalId: String(r.proposal_id), tenantId: String(r.tenant_id), workItemId: String(r.work_item_id), status: r.status as DecompositionStatus,
  childLevel: r.child_level as 'feature' | 'story', decidedBy: r.decided_by as 'model' | 'rule', agentRunId: optStr(r.agent_run_id) ?? null,
  items: json<ProposalItem[]>(r.items) ?? [], notes: json<string[]>(r.notes) ?? [], createdBy: String(r.created_by), createdAt: iso(r.created_at),
  decidedByPrincipal: optStr(r.decided_by_principal) ?? null, decidedAt: r.decided_at ? iso(r.decided_at) : null, createdItems: json<Record<string, string>>(r.created_items) ?? {},
});

export class PgDecompositionStore implements DecompositionStore {
  async insert(ctx: TxContext, r: DecompositionRecord) {
    await x(ctx).query(`INSERT INTO work.decomposition_proposals (proposal_id, tenant_id, work_item_id, status, child_level, decided_by, agent_run_id, items, notes, created_by, created_at, created_items)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb)`,
    [r.proposalId, ctx.tenantId, r.workItemId, r.status, r.childLevel, r.decidedBy, r.agentRunId, JSON.stringify(r.items), JSON.stringify(r.notes), r.createdBy, r.createdAt, JSON.stringify(r.createdItems)]);
  }
  async get(ctx: TxContext, id: string) {
    const r = await x(ctx).query<Row>('SELECT * FROM work.decomposition_proposals WHERE proposal_id = $1', [id]);
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }
  async list(ctx: TxContext, workItemId: string) {
    const r = await x(ctx).query<Row>('SELECT * FROM work.decomposition_proposals WHERE work_item_id = $1 ORDER BY created_at DESC, proposal_id DESC LIMIT 50', [workItemId]);
    return r.rows.map(toRecord);
  }
  async update(ctx: TxContext, id: string, p: Pick<DecompositionRecord, 'status' | 'decidedByPrincipal' | 'decidedAt' | 'createdItems'>) {
    await x(ctx).query('UPDATE work.decomposition_proposals SET status = $2, decided_by_principal = $3, decided_at = $4, created_items = $5::jsonb WHERE proposal_id = $1',
      [id, p.status, p.decidedByPrincipal, p.decidedAt, JSON.stringify(p.createdItems)]);
  }
}

/** In-memory DecompositionStore for unit tests (per tenant). */
export class InMemoryDecompositionStore implements DecompositionStore {
  readonly rows = new Map<string, DecompositionRecord>();
  async insert(ctx: TxContext, r: DecompositionRecord) { this.rows.set(r.proposalId, structuredClone({ ...r, tenantId: ctx.tenantId })); }
  async get(ctx: TxContext, id: string) { const r = this.rows.get(id); return r && r.tenantId === ctx.tenantId ? structuredClone(r) : null; }
  async list(ctx: TxContext, workItemId: string) {
    return [...this.rows.values()].filter((r) => r.tenantId === ctx.tenantId && r.workItemId === workItemId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.proposalId.localeCompare(a.proposalId)).map((r) => structuredClone(r));
  }
  async update(ctx: TxContext, id: string, p: Pick<DecompositionRecord, 'status' | 'decidedByPrincipal' | 'decidedAt' | 'createdItems'>) {
    const r = this.rows.get(id);
    if (r && r.tenantId === ctx.tenantId) this.rows.set(id, structuredClone({ ...r, ...p }));
  }
}
