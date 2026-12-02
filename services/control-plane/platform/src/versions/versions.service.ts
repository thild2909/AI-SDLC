/**
 * ArtifactVersionService (migration 0059):
 *  - syncDesigns: maps every design evidence (harness_completion of design-note@1 / ui-spec@1 / data-model@1) of the
 *    tenant to a content-hashed design version (new content → version N+1 superseding N; same content → existing
 *    version). Idempotent and at-least-once; also run lazily before reads and before a baseline is captured.
 *  - captureBaseline: the release baseline (spec + architecture + design + release versions in force) — taken when a
 *    release is released (DeploymentService released listener) or on demand; one immutable baseline per release
 *    revision, so re-capturing returns the stored one.
 */
import { ulid } from 'ulid';
import { PlatformError } from '../common/errors.js';
import { systemClock, type Clock } from '../common/util.js';
import { buildBaseline, designContent, designHistory, designKey, verifyBaseline, type ReleaseBaselineRecord } from './model.js';
import type { VersionsRepo } from './store.js';

export interface SyncResult { scanned: number; created: number; mapped: number; skipped: number }

export class ArtifactVersionService {
  constructor(private readonly repo: VersionsRepo, private readonly clock: Clock = systemClock, private readonly batch = 200) {}
  private now() { return this.clock.now().toISOString(); }

  async syncDesigns(tenantId: string, maxBatches = 10): Promise<SyncResult> {
    const out: SyncResult = { scanned: 0, created: 0, mapped: 0, skipped: 0 };
    for (let i = 0; i < maxBatches; i++) {
      const cands = await this.repo.unversionedDesigns(tenantId, this.batch);
      if (!cands.length) break;
      let progressed = 0;
      for (const c of cands) {
        out.scanned++;
        const content = designContent(c.summary);
        if (!content) { out.skipped++; continue; }
        const r = await this.repo.recordDesign(tenantId, { designKey: designKey(c.workItemId, content.schema), schema: content.schema, contentHash: content.contentHash, truncated: content.truncated, candidate: c }, this.now());
        progressed++;
        if (r.created) out.created++; else out.mapped++;
      }
      if (!progressed || cands.length < this.batch) break;
    }
    return out;
  }

  /** Design versions of a work item with their supersedes chains (newest first per design key). */
  async designVersions(tenantId: string, workItemId: string) {
    await this.syncDesigns(tenantId);
    return { workItemId, designs: designHistory(await this.repo.designVersions(tenantId, { workItemIds: [workItemId] })) };
  }

  async captureBaseline(tenantId: string, releaseId: string, p: { actor: string; deploymentId?: string | null }): Promise<{ baseline: ReleaseBaselineRecord; created: boolean }> {
    const facts = await this.repo.baselineFacts(tenantId, releaseId);
    if (!facts) throw new PlatformError('NOT_FOUND', `release ${releaseId} not found`);
    await this.syncDesigns(tenantId);
    const designs = facts.items.length ? await this.repo.designVersions(tenantId, { workItemIds: facts.items.map((i) => i.workItemId) }) : [];
    const { snapshot, snapshotHash } = buildBaseline({ ...facts, designs });
    const r = await this.repo.insertBaseline(tenantId, {
      baselineId: `bl_${ulid().toLowerCase()}`, releaseId, projectId: facts.release.projectId, releaseVersion: facts.release.version, releaseRevision: facts.release.revision,
      deploymentId: p.deploymentId ?? null, snapshot, snapshotHash, capturedBy: p.actor, capturedAt: this.now(),
    });
    return { baseline: r.record, created: r.created };
  }

  /** Baselines of a release (newest revision first), each with its integrity check. */
  async baselines(tenantId: string, releaseId: string) {
    const items = await this.repo.baselines(tenantId, releaseId);
    return { releaseId, items: items.map((b) => ({ ...b, intact: verifyBaseline(b) })) };
  }
}
