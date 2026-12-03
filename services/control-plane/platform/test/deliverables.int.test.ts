/**
 * SDLC deliverables against the real Postgres (migration 0061): idempotent source recording (versioned + content-hash
 * versioned), RLS isolation, no DELETE for the application role, and every platform-facts query (work item, backlog,
 * tasks, change sets, releases, legacy fallbacks) end to end through the service. Skipped until 0061 is applied.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/util.js';
import { Db } from '../src/db/db.js';
import { DeliverablesService } from '../src/deliverables/service.js';
import { PgDeliverableFacts, PgDeliverablesRepo } from '../src/deliverables/store.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0061_sdlc_deliverables.sql'`)).rowCount === 1; } catch { return false; } finally { await db.close(); }
})();

describe.skipIf(!up)('deliverables (Postgres, 0061)', () => {
  let db: Db; let repo: PgDeliverablesRepo; let svc: DeliverablesService;
  const A = uniqueTenant('dla'); const B = uniqueTenant('dlb');
  const wi = `wi_${A}`; const epic = `wi_ep_${A}`; const rel = `rel_${A}`;
  const at = new Date().toISOString();
  beforeAll(async () => {
    db = new Db(DB_URL, 'aeip_app', 3);
    repo = new PgDeliverablesRepo(db);
    svc = new DeliverablesService(repo, new PgDeliverableFacts(db), new ManualClock());
    await db.withTenant(A, async (tx) => {
      const ins = `INSERT INTO work.work_items (work_item_id, tenant_id, project_id, kind, title, risk_tier, risk_decided_by, autonomy, status, created_by, level, parent_work_item_id)
        VALUES ($1,$2,'p1','feature',$3,'T1','rule','L2',$4,'user:ann',$5,$6)`;
      await tx.query(ins, [epic, A, 'Accounts', 'intake', 'epic', null]);
      await tx.query(ins, [wi, A, 'Reset password', 'specified', 'story', epic]);
      await tx.query(`INSERT INTO evidence.approvals (approval_id, tenant_id, work_item_id, action, side_effect_class, package_hash, package, requested_by, expires_at)
        VALUES ($1,$2,$3,$4,'SE0',$5,$6,'system:orchestrator', now() + interval '1 day')`,
        [`ap_${A}`, A, wi, `spec:${wi}`, 'h'.repeat(64), JSON.stringify({ details: { spec_id: 'S', spec_version: 1, goal: 'legacy goal', acceptance: [{ id: 'AC-1', statement: 'works' }], rules: ['r1'] } })]);
      await tx.query(`INSERT INTO deploy.releases (release_id, tenant_id, project_id, version, title, notes, status, artifacts, max_tier, created_by)
        VALUES ($1,$2,'p1','1.0.0','R','- reset','released',$3,'T1','user:ann')`, [rel, A, JSON.stringify([{ name: 'web', digest: `sha256:${'a'.repeat(64)}` }])]);
      await tx.query(`INSERT INTO deploy.release_items (tenant_id, release_id, work_item_id, title, risk_tier) VALUES ($1,$2,$3,'Reset','T1')`, [A, rel, wi]);
    });
  });
  afterAll(async () => { await db?.close(); });

  it('records versioned sources idempotently, status forward only', async () => {
    const base = { workItemId: wi, kind: 'plan' as const, version: 1, producedBy: 'planner', data: { tasks: [{ id: 'a', role: 'architect', title: 'Design' }] } };
    expect((await repo.record(A, { ...base, status: 'draft' }, at)).created).toBe(true);
    expect(await repo.record(A, { ...base, status: 'draft' }, at)).toMatchObject({ created: false, changed: false });
    expect((await repo.record(A, { ...base, status: 'approved' }, at)).record).toMatchObject({ status: 'approved', projectId: 'p1' });
    expect((await repo.record(A, { ...base, status: 'draft' }, at)).record.status).toBe('approved');
  });

  it('versions harness outputs by content hash', async () => {
    const base = { workItemId: wi, kind: 'design-note' as const, status: 'recorded' as const, producedBy: 'architect', taskId: 't1' };
    const a = await repo.record(A, { ...base, evidenceId: 'ev_1', data: { modules: ['a'], interface_contract: 'x' } }, at);
    const b = await repo.record(A, { ...base, evidenceId: 'ev_2', data: { interface_contract: 'x', modules: ['a'] } }, at);
    const c = await repo.record(A, { ...base, evidenceId: 'ev_3', data: { modules: ['b'], interface_contract: 'y' } }, at);
    expect([a.record.version, b.record.version, c.record.version]).toEqual([1, 1, 2]);
    expect(b.created).toBe(false);
  });

  it('is tenant-isolated and never deleted by the application role', async () => {
    expect(await repo.list(B, [wi])).toEqual([]);
    expect((await repo.list(A, [wi])).length).toBe(3);
    await expect(db.withTenant(A, (tx) => tx.query('DELETE FROM work.deliverables WHERE work_item_id = $1', [wi]))).rejects.toThrow(/permission denied/);
    await expect(svc.forWorkItem(B, wi)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('derives the steps from recorded sources, platform facts and the legacy spec package', async () => {
    const d = await svc.forWorkItem(A, wi);
    const item = (k: string) => d.steps.flatMap((s) => s.items).find((x) => x.kind === k)!;
    expect(d).toMatchObject({ workItemId: wi, title: 'Reset password', status: 'specified', level: 'story', projectId: 'p1' });
    expect(item('acceptance_criteria')).toMatchObject({ state: 'ready', source: 'spec (fallback) v1' });
    expect(item('business_rules').content).toContain('r1');
    expect(item('product_backlog').content).toContain('Accounts');
    expect(item('technical_design_document')).toMatchObject({ state: 'ready', version: 2 });
    expect(item('release_notes').content).toContain('- reset');
    expect(item('deployment_artifacts').state).toBe('ready');
    const s = await svc.summary(A, [wi, epic, 'wi_missing']);
    expect(s.items.map((i) => i.workItemId)).toEqual([wi, epic]);
    expect(s.notFound).toEqual(['wi_missing']);
  });
  it('stores authored documents (0066) and shows them in their step', async () => {
    const r = await svc.saveDocument(A, 'user:ann', { workItemId: wi, step: 3, target: 'security_design', name: 'security.md', title: 'Security', markdown: '# Security design' });
    expect(r).toMatchObject({ kind: 'security_design', step: 3, created: true });
    await svc.saveDocument(A, 'user:ann', { workItemId: wi, step: 3, name: 'running-cost.md', title: 'Running cost', markdown: '# Cost' });
    const d = await svc.forWorkItem(A, wi);
    const items = d.steps[2]!.items;
    expect(items.find((i) => i.kind === 'security_design')).toMatchObject({ state: 'ready', content: '# Security design' });
    expect(items.find((i) => i.kind === 'doc:running-cost.md')).toMatchObject({ title: 'Running cost', supporting: true });
  });
});
