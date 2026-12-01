/**
 * Findings lifecycle against the real Postgres (migration 0027, RLS as aeip_app). Self-contained and trace-free: the whole
 * file runs inside ONE transaction that applies 0027 (idempotent DDL) and is ROLLED BACK at the end, so it works whether or
 * not 0027 has been applied to the shared DB and never leaves rows or schema behind.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Db, SqlExecutor } from '../src/db/db.js';
import { PlatformError } from '../src/common/errors.js';
import { FindingsService, PgFindingsStore } from '../src/evidence/findings.js';

const URL = process.env.DATABASE_URL ?? 'postgresql://msn:msn_dev_password@localhost:15432/msn';
const MIGRATION = resolve(__dirname, '../../../../db/postgres/migrations/0027_findings_lifecycle.sql');
let client: pg.Client;
let sp = 0;

/** Db stand-in: every tenant "transaction" is a SAVEPOINT in the outer (rolled-back) transaction, under RLS as aeip_app. */
const db = {
  async withTenant<T>(tenantId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const name = `sp_${++sp}`;
    await client.query(`SAVEPOINT ${name}`);
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    await client.query('SET LOCAL ROLE aeip_app');
    try {
      const out = await fn(client as unknown as SqlExecutor);
      await client.query('RESET ROLE'); await client.query(`RELEASE SAVEPOINT ${name}`);
      return out;
    } catch (e) {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`); await client.query('RESET ROLE');
      throw e;
    }
  },
} as unknown as Db;
const sqlState = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? (e instanceof PlatformError ? e.code : String(e)); } };

const A = `t_find_a_${Date.now()}`; const B = `t_find_b_${Date.now()}`;
const human = { kind: 'human' as const, id: 'alice' }; const agent = { kind: 'agent' as const, id: 'sec' };
const svc = new FindingsService(new PgFindingsStore(db));
const store = new PgFindingsStore(db);
let reachable = true;

beforeAll(async () => {
  client = new pg.Client({ connectionString: URL, connectionTimeoutMillis: 3000 });
  try { await client.connect(); } catch { reachable = false; return; }
  await client.query('BEGIN');
  await client.query(readFileSync(MIGRATION, 'utf8'));
});
afterAll(async () => { if (reachable) { await client.query('ROLLBACK'); await client.end(); } });

describe('findings lifecycle (Postgres, 0027, rolled back)', () => {
  it('report → dedupe → retest → fixed → regressed, persisted', async () => {
    if (!reachable) return;
    const base = { workItemId: 'wi_f1', source: 'security_scan' as const, category: 'injection', severity: 'critical' as const, title: 'SQLi', fingerprint: 'fp1' };
    const a = await svc.report(A, { ...base, evidenceIds: ['ev_a'] }, agent);
    const b = await svc.report(A, { ...base, evidenceIds: ['ev_b'] }, agent);
    expect(b.merged).toBe(true); expect(b.finding.evidenceIds).toEqual(['ev_a', 'ev_b']);
    expect(await svc.list(A, 'wi_f1')).toHaveLength(1);
    expect(await sqlState(svc.setDisposition(A, a.finding.findingId, { disposition: 'fixed' }, agent))).toBe('CONFLICT');
    await svc.recordRetest(A, a.finding.findingId, { result: 'not_reproduced', evidenceIds: ['ev_c'], commitSha: 'abc' }, agent);
    expect((await svc.setDisposition(A, a.finding.findingId, { disposition: 'fixed' }, agent)).verificationStatus).toBe('fix_verified');
    const reg = await svc.recordRetest(A, a.finding.findingId, { result: 'still_present', evidenceIds: ['ev_d'], runAt: '2099-01-01T00:00:00Z' }, agent);
    expect(reg.finding).toMatchObject({ disposition: 'open', verificationStatus: 'regressed' });
    const stored = await svc.get(A, a.finding.findingId);
    expect(stored).toMatchObject({ disposition: 'open', verificationStatus: 'regressed', counterevidenceIds: ['ev_c'] });
    expect((await svc.retests(A, a.finding.findingId)).map((r) => r.result)).toEqual(['not_reproduced', 'still_present']);
    expect(await svc.blocking(A, { workItemId: 'wi_f1' })).toHaveLength(1);
    const fp = await svc.setDisposition(A, a.finding.findingId, { disposition: 'false_positive', reason: 'fixture' }, human);
    expect((await svc.get(A, fp.findingId))?.dispositionReason).toBe('fixture');
  });

  it('RLS isolates tenants; DB constraints back the code rules', async () => {
    if (!reachable) return;
    const { finding } = await svc.report(A, { workItemId: 'wi_f2', source: 'review', category: 'x', severity: 'high', title: 't', fingerprint: 'fp2', evidenceIds: ['ev_x'] }, agent);
    expect(await svc.get(B, finding.findingId)).toBeNull();
    expect(await svc.list(B, 'wi_f2')).toHaveLength(0);
    // ≥1 evidence id per retest (CHECK)
    expect(await sqlState(store.runInTx(A, (ctx) => store.insertRetest(ctx, { retestId: 'frt_x', tenantId: A, findingId: finding.findingId, result: 'inconclusive', evidenceIds: [], runAt: new Date().toISOString(), actor: 'agent:x' })))).toBe('23514');
    // judgement dispositions need a human + reason (CHECK), fixed needs fix_verified (CHECK)
    expect(await sqlState(store.runInTx(A, (ctx) => store.update(ctx, { ...finding, disposition: 'wont_fix', dispositionBy: 'agent:x', dispositionReason: 'r' })))).toBe('23514');
    expect(await sqlState(store.runInTx(A, (ctx) => store.update(ctx, { ...finding, disposition: 'fixed' })))).toBe('23514');
    // duplicate fingerprint (UNIQUE)
    expect(await sqlState(store.runInTx(A, (ctx) => store.insert(ctx, { ...finding, findingId: 'fnd_dup' })))).toBe('23505');
    // retests are append-only (trigger)
    const { retest } = await svc.recordRetest(A, finding.findingId, { result: 'inconclusive', evidenceIds: ['ev_y'] }, agent);
    expect(await sqlState(db.withTenant(A, (tx) => tx.query('UPDATE evidence.finding_retests SET result = $2 WHERE retest_id = $1', [retest.retestId, 'not_reproduced'])))).toBe('42501');
    // cross-tenant write refused by RLS WITH CHECK
    expect(await sqlState(store.runInTx(A, (ctx) => store.insert(ctx, { ...finding, findingId: 'fnd_b', tenantId: B, fingerprint: 'fpb' })))).toBe('42501');
  });
});
