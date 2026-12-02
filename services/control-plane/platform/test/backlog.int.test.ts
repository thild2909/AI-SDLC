/** Product backlog (0037) e2e: REST + tRPC against the real Postgres (hierarchy, priority, dependencies, attachments, tree). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();
const b64 = (s: string) => Buffer.from(s).toString('base64');

describe.skipIf(!up)('product backlog e2e', () => {
  let h: Harness;
  let prj = '';
  beforeAll(async () => {
    h = await startHarness();
    prj = `bl-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Backlog', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
  });
  afterAll(async () => { await h?.close(); });

  const create = (body: Record<string, unknown>, token = 'tokA') => h.inject('POST', '/v1/work-items', { token, body: { projectId: prj, kind: 'feature', ...body } });
  let epic = ''; let feat = ''; let s1 = ''; let s2 = '';

  it('epic / feature are planning containers (no orchestrator submission); stories are submitted', async () => {
    const before = h.orchestrator.submitted.length;
    const e = await create({ title: 'Checkout revamp', description: 'Goal: halve checkout time', level: 'epic', priority: 'must', valueScore: 90 });
    expect(e.status).toBe(201);
    expect(e.json).toMatchObject({ level: 'epic', priority: 'must', valueScore: 90, parentWorkItemId: null, orchestration: null, backlog: { rollup: { status: 'empty' } } });
    epic = e.json.workItemId;
    const f = await create({ title: 'Wallet payments', level: 'feature', parentWorkItemId: epic, priority: 'should' });
    expect(f.json).toMatchObject({ level: 'feature', parentWorkItemId: epic, orchestration: null });
    feat = f.json.workItemId;
    expect(h.orchestrator.submitted.length).toBe(before);
    const s = await create({ title: 'Apple Pay', description: 'Pay with Apple Pay', parentWorkItemId: feat, priority: 'could' });
    expect(s.json).toMatchObject({ level: 'story', parentWorkItemId: feat, orchestration: { status: 'submitted' }, backlog: { parent: { workItemId: feat, level: 'feature' } } });
    s1 = s.json.workItemId;
    expect(h.orchestrator.submitted.at(-1)).toMatchObject({ workItemId: s1 });
    // the PRD / goal of the parent chain (feature, then epic) reaches the story, delimited as untrusted
    const sentDesc = h.orchestrator.submitted.at(-1)!.description;
    expect(sentDesc.startsWith('Pay with Apple Pay\n\n=== Parent backlog goals (PRD) ===')).toBe(true);
    expect(sentDesc).toContain(`<<<BEGIN UNTRUSTED PARENT GOAL 1 | feature ${feat}>>>\nWallet payments`);
    expect(sentDesc).toContain(`<<<BEGIN UNTRUSTED PARENT GOAL 2 | epic ${epic}>>>\nCheckout revamp\n\nGoal: halve checkout time`);
    // :start of a container is refused
    expect((await h.inject('POST', `/v1/work-items/${epic}:start`, { token: 'tokA' })).json).toMatchObject({ status: 400, code: 'BAD_INPUT' });
  });

  it('story with attachments + dependencies: sources stored before submission, description carries delimited untrusted documents', async () => {
    const r = await create({
      title: 'Google Pay', description: 'Pay with Google Pay', parentWorkItemId: feat, priority: 'must', dependsOn: [s1],
      attachments: [
        { filename: 'kickoff.md', contentType: 'text/markdown', contentBase64: b64('# Kickoff\nGoogle Pay must work on Android 12+'), sourceKind: 'meeting_notes' },
        { filename: 'brief.pdf', contentType: 'application/pdf', contentBase64: b64('%PDF-1.4 fake') },
      ],
    });
    expect(r.status).toBe(201);
    s2 = r.json.workItemId;
    // s1 is not done: the story is held by its dependency (0038), not submitted; :start is refused while it is open
    expect(r.json.orchestration).toMatchObject({ status: 'held_dependencies', lastError: `waiting for: ${s1}` });
    expect(h.orchestrator.submitted.at(-1)?.workItemId).not.toBe(s2);
    expect((await h.inject('POST', `/v1/work-items/${s2}:start`, { token: 'tokA' })).json).toMatchObject({ status: 400, code: 'BAD_INPUT' });
    expect(r.json.backlog).toMatchObject({ dependsOn: [s1], attachments: [{ filename: 'kickoff.md', textExtracted: true, sourceKind: 'meeting_notes' }, { filename: 'brief.pdf', textExtracted: false }] });
    // dependency dropped → :start submits it with its sources
    expect((await h.inject('PUT', `/v1/work-items/${s2}/dependencies`, { token: 'tokA', body: { dependsOn: [] } })).status).toBeLessThan(300);
    expect((await h.inject('POST', `/v1/work-items/${s2}:start`, { token: 'tokA' })).json.orchestration).toMatchObject({ status: 'submitted' });
    expect((await h.inject('PUT', `/v1/work-items/${s2}/dependencies`, { token: 'tokA', body: { dependsOn: [s1] } })).status).toBeLessThan(300); // restored for the next tests
    const sent = h.orchestrator.submitted.at(-1)!;
    expect(sent.workItemId).toBe(s2);
    expect(sent.description).toContain('Pay with Google Pay\n\n=== Requirement source documents ===');
    expect(sent.description).toContain('<<<BEGIN UNTRUSTED SOURCE DOCUMENT 1 of 1 | file: "kickoff.md" | type: text/markdown | kind: meeting_notes>>>\n# Kickoff\nGoogle Pay must work on Android 12+');
    expect(sent.description).toContain('"brief.pdf" (application/pdf)');
    // a bad attachment rejects the create before any work item exists
    const n = (await h.inject('GET', `/v1/work-items?projectId=${prj}`, { token: 'tokA' })).json.items.length;
    expect((await create({ title: 'bad', attachments: [{ filename: 'x.exe', contentBase64: b64('MZ') }] })).json).toMatchObject({ status: 400 });
    expect((await create({ title: 'bad dep', dependsOn: ['wi_nope'] })).status).toBe(404);
    expect((await h.inject('GET', `/v1/work-items?projectId=${prj}`, { token: 'tokA' })).json.items.length).toBe(n);
  });

  it('validation: invalid parents, other tenant / project', async () => {
    expect((await create({ title: 'x', level: 'epic', parentWorkItemId: epic })).json).toMatchObject({ status: 400 });
    expect((await create({ title: 'x', level: 'feature', parentWorkItemId: s1 })).json).toMatchObject({ status: 400 });
    expect((await create({ title: 'x', level: 'nope' })).json).toMatchObject({ status: 400 });
    expect((await create({ title: 'x', priority: 'urgent' })).json).toMatchObject({ status: 400 });
    expect((await h.inject('POST', '/v1/work-items', { token: 'tokB', body: { projectId: prj, kind: 'feature', title: 'x', parentWorkItemId: epic } })).status).toBe(404);
  });

  it('list filters by level / parent / roots; PATCH updates priority and parent; dependencies PUT rejects cycles', async () => {
    const lv = await h.inject('GET', `/v1/work-items?projectId=${prj}&level=story`, { token: 'tokA' });
    expect(lv.json.items.map((x: { workItemId: string }) => x.workItemId).sort()).toEqual([s1, s2].sort());
    const kids = await h.inject('GET', `/v1/work-items?parentWorkItemId=${feat}`, { token: 'tokA' });
    expect(kids.json.items).toHaveLength(2);
    const roots = await h.inject('GET', `/v1/work-items?projectId=${prj}&rootsOnly=true`, { token: 'tokA' });
    expect(roots.json.items.map((x: { workItemId: string }) => x.workItemId)).toEqual([epic]);
    const p = await h.inject('PATCH', `/v1/work-items/${s1}`, { token: 'tokA', body: { priority: 'must', valueScore: 12.5, parentWorkItemId: epic } });
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ priority: 'must', valueScore: 12.5, parentWorkItemId: epic });
    expect((await h.inject('PATCH', `/v1/work-items/${s1}`, { token: 'tokV', body: { priority: 'could' } })).status).toBe(403);
    expect((await h.inject('PATCH', `/v1/work-items/${s1}`, { token: 'tokA', body: {} })).status).toBe(400);
    expect((await h.inject('PATCH', `/v1/work-items/${epic}`, { token: 'tokA', body: { title: 'Checkout 2.0' } })).json.title).toBe('Checkout 2.0');
    const cyc = await h.inject('PUT', `/v1/work-items/${s1}/dependencies`, { token: 'tokA', body: { dependsOn: [s2] } });
    expect(cyc.json).toMatchObject({ status: 400 });
    expect(cyc.json.detail ?? cyc.json.title ?? '').toMatch(/cycle/);
    const ok = await h.inject('PUT', `/v1/work-items/${feat}/dependencies`, { token: 'tokA', body: { dependsOn: [s1] } });
    expect(ok.json).toEqual({ dependsOn: [s1], dependents: [] });
    expect((await h.inject('GET', `/v1/work-items/${s1}/dependencies`, { token: 'tokV' })).json).toEqual({ dependsOn: [], dependents: [feat, s2].sort() });
  });

  it('backlog tree with rollups (REST and tRPC)', async () => {
    const t = await h.inject('GET', `/v1/backlog?projectId=${prj}`, { token: 'tokV' });
    expect(t.status).toBe(200);
    expect(t.json.roots).toHaveLength(1);
    const e = t.json.roots[0];
    expect(e).toMatchObject({ level: 'epic', item: { workItemId: epic }, rollup: { status: 'not_started', stories: 2 } });
    // s1 (must) moved under the epic: children sorted by priority — s1 (must) before feature (should)
    expect(e.children.map((n: { item: { workItemId: string } }) => n.item.workItemId)).toEqual([s1, feat]);
    expect(e.children[1].children.map((n: { item: { workItemId: string } }) => n.item.workItemId)).toEqual([s2]);
    expect(e.children[1].dependsOn).toEqual([s1]);
    const q = encodeURIComponent(JSON.stringify(superjson.serialize({ rootId: feat })));
    const r = await h.inject('GET', `/trpc/backlog.tree?input=${q}`, { token: 'tokA' });
    expect(r.status).toBe(200);
    expect(superjson.deserialize<{ roots: Array<{ rollup: { stories: number } }> }>(r.json.result.data).roots[0]!.rollup.stories).toBe(1);
    expect((await h.inject('GET', `/v1/backlog`, { token: 'tokA' })).status).toBe(400);
    expect((await h.inject('GET', `/v1/backlog?rootId=${epic}`, { token: 'tokB' })).status).toBe(404);
  });

  it('attachments: upload, list, text, content, remove; RBAC and tenant isolation', async () => {
    const eml = 'From: pm@example.com\r\nSubject: Constraints\r\n\r\nNo card data may be stored.';
    const u = await h.inject('POST', `/v1/work-items/${epic}/attachments`, { token: 'tokA', body: { filename: 'constraints.eml', contentType: 'message/rfc822', contentBase64: b64(eml) } });
    expect(u.status).toBe(201);
    expect(u.json).toMatchObject({ filename: 'constraints.eml', sourceKind: 'email', textExtracted: true, textSource: 'platform' });
    expect(u.json).not.toHaveProperty('extractedText');
    const id = u.json.attachmentId;
    expect((await h.inject('GET', `/v1/work-items/${epic}/attachments`, { token: 'tokV' })).json.items).toHaveLength(1);
    const g = await h.inject('GET', `/v1/attachments/${id}`, { token: 'tokV' });
    expect(g.json.extractedText).toBe('From: pm@example.com\nSubject: Constraints\n\nNo card data may be stored.');
    const c = await h.inject('GET', `/v1/attachments/${id}/content`, { token: 'tokA' });
    expect(Buffer.from(c.json.contentBase64, 'base64').toString()).toBe(eml);
    expect((await h.inject('POST', `/v1/work-items/${epic}/attachments`, { token: 'tokV', body: { filename: 'a.txt', contentBase64: b64('x') } })).status).toBe(403);
    expect((await h.inject('POST', `/v1/work-items/${epic}/attachments`, { token: 'tokA', body: { filename: 'a.txt', contentType: 'text/plain', contentBase64: b64('%PDF-1.7') } })).status).toBe(400);
    expect((await h.inject('GET', `/v1/attachments/${id}`, { token: 'tokB' })).status).toBe(404);
    const m = await h.inject('POST', '/trpc/backlog.attachments.upload', { token: 'tokA', body: superjson.serialize({ workItemId: s1, attachment: { filename: 'notes.txt', contentBase64: b64('call notes') } }) });
    expect(m.status).toBe(200);
    expect((await h.inject('DELETE', `/v1/attachments/${id}`, { token: 'tokA' })).json).toEqual({ removed: true });
    expect((await h.inject('GET', `/v1/attachments/${id}`, { token: 'tokA' })).status).toBe(404);
  });

  it('start:false holds a story: sources attached afterwards reach the orchestrator on :start', async () => {
    const before = h.orchestrator.submitted.length;
    const r = await create({ title: 'PayPal', description: 'Pay with PayPal', parentWorkItemId: feat, start: false });
    expect(r.json.orchestration).toBeNull();
    expect(h.orchestrator.submitted.length).toBe(before);
    const id = r.json.workItemId;
    const big = 'Merchant onboarding notes. '.repeat(40_000); // > 1 MB of text: sent as its own upload, bounded in the prompt
    expect((await h.inject('POST', `/v1/work-items/${id}/attachments`, { token: 'tokA', body: { filename: 'onboarding.txt', contentBase64: b64(big) } })).status).toBe(201);
    const s = await h.inject('POST', `/v1/work-items/${id}:start`, { token: 'tokA' });
    expect(s.json.orchestration).toMatchObject({ status: 'submitted' });
    const d = h.orchestrator.submitted.at(-1)!.description;
    expect(d).toContain('kind: document>>>\nMerchant onboarding notes.');
    expect(d).toMatch(/\[\.\.\. truncated: 20000 of 200000 characters included\]/);
    expect(d.length).toBeLessThan('Pay with PayPal'.length + 20_000 + 1_500);
  });

  it('Product Agent decomposition: propose → review → accept selected (dependency hold) / dismiss; nothing created before acceptance', async () => {
    const f = await create({ title: 'Loyalty', description: 'Loyalty programme\n- Earn points\n- Redeem points\n- Points history', level: 'feature', parentWorkItemId: epic });
    const fid = f.json.workItemId;
    const p = await h.inject('POST', `/v1/work-items/${fid}:decompose`, { token: 'tokA', body: {} });
    expect(p.json).toMatchObject({ status: 'proposed', childLevel: 'story', decidedBy: 'rule', agentRunId: 'ar_fake' });
    expect(p.json.items.map((i: { title: string }) => i.title)).toEqual(['Earn points', 'Redeem points', 'Points history']);
    const pid = p.json.proposalId;
    expect((await h.inject('GET', `/v1/work-items/${fid}`, { token: 'tokA' })).json.backlog.children).toEqual([]);
    expect((await h.inject('GET', `/v1/work-items/${fid}/decompositions`, { token: 'tokA' })).json.items.map((x: { proposalId: string }) => x.proposalId)).toEqual([pid]);
    // viewers cannot accept; stories cannot be decomposed
    expect((await h.inject('POST', `/v1/work-items/${fid}/decompositions/${pid}:accept`, { token: 'tokV', body: { items: ['P-1'] } })).status).toBe(403);
    expect((await h.inject('POST', `/v1/work-items/${s1}:decompose`, { token: 'tokA', body: {} })).json).toMatchObject({ status: 400 });
    // accept P-1 and P-2 (P-2 depends on P-1 in the fake), with an edited title for P-2; P-3 stays unaccepted
    const before = h.orchestrator.submitted.length;
    const a = await h.inject('POST', `/v1/work-items/${fid}/decompositions/${pid}:accept`, { token: 'tokA', body: { items: ['P-2', 'P-1'], edits: { 'P-2': { title: 'Redeem points at checkout', priority: 'must' } } } });
    expect(a.status).toBe(200);
    expect(a.json.decomposition).toMatchObject({ status: 'accepted', decidedByPrincipal: 'user:ann' });
    const [c1, c2] = a.json.created as Array<{ ref: string; workItemId: string; orchestration: { status: string } }>;
    expect([c1!.ref, c2!.ref]).toEqual(['P-1', 'P-2']);
    expect(c1!.orchestration).toMatchObject({ status: 'submitted' });
    expect(c2!.orchestration).toMatchObject({ status: 'held_dependencies' }); // depends on the new P-1 story
    const d2 = (await h.inject('GET', `/v1/work-items/${c2!.workItemId}`, { token: 'tokA' })).json;
    expect(d2).toMatchObject({ title: 'Redeem points at checkout', level: 'story', parentWorkItemId: fid, priority: 'must', valueScore: 60, backlog: { dependsOn: [c1!.workItemId] } });
    expect(d2.description).toContain('Acceptance criteria (draft proposed by the Product Agent; review before delivery):');
    expect(h.orchestrator.submitted.length).toBe(before + 1);
    expect(h.orchestrator.submitted.at(-1)!.description).toContain('=== Parent backlog goals (PRD) ===');
    expect((await h.inject('POST', `/v1/work-items/${fid}/decompositions/${pid}:accept`, { token: 'tokA', body: { items: ['P-3'] } })).status).toBe(409);
    const p2 = await h.inject('POST', `/v1/work-items/${fid}:decompose`, { token: 'tokA', body: {} });
    expect((await h.inject('POST', `/v1/work-items/${fid}/decompositions/${p2.json.proposalId}:dismiss`, { token: 'tokA' })).json).toMatchObject({ status: 'dismissed' });
    expect((await h.inject('GET', `/v1/work-items/${fid}`, { token: 'tokA' })).json.backlog.children).toHaveLength(2);
  });
});
