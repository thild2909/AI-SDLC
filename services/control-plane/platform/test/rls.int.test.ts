/** RLS isolation across tenants for work / evidence / inbox / events, through the real aeip_app role. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { PgEventSink } from '../src/events/sink.js';
import { EvidenceService } from '../src/evidence/evidence.service.js';
import { PgEvidenceRepository } from '../src/evidence/pg-repo.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { PgInboxStore } from '../src/inbox/stores.js';
import { WorkEvidenceContextResolver } from '../src/work/context.js';
import { PgWorkStore } from '../src/work/pg-store.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const up = await dbAvailable();

describe.skipIf(!up)('RLS tenant isolation (Postgres)', () => {
  const db = new Db(DB_URL, 'aeip_app', 4);
  const events = new PgEventStore(db);
  const sink = new PgEventSink(events);
  const store = new PgWorkStore(db);
  const workItems = new WorkItemService(store, sink);
  const evidence = new EvidenceService(new PgEvidenceRepository(db), new WorkEvidenceContextResolver(store), undefined, sink);
  const inbox = new InboxService(new PgInboxStore(db), { events: sink });
  const A = uniqueTenant('rla'); const B = uniqueTenant('rlb');
  let wi = ''; let evId = ''; let itemId = '';

  beforeAll(async () => {
    wi = (await workItems.create(A, { projectId: 'p', kind: 'bug', title: 'secret bug', createdBy: 'user:a' }, { kind: 'human', id: 'a' })).workItemId;
    evId = (await evidence.record(A, { tenantId: 'IGNORED', projectId: 'p', subject: { kind: 'work_item', id: wi }, operation: 'lint', method: 'lint', result: 'passed', confidence: 'observed', authority: 'ci', producer: { principal: 'ci' } })).evidenceId;
    itemId = (await inbox.askQuestion(A, { requestedBy: 'o', workItemId: wi, question: { question: 'q?', options: [{ id: 'a', label: 'A' }], recommendedOptionId: 'a' } })).itemId;
  });
  afterAll(async () => { await db.close(); });

  it('work items are invisible to another tenant', async () => {
    expect((await workItems.get(A, wi)).title).toBe('secret bug');
    await expect(workItems.get(B, wi)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await workItems.list(B)).toEqual([]);
  });
  it('evidence: the tenant comes from the caller, never the payload; other tenants cannot read or bind it', async () => {
    expect((await evidence.get(A, evId))!.tenantId).toBe(A);
    expect(await evidence.get(B, evId)).toBeUndefined();
    await expect(evidence.bind(B, evId, { kind: 'task', id: 'x' }, 'proof')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('inbox items are invisible to another tenant', async () => {
    expect((await inbox.getItem(A, itemId)).kind).toBe('question');
    await expect(inbox.getItem(B, itemId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('the database itself refuses cross-tenant writes (WITH CHECK) and the app role cannot rewrite decisions', async () => {
    await expect(db.withTenant(B, (tx) => tx.query(`INSERT INTO work.work_items (work_item_id, tenant_id, project_id, kind, title, risk_tier, risk_decided_by, autonomy, status, created_by)
      VALUES ('wi_forged', $1, 'p', 'bug', 'x', 'T1', 'rule', 'L1', 'intake', 'x')`, [A]))).rejects.toMatchObject({ code: '42501' });
    const appendOnly = (await db.system((tx) => tx.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0058_audit_append_only.sql'`))).rowCount === 1;
    if (appendOnly) {
      // 0058: the event log is append-only in the database (privileges + trigger)
      await expect(db.withTenant(A, (tx) => tx.query('UPDATE events.event_log SET payload = $1::jsonb', ['{}']))).rejects.toMatchObject({ code: '42501' });
      expect((await events.verifyChain(A)).ok).toBe(true);
    } else {
      await expect(db.withTenant(A, (tx) => tx.query('UPDATE events.event_log SET payload = $1::jsonb', ['{}']))).resolves.toBeDefined(); // RLS allows own rows …
      const chain = await events.verifyChain(A);
      expect(chain.ok).toBe(false); // … but the hash chain exposes the edit
    }
    await expect(db.withTenant(A, (tx) => tx.query('DELETE FROM policy.decisions'))).rejects.toMatchObject({ code: '42501' });
  });
  it('event log and chain are per tenant', async () => {
    expect((await events.query(B)).length).toBe(0);
    expect((await events.verifyChain(B))).toMatchObject({ ok: true, checked: 0 });
  });
});
