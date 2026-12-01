/**
 * Context & Models over the real app (Fastify inject, real Postgres + RLS) with fake AI / Model Gateway / Tool Gateway
 * clients: templates (versions, activate, revert to default, diff), manifests + preview (contract built from a real
 * task), routing changes (staging applies at once; production waits for an Inbox approval by another approver and is
 * then applied by the approval hook), provider credentials (write-only views, prod approvals), usage analytics (cost per
 * verified task), RBAC, tenant isolation (API + database), events on the hash chain.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule, configureApp, createAdapter } from '../src/app.module.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { testConfig } from '../src/config/config.js';
import type { ContextInspectionAi, GatewayAdminResponse, GatewayProviderView, ModelGatewayAdmin, PreviewRequest, ToolCatalog } from '../src/context-models/clients.js';
import { CM_AI, CM_GATEWAY, CM_TOOLS } from '../src/context-models/context-models.module.js';
import { ContextModelsService } from '../src/context-models/context-models.service.js';
import { Db } from '../src/db/db.js';
import { InMemoryOutboxSink } from '../src/events/outbox.js';
import { GUARD_CLIENT, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

vi.setConfig({ testTimeout: 30_000 }); // approval hooks reconcile asynchronously; the full suite runs in parallel

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0021_context_models_credentials.sql'`)).rowCount === 1; } catch { return false; } finally { await db.close(); }
})();

class FakeAi implements ContextInspectionAi {
  calls: PreviewRequest[] = [];
  invalid = false;
  async preview(r: PreviewRequest) {
    this.calls.push(r);
    return { manifest: { manifest_id: `cm_${this.calls.length}`, task_id: r.contract.taskId, template_id: 'developer.feature', template_version: 1, template_source: r.draft ? 'draft' : 'default', digest: 'd1' }, package: { packageId: 'ctx_1', digest: 'd1', tokens: 10, slots: [] } };
  }
  async validateTemplate() { return this.invalid ? { ok: false, errors: ['python says no'] } : { ok: true, errors: [] }; }
}

class FakeGateway implements ModelGatewayAdmin {
  active: { version: number; override: Record<string, unknown> } | null = null;
  providersByTenant = new Map<string, Map<string, GatewayProviderView>>();
  async deployments() { return { deployments: [{ id: 'anthropic/claude-sonnet-5-5', health: { status: 'healthy' } }], tiers: { 'msn-balanced': ['claude-sonnet'] } }; }
  async routing() { return { active: this.active }; }
  async validate(_t: string, o: Record<string, unknown>) {
    const bad = JSON.stringify(o).includes('ghost');
    return { ok: !bad, errors: bad ? ["tier 'msn-balanced' references unknown model 'ghost'"] : [], warnings: [], hash: 'h', effective: {} };
  }
  async put(_t: string, b: { override: Record<string, unknown>; expected_version?: number }): Promise<GatewayAdminResponse> {
    const cur = this.active?.version ?? 0;
    if (b.expected_version !== undefined && b.expected_version !== cur) return { status: 409, body: { error: { message: 'conflict', current_version: cur } } };
    this.active = { version: cur + 1, override: b.override };
    return { status: 200, body: { version: cur + 1 } };
  }
  private map(t: string) { let m = this.providersByTenant.get(t); if (!m) { m = new Map(); this.providersByTenant.set(t, m); } return m; }
  async providers(t: string) { return [...this.map(t).values()]; }
  async putProvider(t: string, id: string, b: Record<string, unknown>) {
    const cur = this.map(t).get(id);
    const v: GatewayProviderView = cur ? { ...cur } : { providerId: id, kind: String(b.kind), apiBase: null, region: null, enabled: false, hasCredential: false, credentialUpdatedAt: null, lastTest: null, pending: null };
    if (b.pending) v.pending = { op: 'set', version: (cur?.pending?.version ?? 1) + 1, requestedBy: String(b.actor), requestedAt: 'now', approvalId: null };
    else Object.assign(v, { kind: b.kind, enabled: true, hasCredential: true, credentialUpdatedAt: '2026-12-01T00:00:00Z' });
    this.map(t).set(id, v);
    return v;
  }
  async providerAction(t: string, id: string, action: string, b: Record<string, unknown>) {
    const v = this.map(t).get(id) ?? { providerId: id, kind: 'openai', apiBase: null, region: null, enabled: true, hasCredential: false, credentialUpdatedAt: null, lastTest: null, pending: null };
    if (action === 'approval' && v.pending) v.pending = { ...v.pending, approvalId: String(b.approval_id) };
    if (action === 'activate' && v.pending) { Object.assign(v, { hasCredential: v.pending.op === 'set', enabled: true, credentialUpdatedAt: '2026-12-02T00:00:00Z' }); v.pending = null; }
    if (action === 'discard') v.pending = null;
    if (action === 'clear') { if (b.pending) v.pending = { op: 'clear', version: 9, requestedBy: 'x', requestedAt: 'now', approvalId: null }; else v.hasCredential = false; }
    if (action === 'test') v.lastTest = { ok: true, detail: 'answered', latencyMs: 12, at: '2026-12-01T00:00:00Z' };
    this.map(t).set(id, v);
    return v;
  }
}

const fakeTools: ToolCatalog = {
  async catalog() {
    return { hiddenToolsets: ['scm_write'], tools: [
      { toolId: 'mcp.docs.search', capability: 'mcp.docs.search', version: '1', summary: 's', toolset: 'mcp', riskLevel: 'low', sideEffectClass: 'SE0', effects: [], backends: [{ backend: 'mcp_docs', status: 'unhealthy', checkedAt: '2026-12-01T00:00:00Z', errorCode: 'TIMEOUT', detail: null, itemCount: 0, kind: 'mcp' }] },
      { toolId: 'mcp.docs.read', capability: 'mcp.docs.read', version: '1', summary: 's', toolset: 'mcp', riskLevel: 'low', sideEffectClass: 'SE0', effects: [], backends: [{ backend: 'mcp_docs', status: 'healthy', checkedAt: '2026-11-30T00:00:00Z', errorCode: null, detail: null, itemCount: 2, kind: 'mcp' }] },
      { toolId: 'web.fetch', capability: 'web.fetch', version: '1', summary: 's', toolset: 'core', riskLevel: 'low', sideEffectClass: 'SE0', effects: [], backends: [{ backend: 'web_fetch', status: 'healthy', checkedAt: null, errorCode: null, detail: null, itemCount: 1, kind: 'connector' }] },
    ] };
  },
};

describe.skipIf(!up)('Context & Models (REST + tRPC, real Postgres)', () => {
  let app: NestFastifyApplication; let db: Db; let A = ''; let B = '';
  const ai = new FakeAi(); const gw = new FakeGateway();
  const inject = async (method: string, url: string, token: string, body?: unknown) => {
    const res = await app.getHttpAdapter().getInstance().inject({ method: method as 'GET', url, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
    return { status: res.statusCode, json: JSON.parse(res.body || 'null') };
  };
  const sys = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

  beforeAll(async () => {
    A = uniqueTenant('cma'); B = uniqueTenant('cmb');
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-cm-')),
      MSN_AUTH_DEV_TOKENS: [`cA=${A}:ann:admin`, `cL=${A}:leo:lead`, `cM=${A}:mia:member`, `cV=${A}:vic:viewer`, `cP=${A}:pat:approver`, `cB=${B}:bob:admin`].join(','),
    });
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg).overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient()).overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(CM_AI).useValue(ai).overrideProvider(CM_GATEWAY).useValue(gw).overrideProvider(CM_TOOLS).useValue(fakeTools)
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    db = new Db(DB_URL, 'aeip_app', 2);
  });
  afterAll(async () => {
    if (db) {
      for (const t of ['ctx.templates', 'ctx.manifests', 'llm.usage', 'llm.routing_changes']) await sys(`DELETE FROM ${t} WHERE tenant_id = ANY($1)`, [[A, B]]);
      await db.close();
    }
    await app?.close();
  });

  const doc = (title: string) => ({ template_id: 'qa.default', version: 1, agent_role: 'qa', task_type: 'default', title, profile: 'standard', token_budget: 32000, reserve_share: 0.2, system_share: 0.1,
    sources: [{ source: 'requirement', priority: 100, budget_share: 0.2, required: true, compression: 'none' }, { source: 'code', priority: 90, budget_share: 0.4 }] });

  it('templates: defaults listed; lead creates + activates versions; diff; revert to default; RBAC; tenant isolation; events', async () => {
    const list = await inject('GET', '/v1/context-models/templates', 'cV');
    expect(list.status).toBe(200);
    const qa = list.json.items.find((x: { templateId: string }) => x.templateId === 'qa.default');
    expect(qa).toMatchObject({ activeSource: 'default', defaultVersion: 1, tenantVersions: 0 });
    expect((await inject('POST', '/v1/context-models/templates/qa.default/versions', 'cM', { doc: doc('x') })).status).toBe(403);
    const bad = await inject('POST', '/v1/context-models/templates/qa.default/versions', 'cL', { doc: { ...doc('x'), system_share: 0.9 } });
    expect(bad.status).toBe(400);
    const v2 = await inject('POST', '/v1/context-models/templates/qa.default/versions', 'cL', { doc: doc('QA tenant v2'), changeNote: 'tighter', activate: true });
    expect(v2.status).toBe(201);
    expect(v2.json).toMatchObject({ version: 2, status: 'active' });
    const v3 = await inject('POST', '/v1/context-models/templates/qa.default/versions', 'cL', { doc: doc('QA tenant v3') });
    expect(v3.json).toMatchObject({ version: 3, status: 'draft' });
    const got = await inject('GET', '/v1/context-models/templates/qa.default', 'cV');
    expect(got.json.active).toEqual({ version: 2, source: 'tenant' });
    expect(got.json.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([[3, 'draft'], [2, 'active'], [1, 'available']]);
    const diff = await inject('GET', '/v1/context-models/templates/qa.default/diff?from=2&to=3', 'cV');
    expect(diff.json.changes).toEqual([{ path: 'title', from: 'QA tenant v2', to: 'QA tenant v3' }]);
    expect((await inject('POST', '/v1/context-models/templates/qa.default/activate', 'cL', { version: 3 })).json).toMatchObject({ activeVersion: 3, changed: true });
    expect((await inject('POST', '/v1/context-models/templates/qa.default/activate', 'cL', { version: 1 })).json).toMatchObject({ activeVersion: 1, source: 'default' });
    expect((await inject('GET', '/v1/context-models/templates/qa.default', 'cV')).json.active).toEqual({ version: 1, source: 'default' });
    // python cross-validation rejects → 400
    ai.invalid = true;
    expect((await inject('POST', '/v1/context-models/templates/qa.default/versions', 'cL', { doc: doc('y') })).status).toBe(400);
    ai.invalid = false;
    // tenant B sees only the defaults
    const other = (await inject('GET', '/v1/context-models/templates/qa.default', 'cB')).json;
    expect(other.versions.map((v: { version: number }) => v.version)).toEqual([1]);
    // database: RLS hides A's rows from B, and a document version is immutable
    const rows = await db.withTenant(B, (tx) => tx.query('SELECT count(*)::int AS n FROM ctx.templates WHERE tenant_id = $1', [A]));
    expect(rows.rows[0]).toEqual({ n: 0 });
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE ctx.templates SET doc = '{}'::jsonb`))).rejects.toThrow();
    const ev = await sys(`SELECT event_type FROM events.event_log WHERE tenant_id = $1 AND event_type LIKE 'context.%' ORDER BY seq`, [A]);
    expect(ev.rows.map((r) => r.event_type)).toEqual(['context.template_version_created', 'context.template_activated', 'context.template_version_created', 'context.template_activated', 'context.template_activated']);
  });

  it('manifests: list / get / tenant isolation; preview builds the contract from the platform task', async () => {
    await sys(`INSERT INTO ctx.manifests (manifest_id, tenant_id, task_id, run_id, kind, package_ref, digest, agent_role, task_type, template_id, template_version, template_source, profile,
      token_budget, tokens_used, reserve, included_count, dropped_count, sources, items, dropped, ledger, created_by) VALUES
      ($1, $2, 'T-cm-1', 'run_1', 'build', 'ctx_1', 'dg', 'developer', 'feature', 'developer.feature', 1, 'default', 'standard', 16000, 900, 3200, 1, 1,
       '[{"source":"requirement","enabled":true,"priority":100,"budget":1900,"used":80,"items":1,"dropped":0,"required":true}]',
       '[{"source":"requirement","slot":"task","ref":"task://T-cm-1","item_id":"task://T-cm-1","version":null,"score":1,"tokens":80,"transform":null,"required":true,"trust":"approved","framing":"instruction","content_hash":"h","why":"task contract","preview":"Task T-cm-1","redactions":0}]',
       '[{"source":"code","slot":"code","ref":"code://a.ts","reason":"source_budget","tokens":500,"score":0.4,"detail":"budget"}]', '[]', 'agent:developer')`, [`cm_${A}`, A]);
    const l = await inject('GET', '/v1/context-models/manifests?taskId=T-cm-1', 'cV');
    expect(l.json.items).toEqual([expect.objectContaining({ manifestId: `cm_${A}`, includedCount: 1, droppedCount: 1, runId: 'run_1' })]);
    const m = await inject('GET', `/v1/context-models/manifests/cm_${A}`, 'cV');
    expect(m.json.items[0]).toMatchObject({ why: 'task contract', tokens: 80 });
    expect(m.json.dropped[0]).toMatchObject({ reason: 'source_budget' });
    expect((await inject('GET', `/v1/context-models/manifests/cm_${A}`, 'cB')).status).toBe(404);
    expect((await inject('GET', '/v1/context-models/manifests?runId=run_1', 'cB')).json.items).toEqual([]);
    expect((await inject('GET', '/v1/context-models/tasks', 'cV')).json.items[0]).toMatchObject({ taskId: 'T-cm-1', manifests: 1 });
    // preview: real task row (work item + workflow + task) → contract handed to the context engine
    const wi = `wi_${A}`; const wf = `wf_${A}`;
    await db.withTenant(A, async (tx) => {
      await tx.query(`INSERT INTO work.work_items (work_item_id, tenant_id, project_id, kind, title, risk_tier, risk_decided_by, autonomy, status, created_by) VALUES ($1,$2,'prj-x','feature','Login','T2','rule','L1','in_progress','u')`, [wi, A]);
      await tx.query(`INSERT INTO work.workflows (workflow_id, tenant_id, work_item_id, spec_id, spec_version, descriptor, profile_hash, temporal_workflow_id, status) VALUES ($1,$2,$3,'s',1,'{}','p','tw','running')`, [wf, A, wi]);
      await tx.query(`INSERT INTO work.tasks (task_id, tenant_id, workflow_id, work_item_id, node_id, title, node_kind, role, side_effect_class, effect_policy, contract, status, budget, ownership_paths)
        VALUES ($1,$2,$3,$4,'n1','Implement login','agent','developer','SE1','{}', $5::jsonb, 'running', '{"tokens": 20000}', '{src/auth/**}')`,
        [`T-cm-2-${A}`, A, wf, wi, JSON.stringify({ contract: { goal: 'JWT login', acceptance: [{ ac_id: 'AC1', statement: 'token issued' }], memory_profile: 'developer.feature' } })]);
    });
    expect((await inject('POST', '/v1/context-models/preview', 'cV', { taskId: `T-cm-2-${A}` })).status).toBe(403);
    const p = await inject('POST', '/v1/context-models/preview', 'cM', { taskId: `T-cm-2-${A}`, persist: true });
    expect(p.status).toBe(201);
    const sent = ai.calls.at(-1)!;
    expect(sent.contract).toMatchObject({ role: 'AGENT_ROLE_DEVELOPER', goal: 'JWT login', acceptance: [{ acId: 'AC1', statement: 'token issued' }], memoryProfile: 'developer.feature', riskTier: 'RISK_TIER_T2', scope: { tenantId: A, projectId: 'prj-x' }, budget: { tokens: 20000 } });
    expect(sent.touchedPaths).toEqual(['src/auth/**']);
    expect(sent.persist).toBe(true);
    expect((await inject('POST', '/v1/context-models/preview', 'cM', { taskId: `T-cm-2-${A}`, draft: { nope: 1 } })).status).toBe(400);
    expect((await inject('POST', '/v1/context-models/preview', 'cB', { taskId: `T-cm-2-${A}` })).status).toBe(404);
    const ev = await sys(`SELECT count(*)::int AS n FROM events.event_log WHERE tenant_id = $1 AND event_type = 'context.preview_recorded'`, [A]);
    expect(ev.rows[0].n).toBe(1);
    // usage: one verified task, one failed task, unattributed spend
    await db.withTenant(A, async (tx) => {
      await tx.query(`UPDATE work.tasks SET verification_status = 'verified' WHERE task_id = $1`, [`T-cm-2-${A}`]);
      const ins = `INSERT INTO llm.usage (usage_id, tenant_id, request_id, task_id, agent_role, endpoint, requested_model, logical_model, deployment, tokens_in, tokens_out, cost_usd, latency_ms, status, error_class, cache_hit)
        VALUES ($1,$2,$1,$3,$4,'chat','msn-balanced',$5,$6,100,10,$7,$8,$9,$10,$11)`;
      await tx.query(ins, ['u1', A, `T-cm-2-${A}`, null, 'claude-sonnet', 'anthropic/claude-sonnet-5-5', 0.5, 100, 'ok', null, true]);
      await tx.query(ins, ['u2', A, `T-cm-2-${A}`, null, 'claude-sonnet', 'anthropic/claude-sonnet-5-5', 0.25, 300, 'ok', null, false]);
      await tx.query(ins, ['u3', A, 'T-other', 'qa', 'gpt', 'openai/gpt-4.1', 0.25, 0, 'unavailable', 'transient', false]);
      await tx.query(ins, ['u4', A, null, 'planner', 'gpt', 'openai/gpt-4.1', 1.0, 50, 'rate_limited', 'rate_limit', false]);
    });
    const u = (await inject('GET', '/v1/context-models/usage?days=7', 'cV')).json;
    expect(u.totals).toMatchObject({ calls: 4, errors: 2, rateLimited: 1, costUsd: 2, cacheHits: 1, errorRate: 0.5 });
    expect(u.costPerVerifiedTaskUsd).toBe(1); // (0.75 + 0.25) task spend / 1 verified
    expect(u.avgVerifiedTaskCostUsd).toBe(0.75);
    expect(u.tasks).toMatchObject({ tasksWithUsage: 2, verifiedTasks: 1, unattributedSpendUsd: 1 });
    const sonnet = u.byModel.find((x: { key: string }) => x.key === 'claude-sonnet');
    expect(sonnet).toMatchObject({ calls: 2, costUsd: 0.75, p50Ms: 200, p90Ms: 280 });
    expect(u.byAgent.map((x: { key: string }) => x.key).sort()).toEqual(['developer', 'planner', 'qa']); // role falls back to the task's role
    expect(u.byProject.find((x: { key: string }) => x.key === 'prj-x')).toMatchObject({ calls: 2 });
    expect(u.errorClasses.map((x: { key: string }) => x.key).sort()).toEqual(['rate_limit', 'transient']);
    expect((await inject('GET', '/v1/context-models/usage?days=7', 'cB')).json.totals.calls).toBe(0);
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE llm.usage SET cost_usd = 0`))).rejects.toThrow();
  });

  it('routing: staging applies at once; production waits for an Inbox approval and is applied by the hook', async () => {
    expect((await inject('POST', '/v1/context-models/routing-changes', 'cL', { environment: 'staging', override: {}, summary: 'noop' })).status).toBe(403);
    expect((await inject('POST', '/v1/context-models/routing-changes', 'cA', { environment: 'staging', override: { tiers: { 'msn-balanced': ['ghost'] } }, summary: 'bad' })).status).toBe(400);
    const s = await inject('POST', '/v1/context-models/routing-changes', 'cA', { environment: 'staging', override: { tiers: { 'msn-balanced': ['gpt-4.1'] } }, summary: 'gpt first' });
    expect(s.json).toMatchObject({ status: 'applied', appliedVersion: 1 });
    const p = await inject('POST', '/v1/context-models/routing-changes', 'cA', { environment: 'production', override: { disabled_deployments: ['openai/gpt-4.1'] }, summary: 'disable gpt' });
    expect(p.json).toMatchObject({ status: 'pending_approval', baseVersion: 1 });
    expect(p.json.inboxItemId).toBeTruthy();
    expect((await inject('POST', `/v1/context-models/routing-changes/${p.json.changeId}:apply`, 'cA')).status).toBe(428);
    const ap = await sys('SELECT package_hash FROM evidence.approvals WHERE approval_id = $1', [p.json.approvalId]);
    expect((await inject('POST', `/v1/inbox/${p.json.inboxItemId}:decide`, 'cA', { decision: 'approve', rationale: 'mine', packageHash: ap.rows[0].package_hash })).status).toBe(403); // requester
    expect((await inject('POST', `/v1/inbox/${p.json.inboxItemId}:decide`, 'cP', { decision: 'approve', rationale: 'ok', packageHash: ap.rows[0].package_hash })).status).toBeLessThan(300);
    let applied: { status: string; appliedVersion: number | null } | undefined;
    for (let i = 0; i < 200 && applied?.status !== 'applied'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      applied = (await inject('GET', '/v1/context-models/routing-changes', 'cV')).json.items.find((x: { changeId: string }) => x.changeId === p.json.changeId);
    }
    expect(applied).toMatchObject({ status: 'applied', appliedVersion: 2 });
    expect(gw.active?.override).toEqual({ disabled_deployments: ['openai/gpt-4.1'] });
    // each change is made against the active version the gateway reports at request time
    const stale = await inject('POST', '/v1/context-models/routing-changes', 'cA', { environment: 'staging', override: {}, summary: 'stale one' });
    expect(stale.json.status).toBe('applied');
    gw.active = { version: 99, override: {} };
    const late = await inject('POST', '/v1/context-models/routing-changes', 'cA', { environment: 'staging', override: { note: 'x' }, summary: 'raced' });
    expect(late.json.status).toBe('applied');
    const ev = await sys(`SELECT event_type FROM events.event_log WHERE tenant_id = $1 AND event_type LIKE 'model.routing%' ORDER BY seq`, [A]);
    expect(ev.rows.map((r) => r.event_type)).toEqual(expect.arrayContaining(['model.routing_change_requested', 'model.routing_change_applied']));
    expect((await inject('GET', '/v1/context-models/routing-changes', 'cB')).json.items).toEqual([]);
    const reg = await inject('GET', '/v1/context-models/models', 'cV');
    expect(reg.json.deployments.deployments[0].health.status).toBe('healthy');
  });

  it('provider credentials (binding contract): write-only views, RBAC, prod approval, audit events', async () => {
    expect((await inject('GET', '/v1/context-models/providers', 'cV')).status).toBe(403);
    expect((await inject('PUT', '/v1/context-models/providers/openai', 'cL', { kind: 'openai', secret: 'sk-1234567890' })).status).toBe(403);
    const set = await inject('PUT', '/v1/context-models/providers/openai', 'cA', { kind: 'openai', secret: 'sk-1234567890' });
    expect(set.status).toBe(200);
    expect(set.json).toEqual({ providerId: 'openai', kind: 'openai', apiBase: null, region: null, enabled: true, hasCredential: true, credentialUpdatedAt: '2026-12-01T00:00:00Z', lastTest: null, pendingApproval: null });
    expect(JSON.stringify((await inject('GET', '/v1/context-models/providers', 'cM')).json)).not.toContain('sk-1234567890');
    expect((await inject('PUT', '/v1/context-models/providers/bed', 'cA', { kind: 'bedrock', secret: 'flat' })).status).toBe(400);
    expect((await inject('POST', '/v1/context-models/providers/openai:test', 'cA')).json.lastTest).toMatchObject({ ok: true, latencyMs: 12 });
    expect((await inject('POST', '/v1/context-models/providers/openai:clear', 'cA')).json.hasCredential).toBe(false);
    // prod: the change waits for an Inbox approval
    const svc = app.get(ContextModelsService) as unknown as { d: { credentialApprovals?: boolean } };
    svc.d.credentialApprovals = true;
    try {
      const pend = await inject('PUT', '/v1/context-models/providers/anthropic', 'cA', { kind: 'anthropic', secret: 'sk-ant-123456789' });
      expect(pend.json.hasCredential).toBe(false);
      expect(pend.json.pendingApproval?.inboxItemId).toBeTruthy();
      const item = await sys('SELECT i.approval_id, a.package_hash, i.payload::text AS payload FROM exec.inbox_items i JOIN evidence.approvals a ON a.approval_id = i.approval_id WHERE i.item_id = $1', [pend.json.pendingApproval.inboxItemId]);
      expect(item.rows[0].payload).not.toContain('sk-ant-123456789');
      await inject('POST', `/v1/inbox/${pend.json.pendingApproval.inboxItemId}:decide`, 'cP', { decision: 'approve', rationale: 'rotate', packageHash: item.rows[0].package_hash });
      let v: { hasCredential: boolean; pendingApproval: unknown } | undefined;
      for (let i = 0; i < 200 && !v?.hasCredential; i++) {
        await new Promise((r) => setTimeout(r, 100));
        v = (await inject('GET', '/v1/context-models/providers', 'cM')).json.find((x: { providerId: string }) => x.providerId === 'anthropic');
      }
      expect(v).toMatchObject({ hasCredential: true, pendingApproval: null });
    } finally { svc.d.credentialApprovals = false; }
    // the activation event is written right after the gateway call: wait for it (the hook runs asynchronously)
    const providerEvents = () => sys(`SELECT event_type FROM events.event_log WHERE tenant_id = $1 AND event_type LIKE 'model.provider%' ORDER BY seq`, [A]);
    let ev = await providerEvents();
    for (let i = 0; i < 200 && !ev.rows.some((r) => r.event_type === 'model.provider_credential_activated'); i++) { await new Promise((r) => setTimeout(r, 100)); ev = await providerEvents(); }
    expect(ev.rows.map((r) => r.event_type)).toEqual(['model.provider_credential_set', 'model.provider_tested', 'model.provider_credential_cleared', 'model.provider_credential_change_requested', 'model.provider_credential_activated']);
  });

  it('tool registry + MCP server health (worst backend status wins)', async () => {
    const t = (await inject('GET', '/v1/context-models/tools', 'cV')).json;
    expect(t.tools).toHaveLength(3);
    expect(t.mcpServers).toEqual([{ backend: 'mcp_docs', server: 'docs', tools: 2, status: 'unhealthy', checkedAt: '2026-12-01T00:00:00Z', errorCode: 'TIMEOUT' }]);
  });
});
