/**
 * SDLC deliverables (src/deliverables): catalog, pure derivation of the 32 deliverables (ready / pending / missing /
 * not_applicable), renderers (markdown, mermaid, html escaping, script-free prototype), preview view data, the
 * idempotent source store, legacy fallbacks, the service and the gRPC capture hooks.
 */
import * as grpc from '@grpc/grpc-js';
import { describe, expect, it } from 'vitest';
import { CATALOG, DELIVERABLE_KINDS, STEPS } from '../src/deliverables/catalog.js';
import { VIEW, deriveDeliverables, parseFlow, type DeriveInput, type Deliverable, type SourceRecord, type Step, type CanvasViewData, type CodeViewData, type DashboardViewData, type DesignSystemViewData } from '../src/deliverables/derive.js';
import { escapeHtml, mdCell, mmLabel } from '../src/deliverables/render.js';
import { DeliverablesService, recordFromEvent, sourceFromHarnessCompletion } from '../src/deliverables/service.js';
import { InMemoryDeliverablesRepo, briefFromPackage, forwardStatus, harnessSourceFromSummary, repairTruncatedJson, specFromPackage, type DeliverableFacts } from '../src/deliverables/store.js';
import { codeView, designSystemSections, languageOf, safeColor, themeOf } from '../src/deliverables/views.js';
import type { QaReport } from '../src/evidence/qa-report.js';
import { ManualClock } from '../src/common/util.js';
import { PlatformGrpcServer, type GrpcDeps } from '../src/grpc/server.js';
import { jsonToStruct } from '../src/grpc/codec.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const WI = 'wi_1';
const at = '2026-12-02T10:00:00.000Z';
const src = (kind: SourceRecord['kind'], data: Record<string, unknown>, over: Partial<SourceRecord> = {}): SourceRecord => ({ kind, version: 1, status: 'approved', producedBy: 'product', data, createdAt: at, ...over });

const XSS = '<script>alert(1)</script>"\'&';
const spec = {
  spec_id: 'SPEC-wi_1', version: 2, goal: 'Users can reset their password',
  non_goals: ['SSO'], behaviors_ears: ['WHEN the user requests a reset THE system SHALL e-mail a link'],
  rules: ['BR-7: a reset link expires after 30 minutes', 'Only verified e-mails | can reset'],
  constraints: ['p95 < 300 ms'],
  acceptance: [
    { id: 'AC-1', statement: 'The reset page shows an e-mail form', given: 'a signed-out user', when: 'they open the reset page', then: 'an e-mail form is displayed', verification_methods: ['e2e'], min_proof_level: 3 },
    { id: 'AC-2', statement: 'A reset token is stored', verification_methods: ['unit_test'] },
  ],
  open_questions: [{ question_id: 'q2', text: 'Rate limit?', blocking: false }],
  requirements: [
    { id: 'BR-1', kind: 'business', text: 'Reduce support tickets for lost passwords', priority: 'must', source: 'brief' },
    { id: 'FR-1', kind: 'functional', text: 'Send a reset link | by e-mail', priority: 'must', acceptance_refs: ['AC-1'] },
    { id: 'NFR-1', kind: 'non_functional', text: 'Link delivery within 1 minute', priority: 'should' },
  ],
  answered: [{ question_id: 'q1', question: 'Which channel?', answer: 'E-mail' }],
};
const brief = { brief: { problem: 'Users get locked out', users: ['account holder'], value_hypothesis: 'fewer tickets', success_metrics: ['-30% tickets'] }, ready: true, round: 1, gaps: [], required_topics: ['problem'] };
const plan = { tasks: [{ id: 'arch', role: 'architect', title: 'Design' }, { id: 'db', role: 'database', title: 'Model' }, { id: 'ui', role: 'designer', title: 'UI' }, { id: 'be', role: 'backend', title: 'API' }], plan_hash: 'h' };
const designNote = { interface_contract: 'POST /reset {email} -> 202', modules: ['reset-service: issues tokens', 'mailer'], decisions: [{ title: 'Token store', alternatives: ['redis', 'postgres'], tradeoff: 'durability', reversal_cost: 'low' }], risks: ['mail delays'] };
const dataModel = {
  entities: [
    { name: 'users', fields: [{ name: 'id', type: 'uuid', primary_key: true, nullable: false }, { name: 'email', type: 'text', pii: true }] },
    { name: 'reset_tokens', fields: [{ name: 'id', type: 'uuid', primary_key: true }, { name: 'user_id', type: 'uuid', references: 'users.id' }, { name: 'expires_at', type: 'timestamp(tz)' }] },
  ],
  relations: [{ from_entity: 'users', to_entity: 'reset_tokens', cardinality: '1:n' }],
  migrations: [{ id: '0042_reset_tokens', description: 'create reset_tokens', backward_compatible: true, rollback: ['drop table'] }],
};
const uiSpec = {
  user_flows: ['account holder: Reset Request → Check Email → New Password → done'],
  screens: [
    { id: 'S1', name: 'Reset Request', purpose: `Ask for e-mail ${XSS}`, elements: ['Email input field', 'Submit button', 'Link to Check Email'], states: ['empty', 'error'], acceptance_refs: ['AC-1'] },
    { id: 'S2', name: 'Check Email', purpose: 'Tell the user to check mail', elements: ['Message text'], states: ['success'] },
    { id: 'S3', name: 'New Password', purpose: 'Set a new password', elements: ['Password input', 'Save button'] },
  ],
  design_system: ['Primary color: #0055ff', 'Font family: Inter, sans-serif 16px', 'Spacing unit: 8px', 'Border radius: 6px', 'Card shadow: 0 1px 3px rgba(0,0,0,0.2)', 'Button (primary)', 'Logo asset', 'Tone: friendly'],
  accessibility: ['labels on all inputs'],
};
const testPlan = { scenarios: [{ id: 'TS-1', ac_id: 'AC-1', kind: 'positive', title: 'form shown', steps: ['open page'], expected: 'form', level: 'e2e' }], environments: ['staging'] };
const securityReport = { threat_model: ['token guessing (STRIDE: spoofing)'], scanners: { sast: 'passed' }, findings: [] };
const testReport = { tests: { 'reset.spec.ts': 'passed', 'token_test.go': 'failed' }, ac_links: { 'AC-1': ['reset.spec.ts'] }, flaky: [] };
const reviewVerdict = { verdict: 'approve', comments: [{ file: 'a.ts', line: 3, problem: 'naming', suggestion: 'rename', blocking: false }] };
const changePlan = { plan_output_ref: 'plan.out', pinned: true, rollback: 'revert' };
const apiSpec = { openapi: '3.0.3', title: 'Reset API', paths: { '/reset': { post: { summary: 'request reset', security: ['bearer'], responses: { '202': {} } } } } };

function qa(over: Partial<QaReport> = {}): QaReport {
  return {
    workItemId: WI, tier: 'T2', generatedAt: at, verdict: 'passed',
    tasks: [{ taskId: 't_be', role: 'backend', title: 'API', status: 'completed', gates: [{ gate: 'G3', status: 'passed' }] }],
    acceptance: [{ acId: 'AC-1', coveredBy: ['t_be'], proven: true }], verifier: { taskId: 't_v', status: 'passed' },
    bugs: [{ id: 'f1', source: 'finding', severity: 'medium', title: 'minor', acceptanceRefs: [], status: 'open' }],
    signoff: { required: true, approvalId: 'ap1', by: 'human:qa', decision: 'approved' },
    pullRequest: { applicable: true, repo: 'acme/app', number: 12, url: 'https://github.com/acme/app/pull/12', state: 'open', headSha: 'abc123',
      approvals: { status: 'satisfied', required: 1, count: 1, approvers: ['bob'], staleApprovers: [], changesRequestedBy: [] },
      ci: { status: 'passed', headSha: 'abc123', checks: [{ name: 'build', state: 'success', url: 'https://ci/1' }] } },
    totals: { tasks: 1, completed: 1, acceptance: 1, proven: 1, openBugs: 1, blockingBugs: 0 }, failures: [], blockers: [], evidenceIds: [],
    ...over,
  };
}
const DIFF = '@@ -0,0 +1 @@\n+x\n';
function fullInput(over: Partial<DeriveInput> = {}): DeriveInput {
  return {
    workItem: { workItemId: WI, title: 'Reset password', status: 'done', level: 'story', riskTier: 'T2', projectId: 'p1', priority: 'must' },
    sources: [src('spec', spec, { version: 2 }), src('discovery_brief', brief), src('plan', plan, { producedBy: 'planner' }), src('design-note', designNote, { taskId: 't_arch' }), src('data-model', dataModel),
      src('ui-spec', uiSpec), src('test-plan', testPlan), src('security-report', securityReport), src('test-report', testReport), src('review-verdict', reviewVerdict), src('change-plan', changePlan), src('api-spec', apiSpec, { taskId: 't_be' })],
    tasks: [{ taskId: 't_arch', nodeId: 'arch', role: 'architect', title: 'Design', status: 'completed' }, { taskId: 't_db', nodeId: 'db', role: 'database', title: 'Model', status: 'completed' },
      { taskId: 't_ui', nodeId: 'ui', role: 'designer', title: 'UI', status: 'completed' }, { taskId: 't_be', nodeId: 'be', role: 'backend', title: 'API', status: 'completed' }],
    backlog: { parent: { workItemId: 'wi_ep', title: 'Accounts', level: 'epic', parent: null }, children: [] },
    changeSets: [{
      changeSetId: 'cs_1', title: 'Result of wi_1', source: 'harness', sourceRef: `wi:${WI}`, status: 'approved', headCommit: 'abc123', baseCommit: 'base',
      files: [{ path: 'src/reset.ts', status: 'added', additions: 10, deletions: 0, diff: DIFF }, { path: 'db/migrations/0042_reset_tokens.sql', status: 'added', additions: 5, deletions: 0, diff: DIFF },
        { path: 'test/reset.spec.ts', status: 'added', additions: 8, deletions: 0, diff: DIFF }, { path: '.github/workflows/ci.yml', status: 'modified', additions: 2, deletions: 1, diff: DIFF }],
      findings: [{ severity: 'low', category: 'style', title: 'long line', filePath: 'src/reset.ts', line: 4, status: 'open' }], decisions: [{ reviewer: 'human:bob', decision: 'approve', body: 'lgtm' }],
    }],
    qaReport: qa(),
    releases: [{ releaseId: 'rel_1', version: '1.4.0', title: 'April', notes: '- Password reset', status: 'released', artifacts: [{ name: 'app', digest: `sha256:${'a'.repeat(64)}` }], createdAt: at,
      deployments: [{ deploymentId: 'd1', kind: 'deploy', status: 'succeeded', environment: 'production', version: '1.4.0', createdAt: at }], rollbacks: [] }],
    ...over,
  };
}
const flat = (steps: Step[]) => steps.flatMap((s) => s.items);
const item = (steps: Step[], kind: string) => flat(steps).find((d) => d.kind === kind)!;

describe('catalog', () => {
  it('has 7 steps and exactly 32 deliverables with unique kinds (4+4+5+5+5+5+4)', () => {
    expect(STEPS.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(CATALOG).toHaveLength(32);
    expect(new Set(DELIVERABLE_KINDS).size).toBe(32);
    expect(STEPS.map((s) => CATALOG.filter((d) => d.step === s.step).length)).toEqual([4, 4, 5, 5, 5, 5, 4]);
  });
});

describe('deriveDeliverables — a completed work item with every source', () => {
  const steps = deriveDeliverables(fullInput());
  it('renders every one of the 32 deliverables as ready, all steps done', () => {
    const notReady = flat(steps).filter((d) => !d.supporting && d.state !== 'ready').map((d) => `${d.kind}:${d.state}:${d.reason}`);
    expect(notReady).toEqual([]);
    expect(steps.map((s) => s.state)).toEqual(Array(7).fill('done'));
    expect(steps.map((s) => s.counts)).toEqual([4, 4, 5, 5, 5, 5, 4].map((n) => ({ ready: n, total: n, notApplicable: 0 })));
    for (const d of flat(steps)) { expect(d.content, d.kind).toBeTruthy(); expect(d.view).toBe(VIEW[d.kind as keyof typeof VIEW]); }
    // the console keys on these
    expect(flat(steps).filter((d) => !d.supporting).map((d) => d.kind)).toEqual([...DELIVERABLE_KINDS]);
  });
  it('step 1: BR/FR/NFR/rules as plain numbered lists with priority in words (ids kept in data only); supporting brief + clarifications', () => {
    expect(item(steps, 'business_requirements').content).toContain('1. Reduce support tickets for lost passwords. *Priority: must have.*');
    expect(item(steps, 'functional_requirements').content).toContain('1. Send a reset link | by e-mail. *Priority: must have.*');
    expect(item(steps, 'functional_requirements').data).toMatchObject([{ id: 'FR-1', refs: ['AC-1'] }]);
    expect(item(steps, 'non_functional_requirements').content).toContain('1. Link delivery within 1 minute. *Priority: should have.*');
    const rules = item(steps, 'business_rules').content!;
    expect(rules).toContain('1. A reset link expires after 30 minutes.');
    expect(rules).toContain('2. Only verified e-mails | can reset.');
    expect(rules).not.toContain('BR-7');
    expect(item(steps, 'business_rules').data).toMatchObject([{ id: 'BR-7' }, { id: 'RULE-2' }]);
    expect(item(steps, 'business_requirements')).toMatchObject({ version: 2, status: 'approved', producedBy: 'product', format: 'markdown', view: 'document' });
    expect(item(steps, 'discovery_brief')).toMatchObject({ state: 'ready', supporting: true });
    expect(item(steps, 'clarifications').content).toContain('**Q:** Which channel?\n\n**A:** E-mail.');
    const db = item(steps, 'discovery_brief').content!;
    for (const h of ['## Problem', '## Who is affected', '## Goals and success measures', '## Assumptions to confirm', '## Risks']) expect(db).toContain(h);
    expect(db).toContain('People affected: account holder.');
    expect(db).not.toMatch(/\*\*Value hypothesis\*\*|Required topics/);
  });
  it('step 2: PRD composed from spec + brief, backlog hierarchy, Given/When/Then ACs', () => {
    expect(item(steps, 'prd').content).toMatch(/^# PRD — Reset password/);
    const prdMd = item(steps, 'prd').content!;
    for (const h of ['## Overview', '## Scope', '### Out of scope', '## Users and use cases', '## Functional requirements', '## Business rules', '## Acceptance criteria', '## Constraints', '## Success measures', '## Open questions']) expect(prdMd).toContain(h);
    expect(prdMd).not.toMatch(/Composed from|EARS|SHALL/);
    expect(prdMd).toContain('- When the user requests a reset, e-mail a link.');
    expect(item(steps, 'product_backlog').content).toContain('| Epic | Accounts | - | - |');
    expect(item(steps, 'product_backlog').content).not.toContain('wi_ep');
    expect(item(steps, 'product_backlog').data).toMatchObject({ items: [{ workItemId: 'wi_ep' }, { workItemId: WI }] });
    expect(item(steps, 'epics_features_stories').content).toContain('As an account holder, I want this: users can reset their password, so that fewer tickets.');
    const ac = item(steps, 'acceptance_criteria').content!;
    expect(ac).toContain('### The reset page shows an e-mail form');
    expect(ac).toContain('Checked by end-to-end tests.');
    expect(ac).not.toMatch(/AC-\d|min proof|Verification/);
    expect(ac).toContain('**Given** a signed-out user');
    expect(ac).toContain('**When** they open the reset page');
    expect(ac).toContain('**Then** an e-mail form is displayed');
    expect(ac).toContain('### A reset token is stored\n\nChecked by unit tests.'); // statement-only AC: the title is the criterion
  });
  it('step 3: architecture flowchart, ERD erDiagram, API spec, TDD, security design', () => {
    const arch = item(steps, 'architecture_diagram');
    expect(arch).toMatchObject({ format: 'mermaid', view: 'diagram' });
    expect(arch.content!.split('\n')[0]).toBe('flowchart LR');
    expect((arch.viewData as Any).caption).toContain('2 module(s)');
    const erd = item(steps, 'database_erd').content!;
    expect(erd.split('\n')[0]).toBe('erDiagram');
    expect(erd).toContain('USERS ||--o{ RESET_TOKENS');
    expect(erd).toContain('timestamp_tz expires_at');
    for (const l of erd.split('\n').filter((x) => x.startsWith('    '))) expect(l).toMatch(/^ {4}[A-Za-z][\w-]* [A-Za-z][\w-]*( PK| FK| PK, FK)?( "[^"]*")?$/);
    expect(item(steps, 'api_specification').content).toContain('| POST | /reset | request reset | bearer | 202 |');
    const tdd = item(steps, 'technical_design_document').content!;
    for (const h of ['## 2. Modules', '## 4. Design decisions', '## 5. Data model', '## 7. Security', '## 8. Risks']) expect(tdd).toContain(h);
    expect(item(steps, 'security_design').content).toContain('token guessing');
  });
  it('step 4: canvas wireframes / UI designs / prototype + design-system sections', () => {
    for (const k of ['wireframes', 'ui_designs', 'interactive_prototype']) {
      const d = item(steps, k);
      expect(d.view).toBe('canvas');
      const v = d.viewData as CanvasViewData;
      expect(v.pages[0]!.screens.map((s) => s.name)).toEqual(['Reset Request', 'Check Email', 'New Password']);
      for (const s of v.pages[0]!.screens) {
        expect(s).toMatchObject({ width: 1024, height: 768 });
        expect(s.html).toContain('<meta charset="utf-8">');
        expect(s.html).not.toMatch(/<script|javascript:|\ssrc=|href="http|@import|url\(/i);
      }
      expect(v.pages[0]!.screens[0]!.group).toBe('Flow 1: account holder');
    }
    // hi-fi designs use the design-system primary colour
    expect((item(steps, 'ui_designs').viewData as CanvasViewData).pages[0]!.screens[0]!.html).toContain('background:#0055ff');
    const flows = item(steps, 'user_flows').content!;
    expect(flows.split('\n')[0]).toBe('flowchart TD');
    expect(flows).toContain('f1a --> f1s1 --> f1s2 --> f1s3 --> f1s4');
    const ds = item(steps, 'design_system');
    expect(ds).toMatchObject({ view: 'design_system', format: 'markdown' });
    const keys = (ds.viewData as DesignSystemViewData).sections.map((s) => s.key);
    expect(keys).toEqual(['overview', 'colors', 'typography', 'spacing', 'radius', 'shadows', 'components', 'assets']);
    expect(ds.content).toContain('## Colors');
  });
  it('the interactive prototype is one script-free page navigable with anchors + CSS :target', () => {
    const p = item(steps, 'interactive_prototype').content!;
    expect(p).toContain('<meta charset="utf-8">');
    expect(p).not.toMatch(/<script|javascript:|\son[a-z]+=|\ssrc=|href="http|<link/i);
    expect(p).toMatch(/section\.screen:target\{display:block\}/);
    expect(p).toContain('section.screen:target ~ section.default{display:none}');
    for (const id of ['screen-s1', 'screen-s2', 'screen-s3']) expect(p).toContain(`<section class="screen${id === 'screen-s1' ? ' default' : ''}" id="${id}">`);
    // flow transitions + element links
    expect(p).toContain('<a class="btn" href="#screen-s2">Next: Check Email</a>');
    expect(p).toContain('<a class="btn" href="#screen-s3">Next: New Password</a>');
    expect(p).toContain('<a class="btn alt" href="#screen-s2">Link to Check Email</a>');
    // the default (first) screen is LAST in the DOM so `:target ~ .default` can hide it
    expect(p.indexOf('id="screen-s1"')).toBeGreaterThan(p.indexOf('id="screen-s3"'));
    expect((item(steps, 'interactive_prototype').data as Any).transitions).toEqual([{ from: 'screen-s1', to: 'screen-s2' }, { from: 'screen-s2', to: 'screen-s3' }]);
  });
  it('escapes agent text in every HTML page (no injection)', () => {
    for (const k of ['wireframes', 'ui_designs', 'interactive_prototype']) {
      const d = item(steps, k);
      const pages = [d.content!, ...(d.viewData as CanvasViewData).pages.flatMap((p) => p.screens.map((s) => s.html))];
      for (const h of pages) { expect(h).not.toContain('<script>alert(1)</script>'); expect(h).not.toContain('"\'&<'); }
      expect(d.content).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;');
    }
  });
  it('step 5: code views from the result change set, PR dashboard, review report', () => {
    const sc = item(steps, 'source_code');
    expect(sc).toMatchObject({ view: 'code', href: '/reviews/cs_1' });
    const v = sc.viewData as CodeViewData;
    expect(v.files.map((f) => f.path)).toContain('src/reset.ts');
    expect(v.files[0]).toMatchObject({ language: 'typescript', status: 'added', diff: DIFF });
    expect((item(steps, 'database_migrations').viewData as CodeViewData).files.map((f) => f.path)).toEqual(['db/migrations/0042_reset_tokens.sql']);
    expect(item(steps, 'database_migrations').content).toContain('0042_reset_tokens');
    expect((item(steps, 'api_implementations').viewData as CodeViewData).files[0]).toMatchObject({ path: 'api-spec/t_be.openapi.json', language: 'json' });
    const pr = item(steps, 'pull_requests');
    expect(pr).toMatchObject({ view: 'dashboard', href: 'https://github.com/acme/app/pull/12' });
    expect((pr.viewData as DashboardViewData).tabs[0]!.tiles!.find((t) => t.label === 'CI')).toMatchObject({ value: 'passed', tone: 'ok' });
    const cr = item(steps, 'code_review_reports').content!;
    expect(cr).toContain('## Reviewer verdict: approve');
    expect(cr).toContain('| low | style | src/reset.ts:4 | long line | open |');
  });
  it('step 6: test cases, test scripts, execution / bug / sign-off dashboards', () => {
    expect(item(steps, 'test_cases').content).toContain('| TS-1 | AC-1 | positive | e2e | form shown |');
    expect((item(steps, 'automated_test_scripts').viewData as CodeViewData).files.map((f) => f.path)).toEqual(['test/reset.spec.ts']);
    const ex = item(steps, 'test_execution_reports').viewData as DashboardViewData;
    expect(ex.tabs.map((t) => t.key)).toEqual(['summary', 'tests', 'tasks', 'acceptance']);
    expect(ex.tabs[0]!.tiles!.find((t) => t.label === 'Tests passed')).toMatchObject({ value: '1/2', tone: 'bad' });
    const bugs = item(steps, 'bug_reports').viewData as DashboardViewData;
    expect(bugs.tabs[0]!.series![0]!.points.find((p) => p.x === 'medium')!.y).toBe(1);
    expect(item(steps, 'qa_signoff')).toMatchObject({ state: 'ready', status: 'approved', view: 'dashboard' });
    expect(item(steps, 'qa_signoff').content).toContain('# QA Sign-off');
  });
  it('step 7: CI/CD code view, artifact + deployment dashboards, release notes', () => {
    const ci = item(steps, 'cicd_pipeline');
    expect((ci.viewData as CodeViewData).files.map((f) => f.path)).toEqual(['.github/workflows/ci.yml']);
    expect((ci.viewData as CodeViewData).summary).toContain('build=success');
    expect((item(steps, 'deployment_artifacts').viewData as DashboardViewData).tabs[0]!.tables![0]!.rows[0]).toEqual(['1.4.0', 'app', `sha256:${'a'.repeat(64)}`]);
    expect(item(steps, 'release_notes').content).toContain('- Password reset');
    expect(item(steps, 'production_deployment')).toMatchObject({ state: 'ready', status: 'deployed to production', href: '/deployments/releases/rel_1' });
  });
  it('every view data is JSON-serialisable', () => {
    expect(() => JSON.parse(JSON.stringify(steps))).not.toThrow();
  });
});

describe('deriveDeliverables — states', () => {
  const bare = (status: string, over: Partial<DeriveInput> = {}): Step[] => deriveDeliverables({ workItem: { workItemId: WI, title: 'X', status }, sources: [], ...over });
  it('a new work item: everything pending, step 1 in progress', () => {
    const steps = bare('intake');
    expect(steps.map((s) => s.state)).toEqual(['in_progress', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
    for (const d of flat(steps)) expect(d.state, d.kind).toBe('pending');
    expect(item(steps, 'release_notes').reason).toBe('step not reached yet');
    expect(item(steps, 'business_requirements').reason).toMatch(/in progress/);
  });
  it('a done work item without any record: missing with a reason (never silently empty)', () => {
    const steps = bare('done');
    const missing = flat(steps).filter((d) => !d.supporting && d.state === 'missing');
    expect(missing.length).toBeGreaterThanOrEqual(25);
    for (const d of missing) expect(d.reason, d.kind).toBeTruthy();
    expect(item(steps, 'business_requirements').reason).toBe('no specification was recorded for the work item');
    expect(item(steps, 'release_notes').reason).toMatch(/not part of any release/);
  });
  it('no UI / data / API in scope ⇒ not_applicable with reasons', () => {
    const steps = bare('in_progress', {
      sources: [src('spec', { goal: 'speed up the nightly job', acceptance: [{ id: 'AC-1', statement: 'the job finishes under 5 minutes', verification_methods: ['performance_test'] }], rules: [] })],
      tasks: [{ role: 'developer', title: 'optimise', status: 'running' }],
    });
    for (const k of ['user_flows', 'wireframes', 'ui_designs', 'interactive_prototype', 'design_system']) expect(item(steps, k)).toMatchObject({ state: 'not_applicable', reason: 'no user-facing UI in scope' });
    expect(item(steps, 'database_erd').state).toBe('not_applicable');
    expect(item(steps, 'database_migrations').state).toBe('not_applicable');
    expect(item(steps, 'api_specification').state).toBe('not_applicable');
    expect(item(steps, 'api_implementations').state).toBe('not_applicable');
    expect(item(steps, 'business_rules')).toMatchObject({ state: 'not_applicable' });
    expect(steps[3]!.counts).toEqual({ ready: 0, total: 5, notApplicable: 5 });
  });
  it('in_progress: the steps unlock in order — UI/UX after architecture & design, development after UI/UX', () => {
    const tasks = (a: string, d: string, b: string) => [{ role: 'architect', title: 'contract', status: a }, { role: 'designer', title: 'ui', status: d }, { role: 'developer', title: 'build', status: b }];
    const arch = bare('in_progress', { tasks: tasks('running', 'pending', 'pending') });
    expect(arch.map((s) => s.state).slice(2, 5)).toEqual(['in_progress', 'pending', 'pending']);
    expect(item(arch, 'wireframes').reason).toMatch(/locked: unlocks when step 3 \(System Architecture & Design\) is approved/);
    expect(item(arch, 'source_code').reason).not.toMatch(/in progress/);
    const ui = bare('in_progress', { tasks: tasks('completed', 'running', 'pending') });
    expect(ui.map((s) => s.state).slice(2, 5)).toEqual(['done', 'in_progress', 'pending']);
    expect(item(ui, 'source_code').reason).toMatch(/locked: unlocks when step 4 \(UI\/UX Design\) is approved/);
    const dev = bare('in_progress', { tasks: tasks('completed', 'completed', 'running') });
    expect(dev.map((s) => s.state).slice(2, 5)).toEqual(['done', 'done', 'in_progress']);
    // no UI design planned: step 4 passes once step 3 is done, never before it
    const noUi = bare('in_progress', { tasks: [{ role: 'architect', title: 'contract', status: 'running' }, { role: 'developer', title: 'build', status: 'pending' }] });
    expect(noUi.map((s) => s.state).slice(2, 5)).toEqual(['in_progress', 'pending', 'pending']);
  });
  it('UI acceptance criteria without a ui-spec yet ⇒ pending, not not_applicable', () => {
    const steps = bare('in_progress', { sources: [src('spec', { acceptance: [{ id: 'AC-1', statement: 'the dashboard page shows totals' }] })], tasks: [{ role: 'designer', title: 'ui', status: 'running' }] });
    expect(item(steps, 'wireframes').state).toBe('pending');
  });
  it('a cancelled work item blocks the steps it reached', () => {
    const steps = bare('cancelled', { sources: [src('spec', spec, { status: 'approved' })] });
    expect(steps[0]!.state).toBe('done');
    expect(steps[1]!.state).toBe('blocked');
    expect(item(steps, 'release_notes').reason).toMatch(/cancelled/);
  });
  it('QA not passed ⇒ sign-off pending with the blocker as reason; no PR publisher ⇒ PR not_applicable', () => {
    const steps = deriveDeliverables(fullInput({ workItem: { workItemId: WI, title: 'X', status: 'verifying' }, qaReport: qa({ verdict: 'failed', blockers: ['BLOCK CI pending'], signoff: { required: true }, pullRequest: { ...qa().pullRequest, applicable: false, reason: 'publisher not configured' } }) }));
    expect(item(steps, 'qa_signoff')).toMatchObject({ state: 'pending', reason: 'QA verdict failed: BLOCK CI pending' });
    expect(item(steps, 'pull_requests')).toMatchObject({ state: 'not_applicable', reason: 'no pull request: publisher not configured' });
  });
  it('legacy specs without typed requirements: FR from behaviours, NFR from constraints, BR from the brief', () => {
    const steps = bare('specified', { sources: [src('spec', { goal: 'g', behaviors_ears: ['WHEN x THE system SHALL y'], constraints: ['GDPR'], acceptance: [{ id: 'AC-1', statement: 's' }] }), src('discovery_brief', brief)] });
    expect(item(steps, 'functional_requirements').content).toContain('1. When x, y.');
    expect(item(steps, 'non_functional_requirements').content).toContain('1. GDPR.');
    expect(item(steps, 'business_requirements').content).toContain('1. Fewer tickets.');
    expect(item(steps, 'business_requirements').content).toContain('## Success measures\n\n- -30% tickets.');
    expect(item(steps, 'functional_requirements').data).toMatchObject([{ id: 'FR-B1' }]);
  });
  it('steps 1-2 read as plain prose: no traceability codes, tags or EARS leak into the markdown (ids stay in data)', () => {
    const raw = {
      goal: 'Analysts can export transactions (goal)', non_goals: ['Live bank APIs…', 'live bank APIs', 'Mobile app'],
      behaviors_ears: ['WHEN the import fails THE SYSTEM SHALL Notify the owner (BHV-4)'],
      rules: ['R12: Amounts are stored in cents', 'Success metric: 95% of imports succeed'],
      constraints: ['GDPR applies (constraint 17)', 'Keep exports under 10 MB per constraint 18'],
      requirements: [
        { id: 'FR-1', kind: 'functional', text: 'AC-19 (B19, R11): Users can export a CSV (AC-1, AC-2)', priority: 'must', acceptance_refs: ['AC-1', 'AC-2'] },
        { id: 'FR-2', kind: 'functional', text: 'FR-2: WHEN a user uploads a file THE SYSTEM SHALL Validate its format (see BHV-3)', priority: 'should' },
        { id: 'BR-1', kind: 'business', text: 'BR-1: Cut month-end close by a day', priority: 'must' },
        { id: 'NFR-1', kind: 'non_functional', text: 'NFR-1: Export finishes within 5 s (constraint 17)' },
      ],
      acceptance: [{ id: 'AC-19', statement: 'AC-19 (B19, R11): Export includes all rows', given: 'AC-01 (B01): a user with 3 rows', when: 'they export', then: 'the CSV has 3 rows', verification_methods: ['api_test', 'integration_test'], min_proof_level: 3 }],
      open_questions: [{ question_id: 'q1', text: '[discovery] Validate assumption (opinion): analysts export weekly' }, { question_id: 'q2', text: 'Currency is EUR (final, do not reopen)' }, { question_id: 'q3', text: 'Which file size limit?', blocking: true }],
      answered: [{ question_id: 'a1', question: 'Format?', answer: 'CSV (AC-3)' }, { question_id: 'a2', question: 'Currency?', answer: 'EUR - final, do not reopen' }],
    };
    const rawBrief = { brief: { problem: 'R1: manual exports take hours', users: ['analyst'], value_hypothesis: 'faster close', success_metrics: ['Success metric: export < 5s'], non_goals: ['live bank APIs'],
      assumptions: [{ statement: '[discovery] analysts export weekly', evidence: 'opinion' }] }, ready: false, gaps: ['[discovery] data owner unknown'], required_topics: ['problem'] };
    const steps = bare('planned', { sources: [src('spec', raw, { version: 2 }), src('discovery_brief', rawBrief)], workItem: { workItemId: WI, title: 'Export', status: 'planned', level: 'story' } });
    const md = steps.slice(0, 2).flatMap((s) => s.items).filter((d) => d.state === 'ready').map((d) => `${d.kind}\n${d.content}`).join('\n\n');
    expect(md).not.toMatch(/\bAC-\d+\b/);
    expect(md).not.toMatch(/\b(?:BHV|FR|NFR|BR)-\d+/);
    expect(md).not.toMatch(/\bR1[12]\b|\bB19\b/);
    expect(md).not.toMatch(/constraint \d+/i);
    expect(md).not.toMatch(/THE SYSTEM SHALL/i);
    expect(md).not.toMatch(/\[discovery\]/);
    expect(md).not.toMatch(/Composed from|do not reopen|Validate assumption|min proof/i);
    const fr = item(steps, 'functional_requirements').content!;
    expect(fr).toContain('1. Users can export a CSV. *Priority: must have.*');
    expect(fr).toContain('2. When a user uploads a file, validate its format. *Priority: should have.*');
    expect(item(steps, 'functional_requirements').data).toMatchObject([{ id: 'FR-1', refs: ['AC-1', 'AC-2'] }, { id: 'FR-2' }]);
    const prdMd = item(steps, 'prd').content!;
    const out = prdMd.split('### Out of scope')[1]!.split('\n## ')[0]!;
    expect(out.match(/live bank APIs/gi)).toHaveLength(1);
    expect(out).toContain('Mobile app.');
    expect(prdMd).toContain('## Success measures\n\n- Export < 5s.\n- 95% of imports succeed.');
    expect(prdMd).toContain('## Assumptions\n\nThese are taken as true for now and should be confirmed:\n\n- Analysts export weekly.');
    expect(prdMd).toContain('## Open questions\n\n- Which file size limit? This must be answered before the work can go ahead.');
    expect(prdMd).toContain('- When the import fails, notify the owner.');
    expect(prdMd).toContain('- GDPR applies.');
    const ac = item(steps, 'acceptance_criteria').content!;
    expect(ac).toContain('### Export includes all rows\n\n- **Given** a user with 3 rows\n- **When** they export\n- **Then** the CSV has 3 rows\n\nChecked by API tests and integration tests.');
    expect(item(steps, 'acceptance_criteria').data).toMatchObject([{ id: 'AC-19' }]);
    const cl = item(steps, 'clarifications').content!;
    expect(cl).toContain('**Q:** Format?\n\n**A:** CSV.');
    expect(cl).not.toContain('Currency');
    expect(cl).toContain('Confirm the assumption: analysts export weekly.');
    const db = item(steps, 'discovery_brief').content!;
    expect(db).toContain('## Problem\n\nManual exports take hours.');
    expect(db).toContain('## Assumptions to confirm\n\n- Analysts export weekly.');
    expect(db).toContain('## Still to find out\n\n- Data owner unknown.');
    expect(item(steps, 'business_rules').content).toContain('1. Amounts are stored in cents.');
  });
  it('the latest recorded version wins over older versions and over fallbacks; truncated fallbacks are flagged', () => {
    const steps = bare('specified', { sources: [
      src('spec', { goal: 'old', requirements: [{ id: 'BR-1', kind: 'business', text: 'old' }] }, { version: 1 }),
      src('spec', { goal: 'new', requirements: [{ id: 'BR-1', kind: 'business', text: 'new' }] }, { version: 3, status: 'draft' }),
      src('spec', { goal: 'fallback', requirements: [{ id: 'BR-1', kind: 'business', text: 'fb' }] }, { version: 9, origin: 'fallback' }),
      src('design-note', { interface_contract: 'c', modules: ['m'] }, { origin: 'fallback', truncated: true }),
    ] });
    expect(item(steps, 'business_requirements')).toMatchObject({ version: 3, status: 'draft' });
    expect(item(steps, 'business_requirements').content).toContain('1. New.');
    expect(item(steps, 'technical_design_document')).toMatchObject({ truncated: true, source: 'design-note (fallback) v1' });
    expect(item(steps, 'technical_design_document').content).toContain('truncated evidence summary');
  });
});

describe('renderers', () => {
  it('escapes HTML, markdown cells and mermaid labels', () => {
    expect(escapeHtml(XSS)).toBe('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;');
    expect(mdCell('a|b\nc')).toBe('a\\|b c');
    const l = mmLabel('say "hi" <b>[x]{y}(z)|;');
    expect(l.replace(/#[a-z]+;/g, '')).not.toMatch(/["<>[\]{}()|;#]/);
    expect(l).toContain('#quot;');
  });
  it('parses user flows with actor and arrows', () => {
    expect(parseFlow('shopper: Cart -> Checkout → Paid')).toEqual({ actor: 'shopper', steps: ['Cart', 'Checkout', 'Paid'], raw: 'shopper: Cart -> Checkout → Paid' });
    expect(parseFlow('Browse').steps).toEqual(['Browse']);
  });
  it('mermaid output survives hostile names', () => {
    const steps = deriveDeliverables(fullInput({ sources: [src('data-model', { entities: [{ name: 'or"ders; DROP', fields: [{ name: 'i d"', type: 'varchar(20)" PK', references: 'x".y' }] }] }), src('design-note', { interface_contract: 'a"]-->b', modules: ['m"];click'] })] }));
    const erd = item(steps, 'database_erd').content!;
    for (const l of erd.split('\n').filter((x) => x.startsWith('    '))) expect(l).toMatch(/^ {4}[A-Za-z][\w-]* [A-Za-z][\w-]*( PK| FK| PK, FK)?( "[^"]*")?$/);
    const arch = item(steps, 'architecture_diagram').content!;
    for (const m of arch.matchAll(/"([^"]*)"/g)) expect(m[1]).not.toMatch(/[[\]<>]/);
    expect(arch).not.toMatch(/\];click/);
  });
});

describe('view helpers', () => {
  it('code view keeps diffs within the budget and marks truncation', () => {
    const big = 'x'.repeat(3000);
    const v = codeView([{ path: 'a.go', status: 'modified', diff: big }, { path: 'b.py', status: 'deleted', diff: big }], 's', 4000);
    expect(v.files[0]).toMatchObject({ path: 'a.go', language: 'go', status: 'modified', diff: big });
    expect(v.files[1]).toMatchObject({ language: 'python', status: 'deleted', truncated: true });
    expect(v.truncated).toBe(true);
    expect(languageOf('Dockerfile')).toBe('dockerfile');
  });
  it('design-system parsing classifies tokens and validates colours', () => {
    const v = designSystemSections(uiSpec.design_system);
    const tok = (k: string) => v.sections.find((s) => s.key === k)?.tokens ?? [];
    expect(tok('colors')[0]).toMatchObject({ name: 'Primary color', value: '#0055ff' });
    expect(tok('spacing')[0]!.value).toBe('8px');
    expect(tok('radius')[0]!.value).toBe('6px');
    expect(tok('shadows')[0]!.value).toBe('0 1px 3px rgba(0,0,0,0.2)');
    expect(tok('components')[0]!.name).toBe('Button (primary)');
    expect(themeOf(v)).toEqual({ primary: '#0055ff', font: 'Inter, sans-serif' });
    expect(safeColor('red;background:url(x)')).toBeNull();
    expect(themeOf(designSystemSections(['Primary color: expression(alert(1))'])).primary).toBe('#0969da');
  });
});

describe('source store (in-memory twin of work.deliverables)', () => {
  it('versioned sources: insert once, status only moves forward, content replaced', async () => {
    const repo = new InMemoryDeliverablesRepo();
    const base = { workItemId: WI, kind: 'spec' as const, version: 2, producedBy: 'product', data: { goal: 'a' } };
    expect((await repo.record('t', { ...base, status: 'draft' }, at)).created).toBe(true);
    expect(await repo.record('t', { ...base, status: 'draft' }, at)).toMatchObject({ created: false, changed: false });
    expect((await repo.record('t', { ...base, status: 'approved' }, at)).record.status).toBe('approved');
    expect((await repo.record('t', { ...base, status: 'in_review', data: { goal: 'b' } }, at)).record).toMatchObject({ status: 'approved', data: { goal: 'b' } });
    expect(await repo.list('t', [WI])).toHaveLength(1);
    expect(await repo.list('other', [WI])).toHaveLength(0);
    expect(forwardStatus('approved', 'draft')).toBe('approved');
  });
  it('unversioned harness outputs: identical content is idempotent, new content gets the next version', async () => {
    const repo = new InMemoryDeliverablesRepo();
    const base = { workItemId: WI, kind: 'design-note' as const, status: 'recorded' as const, producedBy: 'architect', taskId: 't1', evidenceId: 'ev1' };
    expect((await repo.record('t', { ...base, data: { modules: ['a'], interface_contract: 'x' } }, at)).record.version).toBe(1);
    expect(await repo.record('t', { ...base, evidenceId: 'ev2', data: { interface_contract: 'x', modules: ['a'] } }, at)).toMatchObject({ created: false, record: { version: 1 } });
    expect((await repo.record('t', { ...base, data: { modules: ['b'] } }, at)).record.version).toBe(2);
    await expect(repo.record('t', { ...base, kind: 'bogus' as never, data: {} }, at)).rejects.toThrow(/unknown deliverable source kind/);
  });
});

describe('capture parsing + legacy fallbacks', () => {
  it('deliverable.recorded payload → record input', () => {
    expect(recordFromEvent({ workItemId: WI, projectId: 'p1', payload: { source: 'spec', version: 3, status: 'approved', produced_by: 'product', data: { goal: 'g' } } }))
      .toEqual({ workItemId: WI, projectId: 'p1', kind: 'spec', version: 3, status: 'approved', producedBy: 'product', data: { goal: 'g' } });
    expect(recordFromEvent({ workItemId: WI, payload: { source: 'design-note', data: {} } })).toBeNull();
    expect(recordFromEvent({ workItemId: null, payload: { source: 'spec' } })).toBeNull();
    expect(recordFromEvent({ workItemId: WI, payload: { source: 'plan', status: 'weird' } })).toMatchObject({ status: 'draft', producedBy: 'orchestrator' });
  });
  it('harness_completion data → full artifact source', () => {
    expect(sourceFromHarnessCompletion({ output_schema: 'ui-spec@1', design_artifact: uiSpec })).toEqual({ kind: 'ui-spec', data: uiSpec, producedBy: 'designer' });
    expect(sourceFromHarnessCompletion({ output_schema: 'api-spec@1', api_spec: apiSpec })).toMatchObject({ kind: 'api-spec', producedBy: 'builder' });
    expect(sourceFromHarnessCompletion({ output_schema: 'estimate@1', design_artifact: { a: 1 } })).toBeNull();
    expect(sourceFromHarnessCompletion({ output_schema: 'design-note@1' })).toBeNull();
  });
  it('repairs a summary cut at 2000 chars and flags it truncated', () => {
    const full = JSON.stringify({ summary: 's', output_schema: 'ui-spec@1', design_artifact: { ...uiSpec, screens: Array.from({ length: 40 }, (_v, i) => ({ id: `S${i}`, name: `Screen ${i}`, purpose: 'p'.repeat(30), elements: ['a', 'b'] })) } });
    const cut = full.slice(0, 2000);
    const h = harnessSourceFromSummary(cut)!;
    expect(h).toMatchObject({ kind: 'ui-spec', truncated: true });
    expect((h.data.screens as unknown[]).length).toBeGreaterThan(5);
    expect(harnessSourceFromSummary(JSON.stringify({ output_schema: 'design-note@1', design_artifact: designNote }))).toEqual({ kind: 'design-note', data: designNote, truncated: false });
    expect(repairTruncatedJson('{"a":[1,2,{"b":"x')).toEqual({ a: [1, 2, { b: 'x' }] });
    expect(repairTruncatedJson('{"a":1,"b')).toEqual({ a: 1 });
    expect(repairTruncatedJson('{"a":tr')).toEqual({});
  });
  it('approval packages → spec / brief sources (snake and camel keys)', () => {
    expect(specFromPackage({ details: { specId: 'S', specVersion: 4, goal: 'g', behaviors: ['b'], requirements: [{ id: 'BR-1' }], acceptance: [{ id: 'AC-1' }] } }))
      .toMatchObject({ spec_id: 'S', version: 4, goal: 'g', behaviors_ears: ['b'], requirements: [{ id: 'BR-1' }], acceptance: [{ id: 'AC-1' }] });
    expect(briefFromPackage(JSON.stringify({ brief: { problem: 'p' }, ready: true, round: 2, required_topics: ['x'] }))).toMatchObject({ brief: { problem: 'p' }, ready: true, round: 2, required_topics: ['x'] });
  });
});

describe('DeliverablesService', () => {
  const facts = (over: Partial<DeliverableFacts> = {}): DeliverableFacts => ({
    workItem: async (_t, id) => (id === WI ? { workItemId: WI, title: 'Reset', status: 'specified', level: 'story', riskTier: 'T1', projectId: 'p1' } : null),
    backlog: async () => ({ parent: null, children: [] }), tasks: async () => [], changeSets: async () => [], releases: async () => [],
    legacySources: async (_t, _w, have) => (have.has('spec') ? [] : [src('spec', { goal: 'legacy', acceptance: [{ id: 'AC-1', statement: 's' }] }, { origin: 'fallback' })]),
    ...over,
  });
  it('records events and serves the derived steps; legacy fallback only for unrecorded kinds', async () => {
    const svc = new DeliverablesService(new InMemoryDeliverablesRepo(), facts(), new ManualClock(), async () => { throw new Error('no plan'); });
    let d = await svc.forWorkItem('t', WI);
    expect(item(d.steps, 'acceptance_criteria')).toMatchObject({ state: 'ready', source: 'spec (fallback) v1' });
    await svc.recordEvent('t', { workItemId: WI, payload: { source: 'spec', version: 1, status: 'approved', produced_by: 'product', data: spec } });
    d = await svc.forWorkItem('t', WI);
    expect(item(d.steps, 'business_requirements')).toMatchObject({ state: 'ready', source: 'spec v1', status: 'approved' });
    expect(d).toMatchObject({ workItemId: WI, title: 'Reset', status: 'specified', level: 'story', riskTier: 'T1', projectId: 'p1' });
    await expect(svc.forWorkItem('t', 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await svc.recordHarness('t', { workItemId: WI, taskId: 't1', evidenceId: 'ev1', data: { output_schema: 'design-note@1', design_artifact: designNote } })).toMatchObject({ created: true, record: { kind: 'design-note', producedBy: 'architect' } });
  });
  it('saveDocument: authored documents fill their deliverable or join the step as extras, versioned by name', async () => {
    const clock = new ManualClock();
    const svc = new DeliverablesService(new InMemoryDeliverablesRepo(), facts(), clock);
    const tdd = await svc.saveDocument('t', 'user:ann', { workItemId: WI, step: 1, target: 'technical_design_document', name: 'tdd.md', title: 'TDD', markdown: `# TDD

Body` });
    expect(tdd).toMatchObject({ step: 3, kind: 'technical_design_document', version: 1, created: true });
    await svc.saveDocument('t', 'user:ann', { workItemId: WI, step: 3, target: 'architecture_diagram', name: 'arch.md', title: 'Architecture', markdown: 'Intro\n\n```mermaid\nflowchart LR\n  a --> b\n```\n' });
    const cost = await svc.saveDocument('t', 'user:ann', { workItemId: WI, step: 3, name: 'running-cost.md', title: 'Running cost', markdown: '# Cost' });
    expect(cost.kind).toBe('doc:running-cost.md');
    // same content again: no new version; new content: next version wins
    expect((await svc.saveDocument('t', 'user:ann', { workItemId: WI, step: 3, name: 'running-cost.md', title: 'Running cost', markdown: '# Cost' })).created).toBe(false);
    await svc.saveDocument('t', 'user:ann', { workItemId: WI, step: 3, name: 'running-cost.md', title: 'Running cost', markdown: '# Cost v2' });
    clock.advance(60_000);
    const d = await svc.forWorkItem('t', WI);
    const step3 = d.steps[2]!;
    expect(item(d.steps, 'technical_design_document')).toMatchObject({ state: 'ready', content: '# TDD\n\nBody', view: 'document', source: 'authored: tdd.md v1', producedBy: 'user:ann' });
    expect(item(d.steps, 'architecture_diagram')).toMatchObject({ state: 'ready', format: 'mermaid', view: 'diagram', content: 'flowchart LR\n  a --> b' });
    const extra = step3.items.find((i) => i.kind === 'doc:running-cost.md')!;
    expect(extra).toMatchObject({ title: 'Running cost', content: '# Cost v2', supporting: true, view: 'document' });
    expect(step3.counts.total).toBe(5);
    await expect(svc.saveDocument('t', 'user:ann', { workItemId: 'nope', step: 3, name: 'x.md', title: 'x', markdown: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('summary: per work item per-step ready/total, unknown ids reported', async () => {
    const svc = new DeliverablesService(new InMemoryDeliverablesRepo(), facts(), new ManualClock());
    const s = await svc.summary('t', [WI, 'nope', WI]);
    expect(s.notFound).toEqual(['nope']);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.steps).toHaveLength(7);
    expect(s.items[0]!.total).toBe(32);
    expect(s.items[0]!.steps[0]).toMatchObject({ step: 1, key: 'requirement_analysis', total: 4 });
  });
  it('polling reads share one derivation for a few seconds; recording a source refreshes it', async () => {
    let loads = 0;
    const clock = new ManualClock();
    const svc = new DeliverablesService(new InMemoryDeliverablesRepo(), facts({ workItem: async (_t, id) => { loads++; return id === WI ? { workItemId: WI, title: 'Reset', status: 'specified', level: 'story', riskTier: 'T1', projectId: 'p1' } : null; } }), clock);
    await svc.forWorkItem('t', WI); await svc.summary('t', [WI]); await svc.forWorkItem('t', WI);
    expect(loads).toBe(1);
    await svc.recordEvent('t', { workItemId: WI, payload: { source: 'spec', version: 1, status: 'approved', data: spec } });
    await svc.forWorkItem('t', WI);
    expect(loads).toBe(2);
    clock.advance(9_000);
    await svc.forWorkItem('t', WI);
    expect(loads).toBe(3);
  });
  it('markdown text keeps < and > as typed (the console renders text; exports escape)', async () => {
    const svc = new DeliverablesService(new InMemoryDeliverablesRepo(), facts(), new ManualClock());
    await svc.recordEvent('t', { workItemId: WI, payload: { source: 'spec', version: 1, status: 'approved', data: { ...spec, goal: 'p95 latency < 200ms for List<T>' } } });
    const prd = item((await svc.forWorkItem('t', WI)).steps, 'prd');
    expect(prd.content).toContain('p95 latency < 200ms for List<T>');
    expect(prd.content).not.toContain('&lt;');
  });
});

describe('gRPC capture hooks', () => {
  const call = (server: PlatformGrpcServer, svc: string, name: string, request: Any) => new Promise<{ err: unknown; res: Any }>((resolve) => {
    const h = (server.handlers() as Any)[svc][name] as grpc.handleUnaryCall<Any, Any>;
    h({ request, metadata: new grpc.Metadata() } as unknown as grpc.ServerUnaryCall<Any, Any>, (err, res) => resolve({ err, res: res as Any }));
  });
  const recorder = () => {
    const seen: Any[] = [];
    return { seen, rec: { recordEvent: async (t: string, e: Any) => { seen.push({ t, ...e, type: 'event' }); return null; }, recordHarness: async (t: string, e: Any) => { seen.push({ t, ...e, type: 'harness' }); return null; } } };
  };
  const event = (eventType: string, payload: Any) => ({ eventId: 'e1', eventType, eventVersion: 1, tenantId: 't1', workItemId: WI, projectId: 'p1', actor: 'orchestrator', occurredAt: at, payload, correlationId: 'c', schemaRef: 's', prevHash: '', entryHash: '' });

  it('EventService.Append records deliverable.recorded (failures logged, never thrown)', async () => {
    const warns: string[] = [];
    const deps = { events: { append: async (e: Any) => ({ event: event(e.eventType, e.payload) }) }, logger: { warn: (m: string) => warns.push(m) } } as unknown as GrpcDeps;
    const server = new PlatformGrpcServer(deps, '');
    const { seen, rec } = recorder();
    server.attachDeliverables(rec);
    const payload = { source: 'spec', version: 2, status: 'draft', produced_by: 'product', data: { goal: 'g' } };
    const r = await call(server, 'events', 'Append', { eventType: 'deliverable.recorded', tenantId: 't1', workItemId: WI, actor: 'o', payload: jsonToStruct(payload) });
    expect(r.err).toBeNull();
    expect(seen).toEqual([{ t: 't1', type: 'event', workItemId: WI, projectId: 'p1', payload }]);
    // other events are ignored; a failing recorder does not fail the append
    await call(server, 'events', 'Append', { eventType: 'work_item.state_changed', tenantId: 't1', workItemId: WI, actor: 'o', payload: jsonToStruct({}) });
    expect(seen).toHaveLength(1);
    server.attachDeliverables({ recordEvent: async () => { throw new Error('db down'); }, recordHarness: async () => null });
    expect((await call(server, 'events', 'Append', { eventType: 'deliverable.recorded', tenantId: 't1', workItemId: WI, actor: 'o', payload: jsonToStruct(payload) })).err).toBeNull();
    expect(warns).toContain('deliverable capture failed (best effort)');
  });

  it('EvidenceService.Record captures the FULL harness design artifact and flags the cut summary', async () => {
    const recorded: Any[] = [];
    const deps = {
      evidence: { record: async (_t: string, input: Any) => { recorded.push(input); return { evidenceId: 'ev_x', evidenceVersion: 1 }; }, bind: async () => undefined },
      workflows: { getTask: async () => ({ workItemId: WI }) },
    } as unknown as GrpcDeps;
    const server = new PlatformGrpcServer(deps, '');
    const { seen, rec } = recorder();
    server.attachDeliverables(rec);
    const bigUi = { ...uiSpec, screens: Array.from({ length: 60 }, (_v, i) => ({ id: `S${i}`, name: `Screen ${i}`, purpose: 'p'.repeat(40), elements: ['a'] })) };
    const data = { summary: 'done', output_schema: 'ui-spec@1', design_artifact: bigUi };
    const r = await call(server, 'evidence', 'Record', { scope: { tenantId: 't1', projectId: 'p1' }, evidence: jsonToStruct({ kind: 'harness_completion', produced_by: 'harness', task_id: 't_ui', session_id: 's', contract_hash: 'h', data }) });
    expect(r.err).toBeNull();
    expect(recorded[0].summary.length).toBe(2000);
    expect(recorded[0].limitations[0]).toMatchObject({ code: 'SUMMARY_TRUNCATED' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'harness', workItemId: WI, taskId: 't_ui', evidenceId: 'ev_x', projectId: 'p1' });
    expect(seen[0].data.design_artifact.screens).toHaveLength(60);
  });
});
