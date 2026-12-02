/**
 * Artifact versions against the real Postgres (migration 0059): design versions + supersedes chain, release baseline
 * capture (idempotent per revision), append-only enforcement for the application role, RLS isolation.
 * Skipped until 0059 is applied to the local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../src/db/db.js';
import { PgVersionsRepo } from '../src/versions/store.js';
import { ArtifactVersionService } from '../src/versions/versions.service.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0059_artifact_versions_baseline.sql'`)).rowCount === 1; } catch { return false; } finally { await db.close(); }
})();

describe.skipIf(!up)('artifact versions (Postgres, 0059)', () => {
  let db: Db; let svc: ArtifactVersionService; let repo: PgVersionsRepo;
  const A = uniqueTenant('ava'); const B = uniqueTenant('avb');
  const rel = `rel_${A}`;
  beforeAll(async () => {
    db = new Db(DB_URL, 'aeip_app', 2);
    repo = new PgVersionsRepo(db);
    svc = new ArtifactVersionService(repo);
    await db.withTenant(A, async (tx) => {
      await tx.query(`INSERT INTO deploy.releases (release_id, tenant_id, project_id, version, title, status, artifacts, max_tier, created_by)
        VALUES ($1,$2,'p1','1.0.0','R','released',$3,'T1','user:ann')`, [rel, A, JSON.stringify([{ name: 'web', digest: `sha256:${'a'.repeat(64)}` }])]);
      await tx.query(`INSERT INTO deploy.release_items (tenant_id, release_id, work_item_id, title, risk_tier) VALUES ($1,$2,'wi_1','A','T1')`, [A, rel]);
    });
  });
  afterAll(async () => { await db?.close(); });

  const cand = (evidenceId: string, taskId: string) => ({ evidenceId, projectId: 'p1', taskId, workItemId: 'wi_1', summary: '', createdAt: new Date().toISOString() });

  it('records design versions with a supersedes chain and maps duplicate content to the existing version', async () => {
    const at = new Date().toISOString();
    const v1 = await repo.recordDesign(A, { designKey: 'wi_1:design-note@1', schema: 'design-note@1', contentHash: '1'.repeat(64), truncated: false, candidate: cand('ev_a', 't_1') }, at);
    const dup = await repo.recordDesign(A, { designKey: 'wi_1:design-note@1', schema: 'design-note@1', contentHash: '1'.repeat(64), truncated: false, candidate: cand('ev_b', 't_2') }, at);
    const v2 = await repo.recordDesign(A, { designKey: 'wi_1:design-note@1', schema: 'design-note@1', contentHash: '2'.repeat(64), truncated: false, candidate: cand('ev_c', 't_3') }, at);
    expect([v1.created, dup.created, v2.created]).toEqual([true, false, true]);
    expect(dup.record.version).toBe(1);
    expect(v2.record).toMatchObject({ version: 2, supersedesVersion: 1, evidenceId: 'ev_c' });
    expect((await repo.designVersions(B, { workItemIds: ['wi_1'] }))).toEqual([]);
    expect(await repo.unversionedDesigns(A, 10)).toEqual([]); // no design evidence of this tenant (query shape check)
  });

  it('captures one immutable baseline per release revision', async () => {
    const a = await svc.captureBaseline(A, rel, { actor: 'system:orchestrator', deploymentId: 'dep_1' });
    expect(a.created).toBe(true);
    expect(a.baseline.snapshot.workItems[0]!.designs).toMatchObject([{ version: 2 }]);
    const b = await svc.captureBaseline(A, rel, { actor: 'user:ann' });
    expect(b).toMatchObject({ created: false, baseline: { baselineId: a.baseline.baselineId } });
    const list = await svc.baselines(A, rel);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]!.intact).toBe(true);
    await expect(svc.captureBaseline(B, rel, { actor: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('is append-only for the application role', async () => {
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE deploy.release_baselines SET snapshot_hash = $1`, ['0'.repeat(64)]))).rejects.toThrow();
    await expect(db.withTenant(A, (tx) => tx.query(`DELETE FROM evidence.design_versions`))).rejects.toThrow();
    await expect(db.system((tx) => tx.query(`UPDATE evidence.design_versions SET content_truncated = true WHERE tenant_id = $1`, [A]))).rejects.toThrow(/append-only/);
  });
});
