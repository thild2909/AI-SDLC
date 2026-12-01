/**
 * Integration tests against the local compose Postgres (RLS, tools.* from 0007 + 0016). Skipped when the DB is down.
 * Every test uses a fresh tenant id, so runs never interfere.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { z } from 'zod/v4';
import pg from 'pg';
import { PgPolicyTokenVerifier } from '../src/clients/policy-client.js';
import { ToolGateway, hashArgs } from '../src/core/gateway.js';
import { HealthMonitor, PgHealthStore } from '../src/core/health.js';
import { PgInvocationStore, type InvocationRecord } from '../src/core/invocations.js';
import { PgOutputStore } from '../src/core/output.js';
import { OwnershipLedger, PgOwnershipStore } from '../src/core/ownership.js';
import { ToolRegistry } from '../src/core/registry.js';
import { PgDb } from '../src/db/pg.js';
import { buildRuntime } from '../src/runtime.js';
import { FakeBackend } from '../src/testing/fakes.js';
import { allowEgress, allowPolicy, scanner, silent, testConfig } from './helpers.js';

const URL = process.env['MSN_DATABASE_URL'] ?? 'postgresql://msn:msn_dev_password@localhost:15432/msn';
const available = await (async () => {
  const c = new pg.Client({ connectionString: URL, connectionTimeoutMillis: 2000 });
  try {
    await c.connect();
    const r = await c.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'tools' AND table_name = 'invocations' AND column_name = 'idempotency_key'");
    return r.rowCount === 1; // 0016 applied
  } catch { return false; } finally { await c.end().catch(() => undefined); }
})();

const tenant = () => `it_${ulid().toLowerCase()}`;

describe.skipIf(!available)('Postgres stores (RLS)', () => {
  let db: PgDb;
  beforeAll(() => { db = new PgDb(URL); });
  afterAll(async () => { await db?.close(); });

  const rec = (t: string, over: Partial<InvocationRecord> = {}): InvocationRecord => ({
    invocationId: `inv_${ulid().toLowerCase()}`, tenantId: t, toolId: 'pr.open', capability: 'pr.open', sideEffectClass: 'SE2', inputHash: 'h1',
    ok: false, trust: 'system', attempts: [], elapsedMs: 0, itemCount: 0, fencingToken: 5, status: 'pending', createdAt: new Date().toISOString(), ...over,
  });

  it('invocations: claim is unique per (tenant, key); complete is fenced; takeOver/release; RLS isolates tenants', async () => {
    const store = new PgInvocationStore(db);
    const t = tenant();
    const first = await store.claim(rec(t, { idempotencyKey: 'k1' }));
    expect(first.kind).toBe('claimed');
    const dup = await store.claim(rec(t, { idempotencyKey: 'k1' }));
    expect(dup).toMatchObject({ kind: 'exists', record: { invocationId: first.record.invocationId, status: 'pending', fencingToken: 5 } });
    expect(await store.complete({ ...first.record, idempotencyKey: 'k1', fencingToken: 4, ok: true })).toBe(false); // wrong token
    const newId = `inv_${ulid().toLowerCase()}`; // invocation_id is a global primary key
    expect(await store.takeOver(t, 'k1', 5, 6, newId)).toBe(true);
    expect(await store.takeOver(t, 'k1', 5, 7, `inv_${ulid().toLowerCase()}`)).toBe(false); // already moved on
    const env = { schemaVersion: 1 as const, ok: true, capability: 'pr.open', toolId: 'pr.open', items: [{ n: 1 }], trust: 'internal' as const, attempts: [], elapsedMs: 3, invocationId: newId };
    expect(await store.complete({ ...first.record, invocationId: newId, idempotencyKey: 'k1', fencingToken: 6, ok: true, trust: 'internal', itemCount: 1, envelope: env })).toBe(true);
    expect(await store.findByKey(t, 'k1')).toMatchObject({ status: 'completed', fencingToken: 6, ok: true, envelope: { items: [{ n: 1 }] } });
    expect(await store.findByKey(tenant(), 'k1')).toBeUndefined(); // RLS
    await store.claim(rec(t, { idempotencyKey: 'k2' }));
    expect(await store.releaseClaim(t, 'k2', 5)).toBe(true);
    expect(await store.findByKey(t, 'k2')).toBeUndefined();
    await store.record(rec(t, { status: 'completed', ok: true, taskId: 'task-1' }));
    expect((await store.list(t, { taskId: 'task-1' })).length).toBe(1);
  });

  it('gateway end-to-end: a second gateway instance (after a crash/restart) replays instead of re-executing; Reconcile reads the envelope', async () => {
    const t = tenant();
    const mk = (b: FakeBackend) => {
      const registry = new ToolRegistry();
      registry.register({ toolId: 'pr.open', capability: 'pr.open', version: '1.0.0', summaryForAgent: 'p', sideEffectClass: 'SE2', riskLevel: 'medium', effects: ['mutates_target'], input: z.object({ title: z.string() }), backends: [{ id: b.id, trust: 'high' }], retry: { max: 0, on: [] } });
      return new ToolGateway({ registry, backends: [b], invocations: new PgInvocationStore(db), outputStore: new PgOutputStore(db) });
    };
    const b1 = new FakeBackend('gh', [[{ number: 41 }]]);
    const b2 = new FakeBackend('gh', [[{ number: 99 }]]);
    const ctx = { tenantId: t, taskId: 'task-1', idempotencyKey: 'open-pr-1', fencingToken: 10 };
    const first = await mk(b1).invoke('pr.open', { title: 'x' }, ctx);
    expect(first.ok).toBe(true);
    const gwB = mk(b2);
    const replay = await gwB.invoke('pr.open', { title: 'x' }, ctx);
    expect(replay).toMatchObject({ ok: true, replayed: true, items: [{ number: 41 }], invocationId: first.invocationId });
    expect(b2.calls).toHaveLength(0);
    expect(await gwB.reconcile(t, 'open-pr-1')).toMatchObject({ ok: true, items: [{ number: 41 }] });
    // crash mid-call: a pending claim of a non-idempotent write is never blindly re-executed
    await new PgInvocationStore(db).claim(rec(t, { idempotencyKey: 'open-pr-2', inputHash: hashArgs({ title: 'y' }), fencingToken: 10 }));
    const after = await gwB.invoke('pr.open', { title: 'y' }, { ...ctx, idempotencyKey: 'open-pr-2', fencingToken: 11 });
    expect(after.error!.code).toBe('CONFLICT');
    expect((await gwB.reconcile(t, 'open-pr-2')).error!.code).toBe('CONFLICT');
    expect(b2.calls).toHaveLength(0);
  });

  it('overflow output is stored in tools.output_overflow and referenced from the invocation', async () => {
    const t = tenant();
    const registry = new ToolRegistry();
    registry.register({ toolId: 'big', capability: 'big.read', version: '1.0.0', summaryForAgent: 'b', sideEffectClass: 'SE0', riskLevel: 'low', input: z.object({}), backends: [{ id: 'gh', trust: 'high' }] });
    const out = new PgOutputStore(db);
    const inv = new PgInvocationStore(db);
    const items = Array.from({ length: 100 }, (_, i) => ({ i, pad: 'z'.repeat(100) }));
    const gw = new ToolGateway({ registry, backends: [new FakeBackend('gh', [items])], outputStore: out, invocations: inv, maxResponseBytes: 2000 });
    const env = await gw.invoke('big.read', {}, { tenantId: t });
    expect(env.overflow!.ref).toBe(`evidence://tool-output/${t}/${env.invocationId}`);
    expect(await out.get(t, env.overflow!.ref)).toHaveLength(100);
    expect(await out.get(tenant(), env.overflow!.ref)).toBeUndefined(); // RLS
    expect((await inv.list(t))[0]!.outputRef).toBe(env.overflow!.ref);
  });

  it('health evidence + regression alerts persist in tools.backend_health / tools.health_alerts', async () => {
    const t = tenant();
    const hm = new HealthMonitor({ store: new PgHealthStore(db), tenantId: t });
    const b = new FakeBackend('gh', [[1]]);
    expect((await hm.check(b)).evidence!.ok).toBe(true);
    expect(await hm.status('gh', 'gh@1')).toBe('healthy');
    b.liveTestResult = [];
    const r = await hm.check(b);
    expect(r.regression).toBeDefined();
    expect(await hm.status('gh', 'gh@1')).toBe('unhealthy');
    expect(await hm.store.alerts(t, 'gh')).toHaveLength(1);
    expect((await hm.store.history(t, 'gh')).map((e) => e.ok)).toEqual([false, true]);
  });

  it('ownership ledger: one active owner per resource (DB unique index), GC through the runtime', async () => {
    const t = tenant();
    const ledger = new OwnershipLedger(new PgOwnershipStore(db));
    const results = await Promise.allSettled([
      ledger.record({ tenantId: t, kind: 'branch', externalRef: 'acme/app:msn/x', ownerTaskId: 'task-a', ttlMs: -1000 }),
      ledger.record({ tenantId: t, kind: 'branch', externalRef: 'acme/app:msn/x', ownerTaskId: 'task-b', ttlMs: -1000 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'PERMISSION_DENIED')).toHaveLength(1);
    const rt = await buildRuntime(testConfig({ MSN_TOOL_STORE: 'postgres', MSN_DATABASE_URL: URL }), { policy: allowPolicy, scanner, egress: allowEgress, logger: silent });
    try {
      const reaped: string[] = [];
      rt.reapers.branch = async (r) => { reaped.push(r.externalRef); };
      const gc = await rt.runGc();
      expect(gc.find((g) => g.tenant === t)).toEqual({ tenant: t, released: 1, failed: 0 });
      expect(reaped).toContain('acme/app:msn/x');
      expect(await ledger.listActive(t)).toEqual([]);
    } finally { await rt.close(); }
  });

  it('single-use policy decision tokens: allow decision or human-approved ask, bound to the tool, consumed once', async () => {
    const t = tenant();
    const insert = (id: string, verdict: string, resource: string, decidedBy = 'rule', policies: string[] = []) => db.withTenant(t, (tx) => tx.query(
      `INSERT INTO policy.decisions (decision_id, tenant_id, phase, actor, resource, action, verdict, decided_by, deciding_policies, policy_bundle_version, reason)
       VALUES ($1,$2,'TOOL_CALL','harness',$3,'invoke',$4,$5,$6,'test','r')`, [id, t, resource, verdict, decidedBy, policies]));
    await insert(`pd_allow_${t}`, 'allow', 'github.commit');
    await insert(`pd_ask_${t}`, 'ask', 'github.commit');
    await insert(`pd_res_${t}`, 'allow', 'github.commit', 'human', [`ask:pd_ask_${t}`]);
    await insert(`pd_deny_${t}`, 'deny', 'github.commit');
    const v = new PgPolicyTokenVerifier(db);
    const use = (id: string, toolId = 'github.commit', tenantId = t) => v.consume({ tenantId, decisionId: id, toolId, capability: 'git.commit', taskId: 'task-1' });
    expect(await use(`pd_allow_${t}`)).toMatchObject({ ok: true });
    expect(await use(`pd_allow_${t}`)).toMatchObject({ ok: false, reason: expect.stringMatching(/single-use/) });
    expect(await use(`pd_ask_${t}`)).toMatchObject({ ok: true }); // approved via the human resolution row
    expect(await use(`pd_deny_${t}`)).toMatchObject({ ok: false });
    expect(await use(`pd_res_${t}`, 'github.pr_open')).toMatchObject({ ok: false, reason: expect.stringMatching(/issued for/) });
    expect(await use(`pd_res_${t}`, 'github.commit', tenant())).toMatchObject({ ok: false }); // other tenant: invisible under RLS
  });
});
