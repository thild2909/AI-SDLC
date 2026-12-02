/**
 * Spec service — docs/03 §4.2: versioned specs (content hash), draft → in_review → approved → superseded,
 * and the OM3 amendment ledger: changing/removing an AC of an approved spec requires a ledger entry that keeps before/after verbatim.
 */
import { SpecBody, type AcceptanceCriterion, type LifecycleMode } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { actorRef, type Actor, type TxContext } from '../common/tx.js';
import { canonicalJson, hashObject, newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { SourceChangeNotifier } from '../clients/memory-sources.client.js';
import type { AcAmendment, SpecVersionRecord, WorkStore } from './types.js';

export function parseSpecBody(body: unknown): SpecBody {
  const r = SpecBody.safeParse(body);
  if (!r.success) throw new PlatformError('BAD_INPUT', `invalid spec body: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 'INVALID_SPEC');
  const dup = (ids: string[]) => ids.find((id, i) => ids.indexOf(id) !== i);
  const d1 = dup(r.data.acceptanceCriteria.map((a) => a.acId));
  if (d1) throw new PlatformError('BAD_INPUT', `duplicate acceptance criterion id ${d1}`, 'INVALID_SPEC');
  const d2 = dup(r.data.openQuestions.map((q) => q.id));
  if (d2) throw new PlatformError('BAD_INPUT', `duplicate open question id ${d2}`, 'INVALID_SPEC');
  return r.data;
}
export const specContentHash = (body: SpecBody) => hashObject(body);
export const blockingOpenQuestions = (body: SpecBody) => body.openQuestions.filter((q) => q.blocking);

export function renderAcceptanceCriterion(ac: AcceptanceCriterion): string {
  const lines = [`${ac.acId}: ${ac.statement}`];
  if (ac.given) lines.push(`GIVEN ${ac.given}`);
  if (ac.when) lines.push(`WHEN ${ac.when}`);
  if (ac.then) lines.push(`THEN ${ac.then}`);
  lines.push(`VERIFY BY ${ac.verificationMethods.join(', ')} (min ${ac.minProofLevel})`);
  return lines.join('\n');
}

export class SpecService {
  /** `sources`: memory revalidation trigger (MemoryService.SourceChanged) on approve / supersede; best effort, non-blocking. */
  constructor(private readonly store: WorkStore, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock, private readonly sources?: SourceChangeNotifier) {}

  private async mustVersion(ctx: TxContext, specId: string, version: number) {
    const v = await this.store.getSpecVersion(ctx, specId, version);
    if (!v) throw new PlatformError('NOT_FOUND', `spec ${specId}@${version} not found`, 'NOT_FOUND');
    return v;
  }
  private async emitVersionCreated(ctx: TxContext, v: SpecVersionRecord, actor: string) {
    await this.events.emit({ eventType: 'spec.version_created', tenantId: v.tenantId, workItemId: v.workItemId, actor, payload: { specId: v.specId, version: v.version, hash: v.contentHash, lifecycleMode: v.lifecycleMode }, idempotencyKey: `spec.version_created:${v.specId}:${v.version}` }, ctx);
  }

  createSpec(tenantId: string, input: { workItemId: string; lifecycleMode: LifecycleMode; body: unknown; createdBy: Actor; specId?: string }, outer?: TxContext): Promise<SpecVersionRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const body = parseSpecBody(input.body);
      if (!(await this.store.getWorkItem(ctx, input.workItemId))) throw new PlatformError('NOT_FOUND', `work item ${input.workItemId} not found`, 'NOT_FOUND');
      if (await this.store.getSpecByWorkItem(ctx, input.workItemId)) throw new PlatformError('BUSY', `work item ${input.workItemId} already has a spec; create a new version instead`, 'INVALID_STATE');
      const now = this.clock.now().toISOString();
      const specId = input.specId ?? newId('spec');
      await this.store.insertSpec(ctx, { specId, tenantId, workItemId: input.workItemId, lifecycleMode: input.lifecycleMode, currentVersion: 1, createdAt: now });
      const v: SpecVersionRecord = { specId, version: 1, tenantId, workItemId: input.workItemId, lifecycleMode: input.lifecycleMode, body, status: 'draft', contentHash: specContentHash(body), createdBy: actorRef(input.createdBy), createdAt: now };
      await this.store.insertSpecVersion(ctx, v);
      await this.emitVersionCreated(ctx, v, actorRef(input.createdBy));
      return v;
    }, outer);
  }

  async getSpec(tenantId: string, specId: string) {
    const s = await this.store.runInTx(tenantId, (ctx) => this.store.getSpec(ctx, specId));
    if (!s) throw new PlatformError('NOT_FOUND', `spec ${specId} not found`, 'NOT_FOUND');
    return s;
  }
  specOfWorkItem(tenantId: string, workItemId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.getSpecByWorkItem(ctx, workItemId)); }
  getVersion(tenantId: string, specId: string, version: number, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.mustVersion(ctx, specId, version), outer); }
  listVersions(tenantId: string, specId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.listSpecVersions(ctx, specId)); }
  listAmendments(tenantId: string, specId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.listAmendments(ctx, specId)); }
  latestApproved(tenantId: string, specId: string) {
    return this.store.runInTx(tenantId, async (ctx) => (await this.store.listSpecVersions(ctx, specId)).filter((v) => v.status === 'approved').pop() ?? null);
  }

  createVersion(tenantId: string, specId: string, body: unknown, createdBy: Actor, outer?: TxContext): Promise<SpecVersionRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const parsed = parseSpecBody(body);
      const spec = await this.store.getSpec(ctx, specId);
      if (!spec) throw new PlatformError('NOT_FOUND', `spec ${specId} not found`, 'NOT_FOUND');
      const versions = await this.store.listSpecVersions(ctx, specId);
      const open = versions.find((v) => v.status === 'draft' || v.status === 'in_review');
      if (open) throw new PlatformError('BAD_INPUT', `spec ${specId} already has an open version ${open.version} (${open.status})`, 'INVALID_STATE');
      const version = (versions[versions.length - 1]?.version ?? 0) + 1;
      const v: SpecVersionRecord = { specId, version, tenantId, workItemId: spec.workItemId, lifecycleMode: spec.lifecycleMode, body: parsed, status: 'draft', contentHash: specContentHash(parsed), createdBy: actorRef(createdBy), createdAt: this.clock.now().toISOString() };
      await this.store.insertSpecVersion(ctx, v);
      await this.store.setSpecCurrentVersion(ctx, specId, version);
      await this.emitVersionCreated(ctx, v, actorRef(createdBy));
      return v;
    }, outer);
  }

  /** Edits a draft; ACs of an approved baseline may only change via amendAcceptanceCriterion (ledger). */
  updateDraft(tenantId: string, specId: string, version: number, body: unknown, outer?: TxContext): Promise<SpecVersionRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const parsed = parseSpecBody(body);
      const v = await this.mustVersion(ctx, specId, version);
      if (v.status !== 'draft') throw new PlatformError('BAD_INPUT', `spec ${specId}@${version} is ${v.status}, only drafts can be edited`, 'INVALID_STATE');
      const baseline = (await this.store.listSpecVersions(ctx, specId)).filter((x) => x.status === 'approved' && x.version < version).pop();
      if (baseline) {
        for (const ac of baseline.body.acceptanceCriteria) {
          const cur = v.body.acceptanceCriteria.find((a) => a.acId === ac.acId);
          const next = parsed.acceptanceCriteria.find((a) => a.acId === ac.acId);
          if (canonicalJson(cur ?? null) !== canonicalJson(next ?? null)) throw new PlatformError('BAD_INPUT', `AC ${ac.acId} of approved version ${baseline.version} can only change through an amendment`, 'MISSING_AMENDMENT');
        }
      }
      const hash = specContentHash(parsed);
      if (!(await this.store.updateDraftBody(ctx, specId, version, parsed, hash))) throw new PlatformError('BUSY', `spec ${specId}@${version} changed concurrently`, 'CONCURRENT_MODIFICATION');
      return { ...v, body: parsed, contentHash: hash };
    }, outer);
  }

  submitForReview(tenantId: string, specId: string, version: number, actor: Actor, outer?: TxContext) {
    return this.store.runInTx(tenantId, async (ctx) => {
      const v = await this.mustVersion(ctx, specId, version);
      if (!(await this.store.updateSpecVersionStatus(ctx, specId, version, 'draft', 'in_review'))) throw new PlatformError('BAD_INPUT', `spec ${specId}@${version} is ${v.status}, expected draft`, 'INVALID_STATE');
      await this.events.emit({ eventType: 'spec.submitted_for_review', tenantId, workItemId: v.workItemId, actor: actorRef(actor), payload: { specId, version, hash: v.contentHash } }, ctx);
      return { ...v, status: 'in_review' as const };
    }, outer);
  }

  private async missingAmendments(ctx: TxContext, target: SpecVersionRecord): Promise<string[]> {
    const baseline = (await this.store.listSpecVersions(ctx, target.specId)).filter((v) => v.status === 'approved' && v.version < target.version).pop();
    if (!baseline) return [];
    const amendments = (await this.store.listAmendments(ctx, target.specId)).filter((a) => a.toVersion === target.version);
    const missing: string[] = [];
    for (const ac of baseline.body.acceptanceCriteria) {
      const now = target.body.acceptanceCriteria.find((x) => x.acId === ac.acId);
      const changed = !now || canonicalJson(now) !== canonicalJson(ac);
      if (changed && !amendments.some((a) => a.acId === ac.acId && a.fromVersion === baseline.version)) missing.push(ac.acId);
    }
    return missing;
  }

  /** in_review → approved (humans / orchestrator only). No blocking open questions; every changed AC has a ledger entry. */
  async approve(tenantId: string, specId: string, version: number, approver: Actor, outer?: TxContext): Promise<SpecVersionRecord> {
    const superseded: number[] = [];
    let projectId: string | undefined;
    const out = await this.store.runInTx(tenantId, async (ctx) => {
      if (approver.kind === 'agent' || approver.kind === 'harness') throw new PlatformError('PERMISSION_DENIED', 'specs are approved by humans or the orchestrator, never by agents', 'ACTOR_NOT_ALLOWED');
      const v = await this.mustVersion(ctx, specId, version);
      if (v.status !== 'in_review') throw new PlatformError('BAD_INPUT', `spec ${specId}@${version} is ${v.status}, expected in_review`, 'INVALID_STATE');
      const blocking = blockingOpenQuestions(v.body);
      if (blocking.length) throw new PlatformError('BLOCKED_SPEC', `spec has blocking open questions: ${blocking.map((q) => q.id).join(', ')}`, 'BLOCKING_OPEN_QUESTIONS', { questions: blocking });
      const missing = await this.missingAmendments(ctx, v);
      if (missing.length) throw new PlatformError('BLOCKED_SPEC', `acceptance criteria changed without an amendment: ${missing.join(', ')}`, 'MISSING_AMENDMENT', { acIds: missing });
      const approvedAt = this.clock.now().toISOString();
      const approvedBy = actorRef(approver);
      for (const old of await this.store.listSpecVersions(ctx, specId)) {
        if (old.status === 'approved' && old.version !== version) { await this.store.updateSpecVersionStatus(ctx, specId, old.version, 'approved', 'superseded'); superseded.push(old.version); }
      }
      projectId = (await this.store.getWorkItem(ctx, v.workItemId))?.projectId;
      if (!(await this.store.updateSpecVersionStatus(ctx, specId, version, 'in_review', 'approved', { approvedBy, approvedAt }))) throw new PlatformError('BUSY', `spec ${specId}@${version} changed concurrently`, 'CONCURRENT_MODIFICATION');
      await this.store.setSpecCurrentVersion(ctx, specId, version);
      await this.events.emit({ eventType: 'spec.approved', tenantId, workItemId: v.workItemId, actor: approvedBy, payload: { specId, version, hash: v.contentHash, approvedBy }, idempotencyKey: `spec.approved:${specId}:${version}` }, ctx);
      return { ...v, status: 'approved' as const, approvedBy, approvedAt };
    }, outer);
    // memories citing this spec (or a superseded version of it) are revalidated against the new authoritative version
    const base = { tenantId, ...(projectId ? { projectId } : {}), kind: 'spec' as const };
    this.sources?.notify([
      { ...base, ref: specId, reason: `spec ${specId} v${version} approved${superseded.length ? ` (supersedes v${superseded.join(', v')})` : ''}` },
      { ...base, ref: `${specId}@${version}`, reason: `spec version approved` },
      ...superseded.map((o) => ({ ...base, ref: `${specId}@${o}`, reason: `spec version superseded by v${version}` })),
    ]);
    return out;
  }

  /** Amends (modifies, or removes with after = null) an AC of the latest approved version into the open draft, recorded verbatim. */
  amendAcceptanceCriterion(tenantId: string, specId: string, input: { acId: string; after: AcceptanceCriterion | null; reason: string; approvedBy: string }, outer?: TxContext): Promise<{ amendment: AcAmendment; version: SpecVersionRecord }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      if (!input.reason.trim()) throw new PlatformError('BAD_INPUT', 'amendment reason is required', 'INVALID_SPEC');
      if (!input.approvedBy.trim()) throw new PlatformError('BAD_INPUT', 'amendment approver is required', 'INVALID_SPEC');
      const spec = await this.store.getSpec(ctx, specId);
      if (!spec) throw new PlatformError('NOT_FOUND', `spec ${specId} not found`, 'NOT_FOUND');
      const versions = await this.store.listSpecVersions(ctx, specId);
      const baseline = versions.filter((v) => v.status === 'approved').pop();
      if (!baseline) throw new PlatformError('BAD_INPUT', `spec ${specId} has no approved version; edit the draft instead`, 'INVALID_STATE');
      if (versions.some((v) => v.status === 'in_review')) throw new PlatformError('BAD_INPUT', `spec ${specId} has a version in review`, 'INVALID_STATE');
      const before = baseline.body.acceptanceCriteria.find((a) => a.acId === input.acId);
      if (!before) throw new PlatformError('NOT_FOUND', `AC ${input.acId} not in approved version ${baseline.version}`, 'NOT_FOUND');
      if (input.after && input.after.acId !== input.acId) throw new PlatformError('BAD_INPUT', 'amended AC must keep its id', 'INVALID_SPEC');
      let draft = versions.find((v) => v.status === 'draft' && v.version > baseline.version);
      const now = this.clock.now().toISOString();
      if (!draft) {
        draft = { specId, version: versions[versions.length - 1]!.version + 1, tenantId, workItemId: spec.workItemId, lifecycleMode: spec.lifecycleMode, body: structuredClone(baseline.body), status: 'draft', contentHash: baseline.contentHash, createdBy: input.approvedBy, createdAt: now };
        await this.store.insertSpecVersion(ctx, draft);
        await this.store.setSpecCurrentVersion(ctx, specId, draft.version);
        await this.emitVersionCreated(ctx, draft, input.approvedBy);
      }
      const idx = draft.body.acceptanceCriteria.findIndex((a) => a.acId === input.acId);
      const acs = draft.body.acceptanceCriteria.filter((a) => a.acId !== input.acId);
      if (input.after) acs.splice(idx < 0 ? acs.length : idx, 0, input.after);
      const body = parseSpecBody({ ...draft.body, acceptanceCriteria: acs });
      const hash = specContentHash(body);
      await this.store.updateDraftBody(ctx, specId, draft.version, body, hash);
      const amendment: AcAmendment = {
        amendmentId: newId('am'), tenantId, specId, acId: input.acId, fromVersion: baseline.version, toVersion: draft.version,
        kind: input.after ? 'modified' : 'removed', beforeText: renderAcceptanceCriterion(before), afterText: input.after ? renderAcceptanceCriterion(input.after) : '',
        before, after: input.after, reason: input.reason, approvedBy: input.approvedBy, createdAt: now,
      };
      await this.store.insertAmendment(ctx, amendment);
      await this.events.emit({ eventType: 'spec.amended', tenantId, workItemId: spec.workItemId, actor: input.approvedBy, payload: { specId, acId: input.acId, fromVersion: baseline.version, toVersion: draft.version, kind: amendment.kind, amendmentId: amendment.amendmentId, hash } }, ctx);
      return { amendment, version: { ...draft, body, contentHash: hash } };
    }, outer);
  }
}
