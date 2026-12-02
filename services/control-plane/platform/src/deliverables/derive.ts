/**
 * Derivation of the SDLC deliverables of a work item (PURE, deterministic given its input): recorded sources
 * (work.deliverables: orchestrator spec / brief / plan / PRD + harness role outputs) and platform facts (tasks, backlog,
 * review change sets + findings, QA report, releases + deployments + rollbacks) → the 7 steps × 32 catalog deliverables,
 * each rendered as a viewable document (markdown), diagram (mermaid) or page (self-contained, script-free html).
 *
 * States: `ready` (rendered from a source), `pending` (step not reached / in progress), `missing` (the step is passed
 * but nothing was produced — the reason says what is absent), `not_applicable` (out of scope, with the reason).
 */
import type { QaReport } from '../evidence/qa-report.js';
import { CATALOG, STEPS, SUPPORTING, type DeliverableKind, type SourceKind, type StepKey, type StepNo, type SupportingKind } from './catalog.js';
import {
  erComment, erToken, escapeHtml, htmlPage, humanize, mdCell, mdList, mdTable, mdText, mdValue, mmId, mmLabel, obj, objs, slug, str, strs,
} from './render.js';
import { cells, codeView, dashboardMarkdown, designSystemMarkdown, designSystemSections, themeOf } from './views.js';

// ------------------------------------------------------------------ input
export interface SourceRecord {
  kind: SourceKind; version: number; status: string; producedBy: string;
  taskId?: string | null; evidenceId?: string | null; data: Record<string, unknown>;
  createdAt: string; updatedAt?: string;
  /** Recovered from a truncated evidence summary (runs recorded before deliverable capture). */
  truncated?: boolean;
  /** `recorded` (work.deliverables) or `fallback` (approval package / spec_requirements / evidence summary). */
  origin?: 'recorded' | 'fallback';
}
export interface WorkItemFacts { workItemId: string; title: string; status: string; level?: string; riskTier?: string; projectId?: string | null; description?: string | null; priority?: string | null }
export interface TaskFacts { taskId?: string; nodeId?: string; role: string; title: string; status?: string; dependsOn?: string[]; acceptanceRefs?: string[] }
export interface BacklogFacts {
  parent?: { workItemId: string; title: string; level: string; parent?: { workItemId: string; title: string; level: string } | null } | null;
  children: Array<{ workItemId: string; title: string; level: string; status: string; priority: string | null }>;
}
export interface ChangeSetFacts {
  changeSetId: string; title: string; source: string; sourceRef: string; status: string; url?: string | null; headCommit?: string | null; baseCommit?: string | null; taskId?: string | null;
  /** Files of the change set's current revision; `diff` = that file's unified diff text when loaded. */
  files: Array<{ path: string; status: string; additions: number; deletions: number; diff?: string }>;
  findings: Array<{ severity: string; category: string; title: string; filePath: string; line?: number | null; status: string; rationale?: string; source?: string }>;
  decisions?: Array<{ reviewer: string; decision: string; body?: string; createdAt?: string }>;
}
export interface ReleaseFacts {
  releaseId: string; version: string; title: string; notes: string; status: string; artifacts: Array<{ name: string; digest: string }>; releasedAt?: string | null; createdAt?: string;
  deployments: Array<{ deploymentId: string; kind: string; status: string; environment: string; version: string; createdAt: string; finishedAt?: string | null; error?: string | null }>;
  rollbacks: Array<{ rollbackId: string; trigger: string; reason: string; status: string; createdAt: string }>;
}
export interface DeriveInput {
  workItem: WorkItemFacts;
  sources: SourceRecord[];
  /** Platform tasks of the work item's latest plan (status known), or the plan descriptor nodes. */
  tasks?: TaskFacts[];
  backlog?: BacklogFacts | null;
  changeSets?: ChangeSetFacts[];
  qaReport?: QaReport | null;
  releases?: ReleaseFacts[];
}

// ------------------------------------------------------------------ output (tRPC contract with the console)
export type DeliverableState = 'ready' | 'pending' | 'not_applicable' | 'missing';
export type DeliverableFormat = 'markdown' | 'mermaid' | 'html' | 'json';
export type StepState = 'done' | 'in_progress' | 'pending' | 'blocked';
/** How the console previews a deliverable (`format` / `content` stay the exportable source). */
export type DeliverableView = 'document' | 'diagram' | 'canvas' | 'design_system' | 'dashboard' | 'code';
export interface DiagramViewData { caption?: string }
export interface CanvasScreen { id: string; name: string; group?: string; width: number; height: number; html: string }
export interface CanvasViewData { pages: Array<{ name: string; screens: CanvasScreen[] }> }
export type DesignSectionKey = 'overview' | 'colors' | 'typography' | 'spacing' | 'radius' | 'shadows' | 'components' | 'assets';
export interface DesignToken { name: string; value: string; description?: string }
export interface DesignSystemViewData { sections: Array<{ key: DesignSectionKey; title: string; markdown?: string; tokens?: DesignToken[] }> }
export type Tone = 'ok' | 'warn' | 'bad' | 'info';
export interface DashboardTab {
  key: string; title: string;
  tiles?: Array<{ label: string; value: string; note?: string; tone?: Tone }>;
  tables?: Array<{ title: string; columns: string[]; rows: string[][] }>;
  series?: Array<{ title: string; unit?: string; points: Array<{ x: string; y: number }> }>;
}
export interface DashboardViewData { tabs: DashboardTab[] }
export interface CodeFile { path: string; language?: string; status?: 'added' | 'modified' | 'deleted'; diff?: string; content?: string; truncated?: boolean }
export interface CodeViewData { files: CodeFile[]; summary?: string; truncated?: boolean }
export type ViewData = DiagramViewData | CanvasViewData | DesignSystemViewData | DashboardViewData | CodeViewData | Record<string, unknown>;
export interface Deliverable {
  kind: DeliverableKind | SupportingKind; title: string; state: DeliverableState; reason?: string; format: DeliverableFormat;
  view: DeliverableView; viewData?: ViewData;
  content?: string; data?: unknown; version?: number; status?: string; producedBy?: string; source?: string; updatedAt?: string; href?: string;
  /** Supporting record (discovery brief, clarifications): shown, not counted. */
  supporting?: boolean;
  /** Rendered from a truncated legacy evidence summary: parts of the source may be lost. */
  truncated?: boolean;
}
export interface Step { step: StepNo; key: StepKey; title: string; objective: string; state: StepState; counts: { ready: number; total: number; notApplicable: number }; items: Deliverable[] }

// ------------------------------------------------------------------ progress
const RANK: Record<string, number> = { intake: 0, discovery: 0, clarifying: 0, specified: 1, planned: 2, in_progress: 3, verifying: 4, awaiting_approval: 5, releasing: 6, rolled_back: 6, done: 7 };
const STOPPED = new Set(['rejected', 'cancelled']);
const DESIGN3_ROLES = new Set(['architect', 'database', 'security']);
const UI_ROLES = new Set(['designer', 'frontend']);
const API_ROLES = new Set(['backend', 'integration', 'ai_engineer']);
const UI_WORDS = /\b(ui|screen|page|button|form|click|modal|dialog|display(?:s|ed)?|view|dashboard|navigat\w*|user interface|frontend|layout|menu|tab)\b/i;

interface Ctx {
  in: DeriveInput; wi: WorkItemFacts; rank: number; stopped: boolean;
  latest: Partial<Record<SourceKind, SourceRecord>>; all: SourceRecord[]; tasks: TaskFacts[]; roles: Set<string>; planKnown: boolean;
  files: Array<{ path: string; status: string; additions: number; deletions: number; changeSetId: string }>;
}

function latestOf(sources: SourceRecord[], kind: SourceKind): SourceRecord | undefined {
  const xs = sources.filter((s) => s.kind === kind);
  const order = (s: SourceRecord) => (s.origin === 'fallback' ? 0 : 1);
  return xs.sort((a, b) => order(a) - order(b) || a.version - b.version || str(a.updatedAt ?? a.createdAt).localeCompare(str(b.updatedAt ?? b.createdAt))).pop();
}

function planTasksOf(input: DeriveInput, plan: SourceRecord | undefined): TaskFacts[] {
  if (input.tasks?.length) return input.tasks;
  return objs(plan?.data.tasks).map((t) => ({ nodeId: str(t.id), role: str(t.role), title: str(t.title), dependsOn: strs(t.depends_on), acceptanceRefs: strs(t.acceptance_refs) }));
}

function makeCtx(input: DeriveInput): Ctx {
  const latest: Ctx['latest'] = {};
  for (const k of new Set(input.sources.map((s) => s.kind))) latest[k] = latestOf(input.sources, k);
  const tasks = planTasksOf(input, latest.plan);
  const stopped = STOPPED.has(input.workItem.status);
  // a stopped work item: how far it got is read from the facts it left
  let rank = RANK[input.workItem.status] ?? 0;
  if (stopped) rank = (input.changeSets?.length ? 3 : 0) || (tasks.length || latest.plan ? 2 : 0) || (latest.spec?.status === 'approved' ? 1 : 0);
  const files = (input.changeSets ?? []).flatMap((c) => c.files.map((f) => ({ ...f, changeSetId: c.changeSetId })));
  return { in: input, wi: input.workItem, rank, stopped, latest, all: input.sources, tasks, roles: new Set(tasks.map((t) => t.role)), planKnown: tasks.length > 0, files };
}

function tasksDone(c: Ctx, roles: Set<string>): boolean {
  const xs = c.tasks.filter((t) => roles.has(t.role));
  return xs.length > 0 && xs.every((t) => t.status === 'completed' || t.status === 'cancelled');
}
function reached(c: Ctx, s: StepNo): boolean {
  switch (s) {
    case 1: return true;
    case 2: return c.rank >= 1 || !!c.latest.spec;
    case 3: case 4: return c.rank >= 2;
    case 5: return c.rank >= 3;
    case 6: return c.rank >= 4;
    case 7: return c.rank >= 5;
  }
}
function passed(c: Ctx, s: StepNo): boolean {
  switch (s) {
    case 1: return c.rank >= 1 || c.latest.spec?.status === 'approved';
    case 2: return c.rank >= 2 || c.planKnown;
    case 3: return c.rank >= 4 || (c.rank >= 3 && tasksDone(c, DESIGN3_ROLES));
    case 4: return c.rank >= 4 || (c.rank >= 3 && tasksDone(c, new Set(['designer'])));
    case 5: return c.rank >= 4;
    case 6: return c.rank >= 5 || c.in.qaReport?.verdict === 'passed' && c.rank >= 4;
    case 7: return c.rank >= 7;
  }
}

type Partial_ = Omit<Deliverable, 'kind' | 'title' | 'format' | 'view'> & { format?: DeliverableFormat };
const ready = (content: string, meta: Omit<Partial_, 'state' | 'content'> = {}): Partial_ => ({ state: 'ready', content, ...meta });
const na = (reason: string): Partial_ => ({ state: 'not_applicable', reason });
function absent(c: Ctx, step: StepNo, missingReason: string): Partial_ {
  if (passed(c, step)) return { state: 'missing', reason: missingReason };
  if (reached(c, step)) return c.stopped ? { state: 'pending', reason: `not produced: the work item is ${c.wi.status}` } : { state: 'pending', reason: 'not produced yet: the step is in progress' };
  return { state: 'pending', reason: c.stopped ? `step not reached: the work item is ${c.wi.status}` : 'step not reached yet' };
}
const meta = (s: SourceRecord | undefined): Omit<Partial_, 'state' | 'content'> => (s ? {
  version: s.version, status: s.status, producedBy: s.producedBy, source: `${s.kind}${s.origin === 'fallback' ? ' (fallback)' : ''} v${s.version}`, updatedAt: s.updatedAt ?? s.createdAt,
  ...(s.truncated ? { truncated: true } : {}),
} : {});
const truncNote = (s: SourceRecord | undefined) => (s?.truncated ? '\n\n> Note: recovered from a truncated evidence summary (recorded before full capture) — parts of the design may be missing.' : '');

// ------------------------------------------------------------------ scope
function specAcs(c: Ctx) { return objs(c.latest.spec?.data.acceptance ?? c.latest.prd?.data.acceptance); }
function uiInScope(c: Ctx): boolean | null {
  if (c.latest['ui-spec'] || [...c.roles].some((r) => UI_ROLES.has(r))) return true;
  const acs = specAcs(c);
  if (acs.some((a) => strs(a.verification_methods).some((m) => ['e2e', 'visual', 'a11y'].includes(m)) || UI_WORDS.test(`${str(a.statement)} ${str(a.given)} ${str(a.when)} ${str(a.then)}`))) return true;
  if (c.planKnown || (c.latest.spec && acs.length)) return false;
  return null;
}
function dataInScope(c: Ctx): boolean | null {
  if (c.latest['data-model'] || c.roles.has('database') || migrationFiles(c).length) return true;
  return c.planKnown ? false : null;
}
function apiInScope(c: Ctx): boolean | null {
  if (c.latest['api-spec'] || [...c.roles].some((r) => API_ROLES.has(r)) || str(c.latest['design-note']?.data.interface_contract)) return true;
  // the architect's design note (interface contract) is still to come: undecided, not "no API"
  if (c.roles.has('architect') && !c.latest['design-note']) return null;
  return c.planKnown ? false : null;
}
const MIGRATION_RE = /(^|\/)(migrations?|migrate|alembic|flyway|liquibase|schema)\/|\.sql$/i;
const TEST_RE = /(^|\/)(tests?|__tests__|e2e|spec|specs|cypress|playwright)\/|[._-](test|spec)\.[a-z0-9]+$|_test\.(go|py)$|^test_[^/]*\.py$|\/test_[^/]*\.py$/i;
const CI_RE = /(^|\/)\.github\/workflows\/|(^|\/)\.gitlab-ci\.ya?ml$|(^|\/)Jenkinsfile$|(^|\/)azure-pipelines\.ya?ml$|(^|\/)\.circleci\/|(^|\/)bitbucket-pipelines\.ya?ml$/i;
function migrationFiles(c: Ctx) { return c.files.filter((f) => MIGRATION_RE.test(f.path)); }

// ------------------------------------------------------------------ step 1
type Req = { id: string; kind: string; text: string; priority: string; source: string; refs: string[] };
function requirementsOf(spec: SourceRecord | undefined): Req[] {
  return objs(spec?.data.requirements).map((r) => {
    const id = str(r.id ?? r.requirement_id ?? r.requirementId).trim();
    const k = str(r.kind ?? r.type).toLowerCase().replace(/[\s-]+/g, '_');
    const p = /^(BR|FR|NFR)[-_]/i.exec(id)?.[1]?.toLowerCase();
    const kind = k === 'br' || k === 'business' ? 'business' : k === 'fr' || k === 'functional' ? 'functional' : k === 'nfr' || k === 'non_functional' || k === 'nonfunctional' ? 'non_functional'
      : p === 'br' ? 'business' : p === 'fr' ? 'functional' : p === 'nfr' ? 'non_functional' : '';
    return { id, kind, text: str(r.text ?? r.statement), priority: str(r.priority), source: str(r.source), refs: strs(r.acceptance_refs ?? r.acceptanceRefs) };
  }).filter((r) => r.id && r.text && r.kind);
}
const REQ_HEAD = ['ID', 'Requirement', 'Priority', 'Source', 'Acceptance criteria'];
const reqRows = (xs: Req[], specLabel: string) => xs.map((r) => [r.id, r.text, r.priority || '-', r.source || specLabel, r.refs.join(', ') || '-']);
const specLabel = (s: SourceRecord) => `spec v${s.version}`;

function requirementsDeliverable(c: Ctx, kind: 'business' | 'functional' | 'non_functional', title: string): Partial_ {
  const spec = c.latest.spec ?? c.latest.prd;
  if (!spec) return absent(c, 1, 'no specification was recorded for the work item');
  const typed = requirementsOf(spec).filter((r) => r.kind === kind);
  if (typed.length) return ready(`# ${title}\n\n${mdTable(REQ_HEAD, reqRows(typed, specLabel(spec)))}${truncNote(spec)}`, { ...meta(spec), data: typed });
  // specs drafted before typed requirements: behaviours (EARS) are the functional, constraints the non-functional ones
  const legacy = kind === 'functional' ? strs(spec.data.behaviors_ears ?? spec.data.behaviors).map((t, i) => ({ id: `FR-B${i + 1}`, text: t }))
    : kind === 'non_functional' ? strs(spec.data.constraints).map((t, i) => ({ id: `NFR-C${i + 1}`, text: t })) : [];
  if (legacy.length) {
    const from = kind === 'functional' ? 'behaviour (EARS)' : 'constraint';
    return ready(`# ${title}\n\n_Derived from the spec ${from}s (the spec has no typed ${title.toLowerCase()})._\n\n${mdTable(REQ_HEAD, legacy.map((r) => [r.id, r.text, '-', `${specLabel(spec)} ${from}`, '-']))}`, { ...meta(spec), data: legacy });
  }
  if (kind === 'business') {
    const brief = obj(c.latest.discovery_brief?.data.brief);
    const fromBrief = [str(brief.value_hypothesis), ...strs(brief.success_metrics)].filter(Boolean).map((t, i) => ({ id: `BR-D${i + 1}`, text: t }));
    if (fromBrief.length) return ready(`# ${title}\n\n_Derived from the discovery brief (value hypothesis, success metrics)._\n\n${mdTable(REQ_HEAD, fromBrief.map((r) => [r.id, r.text, '-', `discovery brief v${c.latest.discovery_brief!.version}`, '-']))}`, { ...meta(c.latest.discovery_brief), data: fromBrief });
  }
  return passed(c, 1) || spec.status === 'approved' ? { state: 'missing', reason: `the spec (v${spec.version}) states no ${title.toLowerCase()}`, ...meta(spec) } : { state: 'pending', reason: `the spec draft (v${spec.version}) has no ${title.toLowerCase()} yet`, ...meta(spec) };
}

function businessRules(c: Ctx): Partial_ {
  const spec = c.latest.spec ?? c.latest.prd;
  if (!spec) return absent(c, 1, 'no specification was recorded for the work item');
  const rules = strs(spec.data.rules);
  if (!rules.length) return na(`the spec (v${spec.version}) states no business rules`);
  const rows = rules.map((r, i) => {
    const m = /^([A-Z][A-Z0-9]*-\d+[A-Za-z0-9]*)\s*[:.)\-–]\s*(.+)$/s.exec(r);
    return m ? [m[1], m[2], '-', specLabel(spec)] : [`RULE-${i + 1}`, r, '-', specLabel(spec)];
  });
  return ready(`# Business Rules\n\n${mdTable(['ID', 'Rule', 'Priority', 'Source'], rows)}`, { ...meta(spec), data: rows.map((r) => ({ id: r[0], rule: r[1] })) });
}

function discoveryBrief(c: Ctx): Partial_ {
  const b = c.latest.discovery_brief;
  if (!b) return c.latest.spec ? na('no discovery brief: the tier skips discovery') : absent(c, 1, 'no discovery brief was recorded');
  const d = b.data;
  const parts = [`# Discovery Brief (round ${str(d.round) || b.version})`, `**Ready:** ${d.ready === true ? 'yes' : 'no'}${str(d.phase) ? ` · **Phase:** ${mdText(d.phase)}` : ''}${str(d.tier) ? ` · **Tier:** ${mdText(d.tier)}` : ''}`,
    mdValue(obj(d.brief))];
  if (strs(d.gaps).length) parts.push(`## Open gaps\n\n${mdList(strs(d.gaps))}`);
  if (strs(d.required_topics).length) parts.push(`## Required topics\n\n${mdList(strs(d.required_topics))}`);
  return ready(parts.join('\n\n'), { ...meta(b), data: d });
}

function clarifications(c: Ctx): Partial_ {
  const spec = c.latest.spec ?? c.latest.prd;
  if (!spec) return absent(c, 1, 'no specification was recorded for the work item');
  const answered = objs(spec.data.answered);
  const open = objs(spec.data.open_questions);
  if (!answered.length && !open.length) return na('no clarification was needed');
  const parts = ['# Clarifications'];
  if (answered.length) parts.push(`## Answered\n\n${mdTable(['ID', 'Question', 'Answer'], answered.map((q) => [q.question_id, q.question ?? q.text, q.answer]))}`);
  if (open.length) parts.push(`## Open questions\n\n${mdTable(['ID', 'Question', 'Blocking', 'Recommended'], open.map((q) => [q.question_id, q.text, q.blocking === true ? 'yes' : 'no', q.recommended]))}`);
  return ready(parts.join('\n\n'), { ...meta(spec), data: { answered, open } });
}

// ------------------------------------------------------------------ step 2
function acMarkdown(acs: Array<Record<string, unknown>>): string {
  if (!acs.length) return '_None._';
  return acs.map((a) => {
    const id = str(a.id ?? a.ac_id ?? a.acId) || 'AC';
    const g = str(a.given); const w = str(a.when); const t = str(a.then);
    const lines = [`### ${mdText(id)}`, mdText(a.statement ?? a.stmt)];
    if (g || w || t) lines.push(`- **Given** ${mdText(g) || '-'}`, `- **When** ${mdText(w) || '-'}`, `- **Then** ${mdText(t) || '-'}`);
    else lines.push(`- **Given** the system in its current state`, `- **When** the behaviour is exercised`, `- **Then** ${mdText(a.statement ?? a.stmt)}`);
    const methods = strs(a.verification_methods ?? a.verificationMethods);
    if (methods.length) lines.push(`- _Verification:_ ${methods.map(mdText).join(', ')}${a.min_proof_level ? ` · min proof P${str(a.min_proof_level).replace(/^P/, '')}` : ''}`);
    return lines.join('\n');
  }).join('\n\n');
}

function prdDoc(c: Ctx, src: SourceRecord, composed: boolean): string {
  const d = src.data;
  const brief = obj(c.latest.discovery_brief?.data.brief);
  const reqs = requirementsOf(src);
  const sec = (title: string, body: string) => `## ${title}\n\n${body}`;
  const parts = [`# PRD — ${mdText(str(d.title) || c.wi.title)}`];
  if (composed) parts.push(`_Composed from spec v${src.version}${c.latest.discovery_brief ? ` and discovery brief v${c.latest.discovery_brief.version}` : ''} of work item ${mdText(c.wi.workItemId)}._`);
  if (str(d.request)) parts.push(sec('Request', mdText(d.request)));
  if (str(brief.problem)) parts.push(sec('Problem', mdText(brief.problem)));
  if (strs(brief.users).length) parts.push(sec('Users', mdList(strs(brief.users))));
  parts.push(sec('Goal', mdText(d.goal) || '_Not stated._'));
  if (str(brief.value_hypothesis)) parts.push(sec('Value hypothesis', mdText(brief.value_hypothesis)));
  if (strs(brief.success_metrics).length) parts.push(sec('Success metrics', mdList(strs(brief.success_metrics))));
  parts.push(sec('Non-goals', mdList(strs(d.non_goals))));
  for (const [k, t] of [['business', 'Business requirements'], ['functional', 'Functional requirements'], ['non_functional', 'Non-functional requirements']] as const) {
    const xs = reqs.filter((r) => r.kind === k);
    if (xs.length) parts.push(sec(t, mdTable(REQ_HEAD, reqRows(xs, specLabel(src)))));
  }
  if (strs(d.behaviors_ears).length) parts.push(sec('Behaviours (EARS)', mdList(strs(d.behaviors_ears))));
  if (strs(d.rules).length) parts.push(sec('Business rules', mdList(strs(d.rules))));
  parts.push(sec('Acceptance criteria', acMarkdown(objs(d.acceptance))));
  if (strs(d.constraints).length) parts.push(sec('Constraints', mdList(strs(d.constraints))));
  if (strs(d.assumptions).length) parts.push(sec('Assumptions', mdList(strs(d.assumptions))));
  const oq = objs(d.open_questions);
  if (oq.length) parts.push(sec('Open questions', mdList(oq.map((q) => `${str(q.text)}${q.blocking === true ? ' (blocking)' : ''}`))));
  return parts.join('\n\n');
}
function prd(c: Ctx): Partial_ {
  if (c.latest.prd) return ready(prdDoc(c, c.latest.prd, false), { ...meta(c.latest.prd), data: c.latest.prd.data });
  if (c.latest.spec) return ready(prdDoc(c, c.latest.spec, true), { ...meta(c.latest.spec), source: `composed from spec v${c.latest.spec.version}` });
  return absent(c, 2, 'no PRD or specification was recorded');
}

function backlogRows(c: Ctx) {
  const b = c.in.backlog;
  const rows: unknown[][] = [];
  if (b?.parent?.parent) rows.push([b.parent.parent.workItemId, b.parent.parent.level, b.parent.parent.title, '-', '-']);
  if (b?.parent) rows.push([b.parent.workItemId, b.parent.level, b.parent.title, '-', '-']);
  rows.push([c.wi.workItemId, c.wi.level ?? 'story', `${c.wi.title} (this item)`, c.wi.priority ?? '-', c.wi.status]);
  for (const ch of b?.children ?? []) rows.push([ch.workItemId, ch.level, ch.title, ch.priority ?? '-', ch.status]);
  return rows;
}
function productBacklog(c: Ctx): Partial_ {
  if (!reached(c, 2)) return absent(c, 2, '');
  const rows = backlogRows(c);
  const tasks = c.tasks.length ? `\n\n## Planned work\n\n${mdTable(['Task', 'Role', 'Title', 'Status', 'Acceptance'], c.tasks.map((t) => [t.nodeId ?? t.taskId, t.role, t.title, t.status ?? 'planned', (t.acceptanceRefs ?? []).join(', ')]))}` : '';
  return ready(`# Product Backlog\n\n${mdTable(['ID', 'Level', 'Title', 'Priority (MoSCoW)', 'Status'], rows)}${tasks}`, { source: 'platform backlog', data: { items: rows.map((r) => ({ workItemId: r[0], level: r[1], title: r[2], priority: r[3], status: r[4] })) } });
}
function hierarchy(c: Ctx): Partial_ {
  if (!reached(c, 2)) return absent(c, 2, '');
  const b = c.in.backlog;
  const lines: string[] = [];
  let depth = 0;
  const line = (level: string, title: string, id: string, extra = '') => lines.push(`${'  '.repeat(depth)}- **${mdText(humanize(level))}:** ${mdText(title)} (\`${mdText(id)}\`)${extra}`);
  if (b?.parent?.parent) { line(b.parent.parent.level, b.parent.parent.title, b.parent.parent.workItemId); depth++; }
  if (b?.parent) { line(b.parent.level, b.parent.title, b.parent.workItemId); depth++; }
  line(c.wi.level ?? 'story', c.wi.title, c.wi.workItemId, ' ← this item');
  depth++;
  for (const ch of b?.children ?? []) line(ch.level, ch.title, ch.workItemId, ` — ${mdText(ch.status)}`);
  const brief = obj(c.latest.discovery_brief?.data.brief);
  const spec = c.latest.spec ?? c.latest.prd;
  let story = '';
  if ((c.wi.level ?? 'story') === 'story' && spec) {
    const who = strs(brief.users)[0] || 'user';
    story = `\n\n## User story\n\n> As a ${mdText(who)}, I want ${mdText(str(spec.data.goal) || c.wi.title)}${str(brief.value_hypothesis) ? `, so that ${mdText(brief.value_hypothesis)}` : ''}.\n\n${objs(spec.data.acceptance).length} acceptance criteria (see Acceptance Criteria).`;
  }
  return ready(`# Epics, Features & User Stories\n\n${lines.join('\n')}${story}`, { source: 'platform backlog', ...(spec ? { version: spec.version } : {}) });
}
function acceptanceCriteria(c: Ctx): Partial_ {
  const spec = c.latest.spec ?? c.latest.prd;
  if (!spec) return absent(c, 2, 'no specification was recorded');
  const acs = objs(spec.data.acceptance);
  if (!acs.length) return passed(c, 2) ? { state: 'missing', reason: `the spec (v${spec.version}) has no acceptance criteria`, ...meta(spec) } : { state: 'pending', reason: 'the spec has no acceptance criteria yet', ...meta(spec) };
  return ready(`# Acceptance Criteria\n\n${acMarkdown(acs)}`, { ...meta(spec), data: acs });
}

// ------------------------------------------------------------------ step 3
function endpointsOf(api: Record<string, unknown>): Array<{ method: string; path: string; summary: string; security: string; responses: string }> {
  const out: Array<{ method: string; path: string; summary: string; security: string; responses: string }> = [];
  for (const [path, ops] of Object.entries(obj(api.paths))) {
    for (const [method, op] of Object.entries(obj(ops))) {
      const o = obj(op);
      out.push({ method: method.toUpperCase(), path, summary: str(o.summary), security: strs(o.security).join(', ') || 'public', responses: Object.keys(obj(o.responses)).join(', ') });
    }
  }
  return out;
}
function apiSpecs(c: Ctx): SourceRecord[] {
  // latest api-spec per task (several builders may each publish the API they built)
  const byTask = new Map<string, SourceRecord>();
  for (const s of c.all.filter((x) => x.kind === 'api-spec').sort((a, b) => a.version - b.version)) byTask.set(s.taskId ?? `v${s.version}`, s);
  return [...byTask.values()];
}
const endpointTable = (eps: ReturnType<typeof endpointsOf>) => mdTable(['Method', 'Path', 'Summary', 'Security', 'Responses'], eps.map((e) => [e.method, e.path, e.summary, e.security, e.responses]));

function architectureDiagram(c: Ctx): Partial_ {
  const dn = c.latest['design-note'];
  if (!dn) return absent(c, 3, 'no architecture design (design-note) was produced');
  const modules = strs(dn.data.modules);
  const lines = ['flowchart LR', `  client(["${mmLabel('Client / caller')}"])`];
  const contract = str(dn.data.interface_contract);
  if (contract) lines.push(`  contract{{"${mmLabel(`Interface contract: ${contract}`, 120)}"}}`, '  client --> contract');
  lines.push(`  subgraph sys["${mmLabel(c.wi.title)}"]`);
  const ids = modules.map((m, i) => `${mmId(m.split(/[\s:(]/)[0], 'm')}_${i}`);
  modules.forEach((m, i) => lines.push(`    ${ids[i]}["${mmLabel(m)}"]`));
  if (!modules.length) lines.push(`    core["${mmLabel('(no modules listed)')}"]`);
  lines.push('  end');
  lines.push(`  ${contract ? 'contract' : 'client'} --> sys`);
  const dm = c.latest['data-model'];
  if (dm) {
    lines.push(`  db[("${mmLabel(`Database: ${objs(dm.data.entities).map((e) => str(e.name)).join(', ')}`, 100)}")]`, '  sys --> db');
  }
  const eps = apiSpecs(c).flatMap((s) => endpointsOf(s.data));
  if (eps.length) lines.push(`  api["${mmLabel(`API: ${eps.slice(0, 6).map((e) => `${e.method} ${e.path}`).join(', ')}${eps.length > 6 ? ' …' : ''}`, 140)}"]`, '  sys --- api');
  return ready(lines.join('\n'), { ...meta(dn), format: 'mermaid', viewData: { caption: `Architecture of ${c.wi.title} (design-note v${dn.version}): ${modules.length} module(s)${dm ? ', data store' : ''}${eps.length ? `, ${eps.length} endpoint(s)` : ''}` }, data: { modules, interfaceContract: contract } });
}

function erd(c: Ctx): Partial_ {
  const dm = c.latest['data-model'];
  if (!dm) {
    const scope = dataInScope(c);
    return scope === false ? na('no data model change in scope (no database task planned)') : absent(c, 3, 'no data model (data-model) was produced');
  }
  const entities = objs(dm.data.entities);
  const names = new Map<string, string>();
  for (const e of entities) names.set(str(e.name).toLowerCase(), erToken(str(e.name).toUpperCase(), 'ENTITY'));
  const ent = (n: string) => names.get(n.toLowerCase()) ?? erToken(n.toUpperCase(), 'ENTITY');
  const lines = ['erDiagram'];
  const rels: string[] = [];
  const seen = new Set<string>();
  for (const e of entities) {
    lines.push(`  ${ent(str(e.name))} {`);
    for (const f of objs(e.fields)) {
      const keys = [f.primary_key === true ? 'PK' : '', str(f.references) ? 'FK' : ''].filter(Boolean).join(', ');
      const note = [str(f.references) ? `ref ${str(f.references)}` : '', f.pii === true ? 'PII' : '', f.nullable === false ? 'not null' : ''].filter(Boolean).join('; ');
      lines.push(`    ${erToken(str(f.type) || 'text', 'text')} ${erToken(str(f.name), 'field')}${keys ? ` ${keys}` : ''}${note ? ` "${erComment(note)}"` : ''}`);
      const ref = str(f.references);
      if (ref) {
        const target = ref.split('.')[0]!;
        const key = `${target.toLowerCase()}>${str(e.name).toLowerCase()}`;
        if (!seen.has(key)) { seen.add(key); rels.push(`  ${ent(target)} ||--o{ ${ent(str(e.name))} : "${erComment(str(f.name))}"`); }
      }
    }
    lines.push('  }');
  }
  const CARD: Record<string, string> = { '1:1': '||--||', '1:n': '||--o{', 'n:m': '}o--o{' };
  for (const r of objs(dm.data.relations)) {
    const key = `${str(r.from_entity).toLowerCase()}>${str(r.to_entity).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rels.push(`  ${ent(str(r.from_entity))} ${CARD[str(r.cardinality)] ?? '||--o{'} ${ent(str(r.to_entity))} : "${erComment(str(r.cardinality) || 'relates')}"`);
  }
  return ready([...lines, ...rels].join('\n'), { ...meta(dm), format: 'mermaid', viewData: { caption: `Entity-relationship diagram (data-model v${dm.version}): ${entities.length} entit${entities.length === 1 ? 'y' : 'ies'}, ${rels.length} relation(s)` }, data: dm.data });
}

function apiSpecification(c: Ctx): Partial_ {
  const dn = c.latest['design-note'];
  const contract = str(dn?.data.interface_contract);
  const specs = apiSpecs(c);
  if (!contract && !specs.length) {
    const scope = apiInScope(c);
    return scope === false ? na('no API in scope (no backend / integration task planned)') : absent(c, 3, 'no interface contract or API spec was produced');
  }
  const parts = ['# API Specification'];
  if (contract) parts.push(`## Interface contract (architect, contract-first)\n\n\`\`\`\n${contract.replace(/```/g, "'''")}\n\`\`\``);
  for (const s of specs) {
    const title = str(s.data.title);
    parts.push(`## ${title ? mdText(title) : 'Implemented API'} (OpenAPI ${mdText(s.data.openapi) || '3'}${s.taskId ? `, task ${mdText(s.taskId)}` : ''})\n\n${endpointTable(endpointsOf(s.data))}`);
    const schemes = Object.entries(obj(s.data.security_schemes));
    if (schemes.length) parts.push(`**Security schemes:** ${schemes.map(([k, v]) => `${mdText(k)} (${mdText(v)})`).join(', ')}`);
  }
  return ready(parts.join('\n\n'), { ...meta(dn ?? specs[specs.length - 1]), data: { interfaceContract: contract, apiSpecs: specs.map((s) => s.data) } });
}

function tdd(c: Ctx): Partial_ {
  const dn = c.latest['design-note'];
  if (!dn) return absent(c, 3, 'no technical design (design-note) was produced');
  const d = dn.data;
  const spec = c.latest.spec ?? c.latest.prd;
  const parts = [`# Technical Design Document — ${mdText(c.wi.title)}`];
  parts.push(`## 1. Overview\n\n${mdText(spec?.data.goal) || mdText(c.wi.title)}`);
  parts.push(`## 2. Modules\n\n${mdList(strs(d.modules))}`);
  parts.push(`## 3. Interface contract\n\n\`\`\`\n${str(d.interface_contract).replace(/```/g, "'''") || '-'}\n\`\`\``);
  parts.push(`## 4. Design decisions\n\n${mdTable(['Decision', 'Alternatives', 'Trade-off', 'Reversal cost'], objs(d.decisions).map((x) => [x.title, strs(x.alternatives).join('; '), x.tradeoff, x.reversal_cost]))}`);
  const dm = c.latest['data-model'];
  parts.push(`## 5. Data model\n\n${dm ? mdTable(['Entity', 'Purpose', 'Fields', 'Tenant scoped'], objs(dm.data.entities).map((e) => [e.name, e.purpose, objs(e.fields).map((f) => `${str(f.name)}: ${str(f.type)}`).join(', '), e.tenant_scoped === false ? 'no' : 'yes'])) : '_No data model change._'}`);
  const eps = apiSpecs(c).flatMap((s) => endpointsOf(s.data));
  parts.push(`## 6. API\n\n${eps.length ? endpointTable(eps) : str(d.interface_contract) ? 'See the interface contract above.' : '_No API._'}`);
  const sec = c.latest['security-report'];
  parts.push(`## 7. Security\n\n${sec ? mdList(strs(sec.data.threat_model)) : '_No threat model recorded._'}`);
  parts.push(`## 8. Risks\n\n${mdList(strs(d.risks))}`);
  if (c.tasks.length) parts.push(`## 9. Implementation plan\n\n${mdTable(['Task', 'Role', 'Title', 'Depends on'], c.tasks.map((t) => [t.nodeId ?? t.taskId, t.role, t.title, (t.dependsOn ?? []).join(', ')]))}`);
  return ready(parts.join('\n\n') + truncNote(dn), { ...meta(dn), data: d });
}

function securityDesign(c: Ctx): Partial_ {
  const s = c.latest['security-report'];
  if (!s) return absent(c, 3, 'no threat model (security-report) was produced');
  const d = s.data;
  const parts = ['# Security Design', `## Threat model\n\n${mdList(strs(d.threat_model))}`,
    `## Scanners\n\n${mdTable(['Scanner', 'Status'], Object.entries(obj(d.scanners)).map(([k, v]) => [k, v]))}`,
    `## Findings\n\n${mdTable(['Severity', 'Location', 'Attack path', 'Remediation'], objs(d.findings).map((f) => [f.severity, `${str(f.file)}:${str(f.line)}`, f.attack_path, f.remediation]))}`];
  return ready(parts.join('\n\n'), { ...meta(s), data: d });
}

// ------------------------------------------------------------------ step 4
interface Screen { id: string; anchor: string; name: string; purpose: string; elements: string[]; states: string[]; refs: string[] }
function screensOf(ui: SourceRecord): Screen[] {
  const used = new Set<string>();
  return objs(ui.data.screens).map((s, i) => {
    let anchor = `screen-${slug(str(s.id) || str(s.name), `s${i + 1}`)}`;
    while (used.has(anchor)) anchor = `${anchor}-${i + 1}`;
    used.add(anchor);
    return { id: str(s.id) || `S${i + 1}`, anchor, name: str(s.name) || str(s.id) || `Screen ${i + 1}`, purpose: str(s.purpose), elements: strs(s.elements), states: strs(s.states), refs: strs(s.acceptance_refs) };
  });
}
interface Flow { actor: string; steps: string[]; raw: string }
export function parseFlow(raw: string): Flow {
  const m = /^([^:→>]{1,60}):\s*(.+)$/s.exec(raw);
  const actor = m ? m[1]!.trim() : '';
  const body = m ? m[2]! : raw;
  const steps = body.split(/\s*(?:→|->|=>|›|»|>)\s*/).map((x) => x.trim()).filter(Boolean);
  return { actor, steps: steps.length ? steps : [raw.trim()], raw };
}
function matchScreen(text: string, screens: Screen[]): Screen | undefined {
  const t = text.toLowerCase();
  return screens.find((s) => t.includes(s.name.toLowerCase())) ?? screens.find((s) => s.id.length > 1 && new RegExp(`\\b${s.id.toLowerCase().replace(/[^a-z0-9]/g, '.')}\\b`).test(t));
}
function uiAbsent(c: Ctx, what: string): Partial_ {
  const scope = uiInScope(c);
  if (scope === false) return na('no user-facing UI in scope');
  return absent(c, 4, `no UI specification (ui-spec) was produced${what ? `: ${what}` : ''}`);
}

function userFlows(c: Ctx): Partial_ {
  const ui = c.latest['ui-spec'];
  if (!ui) return uiAbsent(c, '');
  const flows = strs(ui.data.user_flows).map(parseFlow);
  if (!flows.length) return absent(c, 4, 'the UI spec lists no user flows');
  const screens = screensOf(ui);
  const lines = ['flowchart TD'];
  flows.forEach((f, fi) => {
    lines.push(`  subgraph flow${fi + 1}["${mmLabel(`Flow ${fi + 1}${f.actor ? `: ${f.actor}` : ''}`)}"]`);
    lines.push('    direction LR');
    const ids = f.steps.map((_s, si) => `f${fi + 1}s${si + 1}`);
    if (f.actor) lines.push(`    f${fi + 1}a(["${mmLabel(f.actor)}"])`);
    f.steps.forEach((s, si) => {
      const scr = matchScreen(s, screens);
      lines.push(si === f.steps.length - 1 ? `    ${ids[si]}(["${mmLabel(s)}"])` : scr ? `    ${ids[si]}["${mmLabel(`${s} [${scr.name}]`.replace(/[[\]]/g, ''))}"]` : `    ${ids[si]}["${mmLabel(s)}"]`);
    });
    const chain = [...(f.actor ? [`f${fi + 1}a`] : []), ...ids];
    if (chain.length > 1) lines.push(`    ${chain.join(' --> ')}`);
    lines.push('  end');
  });
  return ready(lines.join('\n') + (ui.truncated ? '\n%% recovered from a truncated evidence summary' : ''), { ...meta(ui), format: 'mermaid', viewData: { caption: `${flows.length} user flow(s) (ui-spec v${ui.version})` }, data: flows });
}

const SCREEN_W = 1024;
const SCREEN_H = 768;
/** Flow a screen first appears in (canvas grouping). */
function groupOf(s: Screen, flows: Flow[], screens: Screen[]): string | undefined {
  const i = flows.findIndex((f) => f.steps.some((st) => matchScreen(st, screens)?.anchor === s.anchor));
  return i < 0 ? undefined : `Flow ${i + 1}${flows[i]!.actor ? `: ${flows[i]!.actor}` : ''}`;
}
function canvasOf(ui: SourceRecord, screens: Screen[], html: (s: Screen) => string): CanvasViewData {
  const flows = strs(ui.data.user_flows).map(parseFlow);
  return { pages: [{ name: 'Screens', screens: screens.map((s) => ({ id: s.anchor, name: s.name, ...(groupOf(s, flows, screens) ? { group: groupOf(s, flows, screens)! } : {}), width: SCREEN_W, height: SCREEN_H, html: html(s) })) }] };
}

const WIRE_CSS = `.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px}
.panel{background:#fff;border:2px dashed #8c959f;border-radius:8px;padding:12px}.el{border:1px solid #afb8c1;background:#f6f8fa;border-radius:4px;padding:6px 8px;margin:6px 0;font-family:ui-monospace,monospace;font-size:12px}
.state{border:1px dashed #d4a72c;background:#fff8c5}.solo{min-height:100vh;border-radius:0;border-width:0}`;
function wirePanel(s: Screen, solo = false): string {
  return `<div class="panel${solo ? ' solo' : ''}" id="${s.anchor}"><h2>${escapeHtml(s.name)} <span class="muted">${escapeHtml(s.id)}</span></h2><p class="muted">${escapeHtml(s.purpose)}</p>`
    + `${s.elements.map((e) => `<div class="el">${escapeHtml(e)}</div>`).join('') || '<p class="muted">(no elements listed)</p>'}`
    + `${s.states.length ? `<h3>States</h3>${s.states.map((x) => `<div class="el state">${escapeHtml(x)}</div>`).join('')}` : ''}`
    + `${s.refs.length ? `<p>${s.refs.map((r) => `<span class="chip ac">${escapeHtml(r)}</span>`).join('')}</p>` : ''}</div>`;
}
function wireframes(c: Ctx): Partial_ {
  const ui = c.latest['ui-spec'];
  if (!ui) return uiAbsent(c, '');
  const screens = screensOf(ui);
  if (!screens.length) return absent(c, 4, 'the UI spec lists no screens');
  const body = `<div class="wrap"><h1>Wireframes — ${escapeHtml(c.wi.title)}</h1><p class="muted">Low-fidelity, one panel per screen (ui-spec v${ui.version}${ui.truncated ? ', recovered from a truncated summary' : ''}).</p><div class="grid">${screens.map((s) => wirePanel(s)).join('')}</div></div>`;
  return ready(htmlPage(`Wireframes — ${c.wi.title}`, body, WIRE_CSS), {
    ...meta(ui), format: 'html', data: screens,
    viewData: canvasOf(ui, screens, (s) => htmlPage(`Wireframe — ${s.name}`, wirePanel(s, true), WIRE_CSS)),
  });
}

function uiCss(theme: { primary: string; font: string }): string {
  return `body{font-family:${theme.font}}.screen{background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.12);margin:0 0 24px;overflow:hidden}.bar{background:${theme.primary};color:#fff;padding:10px 16px;font-weight:600}
.content{padding:16px}.btn{display:inline-block;background:${theme.primary};color:#fff;border-radius:6px;padding:6px 14px;margin:4px 6px 4px 0;font-weight:600;text-decoration:none}.btn.alt{background:#eaeef2;color:#24292f}
.input{border:1px solid #d0d7de;border-radius:6px;padding:8px;color:#8c959f;margin:6px 0;background:#fff}.list{border:1px solid #d0d7de;border-radius:6px;margin:6px 0}.list div{padding:6px 8px;border-bottom:1px solid #eaeef2}
.text{margin:6px 0}.states span{border:1px solid #d0d7de;border-radius:6px 6px 0 0;padding:4px 10px;margin-right:4px;font-size:12px;background:#f6f8fa}.solo{min-height:100vh;margin:0;border-radius:0;box-shadow:none}`;
}
function uiElement(e: string): string {
  const t = e.toLowerCase();
  if (/\b(button|cta|submit|save|cancel|link)\b/.test(t)) return `<span class="btn">${escapeHtml(e)}</span>`;
  if (/\b(input|field|textbox|text box|search|select|dropdown|checkbox|password|email)\b/.test(t)) return `<div class="input">${escapeHtml(e)}</div>`;
  if (/\b(table|list|grid|rows?|items)\b/.test(t)) return `<div class="list"><div>${escapeHtml(e)}</div><div>&nbsp;</div><div>&nbsp;</div></div>`;
  return `<div class="text">${escapeHtml(e)}</div>`;
}
function uiScreen(s: Screen, solo: boolean, extra = ''): string {
  return `<div class="screen${solo ? ' solo' : ''}" id="${s.anchor}"><div class="bar">${escapeHtml(s.name)}</div><div class="content"><p class="muted">${escapeHtml(s.purpose)}</p>`
    + `${s.states.length ? `<div class="states">${s.states.map((x) => `<span>${escapeHtml(x)}</span>`).join('')}</div>` : ''}${s.elements.map(uiElement).join('')}${extra}`
    + `${s.refs.length ? `<p>${s.refs.map((r) => `<span class="chip ac">${escapeHtml(r)}</span>`).join('')}</p>` : ''}</div></div>`;
}
const uiTheme = (ui: SourceRecord) => themeOf(designSystemSections(strs(ui.data.design_system)));
function uiDesigns(c: Ctx): Partial_ {
  const ui = c.latest['ui-spec'];
  if (!ui) return uiAbsent(c, '');
  const screens = screensOf(ui);
  if (!screens.length) return absent(c, 4, 'the UI spec lists no screens');
  const a11y = strs(ui.data.accessibility);
  const ds = strs(ui.data.design_system);
  const css = uiCss(uiTheme(ui));
  const body = `<div class="wrap"><h1>UI Designs — ${escapeHtml(c.wi.title)}</h1><p class="muted">Screens as specified (ui-spec v${ui.version}); ${ds.length ? 'styled with the design-system tokens' : 'neutral default styling'}.</p>`
    + screens.map((s) => uiScreen(s, false)).join('')
    + `${ds.length ? `<h3>Design system in use</h3><p>${ds.map((x) => `<span class="chip">${escapeHtml(x)}</span>`).join('')}</p>` : ''}`
    + `${a11y.length ? `<h3>Accessibility (WCAG 2.2 AA)</h3><ul>${a11y.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>` : ''}</div>`;
  return ready(htmlPage(`UI Designs — ${c.wi.title}`, body, css), {
    ...meta(ui), format: 'html', data: { screens, accessibility: a11y, designSystem: ds },
    viewData: canvasOf(ui, screens, (s) => htmlPage(`UI — ${s.name}`, uiScreen(s, true), css)),
  });
}

const PROTO_CSS = `nav.top{background:#24292f;color:#fff;padding:8px 16px;font-size:13px}nav.top a{color:#fff;margin-right:12px}
section.screen{display:none;padding:16px;max-width:760px;margin:0 auto}section.screen:target{display:block}section.screen:target ~ section.default{display:none}section.default{display:block}
.flow{font-size:12px;color:#57606a;margin-top:12px}`;
/**
 * Clickable prototype: one `<section id="screen-…">` per screen, navigation by anchors + CSS :target (works in a
 * sandboxed iframe without scripts). The first screen is shown when nothing is targeted: it is placed LAST in the DOM
 * (`section.default`) and hidden by `:target ~ .default` when an earlier screen is the target.
 */
function prototype(c: Ctx): Partial_ {
  const ui = c.latest['ui-spec'];
  if (!ui) return uiAbsent(c, '');
  const screens = screensOf(ui);
  if (!screens.length) return absent(c, 4, 'the UI spec lists no screens');
  const flows = strs(ui.data.user_flows).map(parseFlow);
  // transitions: consecutive flow steps that name screens
  const next = new Map<string, Array<{ to: Screen; label: string }>>();
  for (const [fi, f] of flows.entries()) {
    const hits = f.steps.map((s) => ({ s, scr: matchScreen(s, screens) })).filter((x): x is { s: string; scr: Screen } => !!x.scr);
    for (let i = 0; i + 1 < hits.length; i++) {
      const from = hits[i]!.scr; const to = hits[i + 1]!.scr;
      if (from.anchor === to.anchor) continue;
      const l = next.get(from.anchor) ?? [];
      if (!l.some((x) => x.to.anchor === to.anchor)) l.push({ to, label: `${hits[i + 1]!.s} (flow ${fi + 1})` });
      next.set(from.anchor, l);
    }
  }
  const css = uiCss(uiTheme(ui)) + PROTO_CSS;
  const navLinks = (s: Screen) => {
    const elementLinks = s.elements.map((e) => {
      const target = screens.find((o) => o.anchor !== s.anchor && e.toLowerCase().includes(o.name.toLowerCase()));
      return target ? `<a class="btn alt" href="#${target.anchor}">${escapeHtml(e)}</a>` : '';
    }).join('');
    return elementLinks + (next.get(s.anchor) ?? []).map((l) => `<a class="btn" href="#${l.to.anchor}">Next: ${escapeHtml(l.to.name)}</a>`).join('');
  };
  const section = (s: Screen, isDefault: boolean) => `<section class="screen${isDefault ? ' default' : ''}" id="${s.anchor}">${uiScreen({ ...s, anchor: `${s.anchor}-card` }, false, navLinks(s))}`
    + `${s.states.length ? `<p class="flow">States: ${s.states.map(escapeHtml).join(' · ')}</p>` : ''}</section>`;
  const nav = `<nav class="top">${screens.map((s) => `<a href="#${s.anchor}">${escapeHtml(s.name)}</a>`).join('')}</nav>`;
  const [first, ...rest] = screens;
  const body = `${nav}${rest.map((s) => section(s, false)).join('')}${section(first!, true)}`
    + `${flows.length ? `<div class="wrap"><h3>User flows</h3><ol>${flows.map((f) => `<li>${escapeHtml(f.raw)}</li>`).join('')}</ol></div>` : ''}`;
  return ready(htmlPage(`Prototype — ${c.wi.title}`, body, css), {
    ...meta(ui), format: 'html',
    viewData: canvasOf(ui, screens, (s) => htmlPage(`Prototype — ${s.name}`, uiScreen(s, true), uiCss(uiTheme(ui)))),
    data: { screens: screens.map((s) => ({ id: s.id, anchor: s.anchor, name: s.name })), transitions: [...next.entries()].flatMap(([from, l]) => l.map((x) => ({ from, to: x.to.anchor }))) },
  });
}

function designSystem(c: Ctx): Partial_ {
  const ui = c.latest['ui-spec'];
  if (!ui) return uiAbsent(c, '');
  const entries = strs(ui.data.design_system);
  if (!entries.length) return passed(c, 4) ? { state: 'missing', reason: 'the UI spec names no design-system tokens or components', ...meta(ui) } : { state: 'pending', reason: 'the UI spec names no design-system entries yet', ...meta(ui) };
  const v = designSystemSections(entries, strs(ui.data.accessibility));
  return ready(designSystemMarkdown(`Design System — ${mdText(c.wi.title)}`, v), { ...meta(ui), format: 'markdown', viewData: v, data: entries });
}

// ------------------------------------------------------------------ step 5
function changeSets(c: Ctx) {
  const cs = c.in.changeSets ?? [];
  // the work item's integrated result (`harness` / `wi:<id>`) first
  return [...cs].sort((a, b) => Number(b.sourceRef === `wi:${c.wi.workItemId}`) - Number(a.sourceRef === `wi:${c.wi.workItemId}`));
}
type FileFact = { path: string; status: string; additions: number; deletions: number; diff?: string };
const fileTable = (xs: FileFact[]) => mdTable(['File', 'Status', '+', '-'], xs.map((f) => [f.path, f.status, f.additions, f.deletions]));
/** Files of all change sets, deduplicated by path (the integrated result wins). */
function uniqueFiles(c: Ctx, pred: (f: FileFact) => boolean = () => true): FileFact[] {
  const seen = new Map<string, FileFact>();
  for (const x of changeSets(c)) for (const f of x.files) if (pred(f) && !seen.has(f.path)) seen.set(f.path, f);
  return [...seen.values()];
}
const statsOf = (fs: FileFact[]) => `${fs.length} file(s), +${fs.reduce((n, f) => n + f.additions, 0)} −${fs.reduce((n, f) => n + f.deletions, 0)}`;

function sourceCode(c: Ctx): Partial_ {
  const cs = changeSets(c).filter((x) => x.files.length);
  if (!cs.length) return absent(c, 5, 'no code change was recorded for the work item');
  const parts = ['# Source Code'];
  for (const x of cs) {
    parts.push(`## ${mdText(x.title)}${x.sourceRef === `wi:${c.wi.workItemId}` ? ' (integrated result)' : ''}\n\n**Change set:** \`${mdText(x.changeSetId)}\` · **Status:** ${mdText(x.status)}${x.headCommit ? ` · **Head:** \`${mdText(x.headCommit)}\`` : ''}${x.baseCommit ? ` · **Base:** \`${mdText(x.baseCommit)}\`` : ''}\n\n${fileTable(x.files)}`);
  }
  const files = uniqueFiles(c);
  return ready(parts.join('\n\n'), {
    source: 'review change sets', href: `/reviews/${cs[0]!.changeSetId}`,
    viewData: codeView(files, `${statsOf(files)} across ${cs.length} change set(s)${cs[0]!.headCommit ? `; head ${cs[0]!.headCommit}` : ''}`),
    data: cs.map((x) => ({ changeSetId: x.changeSetId, files: x.files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })) })),
  });
}

function databaseMigrations(c: Ctx): Partial_ {
  const dm = c.latest['data-model'];
  const steps = objs(dm?.data.migrations);
  const files = uniqueFiles(c, (f) => MIGRATION_RE.test(f.path));
  if (!steps.length && !files.length) {
    const scope = dataInScope(c);
    if (scope === false || (dm && !steps.length && passed(c, 5))) return na('no database migration in scope');
    return absent(c, 5, 'no migration was designed or changed');
  }
  const parts = ['# Database Migrations'];
  if (steps.length) parts.push(`## Designed migrations (data-model v${dm!.version})\n\n${mdTable(['ID', 'Description', 'Backward compatible', 'Rollback', 'Backfill'], steps.map((m) => [m.id, m.description, m.backward_compatible === true ? 'yes' : 'no', strs(m.rollback).join(' → '), m.data_backfill]))}`);
  if (files.length) parts.push(`## Migration files in the change\n\n${fileTable(files)}`);
  const summary = [steps.length ? `${steps.length} designed migration(s): ${steps.map((m) => `${str(m.id)}${m.backward_compatible === true ? '' : ' (NOT backward compatible)'}`).join(', ')}` : '', files.length ? `${files.length} migration file(s) changed` : ''].filter(Boolean).join('; ');
  return ready(parts.join('\n\n'), { ...meta(dm), source: dm ? `data-model v${dm.version} + diff` : 'diff', viewData: codeView(files, summary), data: { designed: steps, files: files.map((f) => f.path) } });
}

function apiImplementations(c: Ctx): Partial_ {
  const specs = apiSpecs(c);
  if (!specs.length) {
    const scope = apiInScope(c);
    if (scope === false || (scope && ![...c.roles].some((r) => API_ROLES.has(r)) && c.planKnown)) return na('no API implementation in scope');
    return absent(c, 5, 'no implemented API (api-spec) was published by the builders');
  }
  const parts = ['# API Implementations'];
  for (const s of specs) parts.push(`## ${mdText(str(s.data.title) || 'API')}${s.taskId ? ` — task ${mdText(s.taskId)}` : ''} (v${s.version})\n\n${endpointTable(endpointsOf(s.data))}`);
  const eps = specs.flatMap((s) => endpointsOf(s.data));
  const specFiles = specs.map((s, i) => ({ path: `api-spec/${slug(s.taskId ?? `api-${i + 1}`)}.openapi.json`, status: 'added', content: JSON.stringify(s.data, null, 2) }));
  return ready(parts.join('\n\n'), { ...meta(specs[specs.length - 1]), viewData: codeView(specFiles, `${eps.length} endpoint(s): ${eps.slice(0, 12).map((e) => `${e.method} ${e.path}`).join(', ')}${eps.length > 12 ? ' …' : ''}`), data: specs.map((s) => s.data) });
}

const tone = (ok: boolean, warn = false): Tone => (ok ? 'ok' : warn ? 'warn' : 'bad');
function pullRequests(c: Ctx): Partial_ {
  const pr = c.in.qaReport?.pullRequest;
  const ghs = (c.in.changeSets ?? []).filter((x) => x.source === 'github_pr');
  const others = ghs.length ? [{ title: 'Other pull requests', columns: ['PR', 'Title', 'Status', 'URL'], rows: ghs.map((g) => cells([g.sourceRef, g.title, g.status, g.url])) }] : [];
  if (pr?.applicable && (pr.number || pr.url)) {
    const tabs: DashboardTab[] = [{
      key: 'result', title: `Result pull request${pr.number ? ` #${pr.number}` : ''}`,
      tiles: [
        { label: 'State', value: pr.merged ? 'merged' : pr.state ?? 'open', tone: pr.merged ? 'ok' : 'info', ...(pr.repo ? { note: pr.repo } : {}) },
        { label: 'Approvals', value: `${pr.approvals.count}/${pr.approvals.required}`, note: pr.approvals.status, tone: tone(['satisfied', 'not_required'].includes(pr.approvals.status), pr.approvals.status === 'missing') },
        { label: 'CI', value: pr.ci.status, tone: tone(pr.ci.status === 'passed', ['pending', 'not_configured', 'not_applicable'].includes(pr.ci.status)) },
        { label: 'Head', value: (pr.headSha ?? '-').slice(0, 12) },
      ],
      tables: [
        { title: 'CI checks', columns: ['Check', 'State', 'URL'], rows: pr.ci.checks.map((x) => cells([x.name, x.state, x.url])) },
        { title: 'Reviewers', columns: ['Approved by', 'Stale approvals', 'Changes requested by'], rows: [cells([pr.approvals.approvers.join(', '), pr.approvals.staleApprovers.join(', '), pr.approvals.changesRequestedBy.join(', ')])] },
        ...others,
      ],
    }];
    return ready(dashboardMarkdown('Pull Requests', tabs), { source: 'result pull request', viewData: { tabs }, data: pr, ...(pr.url ? { href: pr.url } : {}), status: pr.merged ? 'merged' : pr.state ?? 'open' });
  }
  if (ghs.length) {
    const tabs: DashboardTab[] = [{ key: 'prs', title: 'Pull requests', tiles: [{ label: 'Pull requests', value: String(ghs.length), tone: 'info' }], tables: others }];
    return ready(dashboardMarkdown('Pull Requests', tabs), { source: 'review change sets', viewData: { tabs }, data: ghs.map((g) => ({ changeSetId: g.changeSetId, ref: g.sourceRef, status: g.status, url: g.url })), ...(ghs[0]!.url ? { href: ghs[0]!.url } : {}) });
  }
  if (pr && !pr.applicable && reached(c, 5)) return na(pr.reason ? `no pull request: ${pr.reason}` : 'no pull request: the result publisher / remote is not configured');
  return absent(c, 5, 'no pull request was opened for the result');
}

function codeReview(c: Ctx): Partial_ {
  const verdicts = c.all.filter((s) => s.kind === 'review-verdict').sort((a, b) => a.version - b.version);
  const cs = changeSets(c);
  if (!verdicts.length && !cs.length) return absent(c, 5, 'no code review was recorded');
  const parts = ['# Code Review Report'];
  const open = cs.reduce((n, x) => n + x.findings.filter((f) => f.status === 'open').length, 0);
  parts.push(`## Summary\n\n${verdicts.length ? `Reviewer verdict: **${mdText(verdicts[verdicts.length - 1]!.data.verdict)}**. ` : ''}${cs.length} change set(s), ${cs.reduce((n, x) => n + x.findings.length, 0)} finding(s), ${open} open.`);
  for (const v of verdicts) {
    parts.push(`## Reviewer verdict: ${mdText(v.data.verdict)}${v.taskId ? ` (task ${mdText(v.taskId)})` : ''} — v${v.version}`,
      mdTable(['File', 'Line', 'Problem', 'Suggestion', 'Blocking'], objs(v.data.comments).map((x) => [x.file, x.line, x.problem, x.suggestion, x.blocking === true ? 'yes' : 'no'])));
    if (strs(v.data.checks_cited).length) parts.push(`Checks cited: ${strs(v.data.checks_cited).map(mdText).join(', ')}`);
  }
  for (const x of cs) {
    const o = x.findings.filter((f) => f.status === 'open').length;
    parts.push(`## Change set ${mdText(x.title)} — ${mdText(x.status)} (${x.findings.length} finding(s), ${o} open)`,
      mdTable(['Severity', 'Category', 'Location', 'Finding', 'Status'], x.findings.map((f) => [f.severity, f.category, `${f.filePath}${f.line ? `:${f.line}` : ''}`, f.title, f.status])));
    if (x.decisions?.length) parts.push(`### Decisions\n\n${mdTable(['Reviewer', 'Decision', 'Comment', 'At'], x.decisions.map((d) => [d.reviewer, d.decision, d.body, d.createdAt]))}`);
  }
  return ready(parts.join('\n\n'), { ...(verdicts.length ? meta(verdicts[verdicts.length - 1]) : { source: 'review change sets' }), data: { verdicts: verdicts.map((v) => v.data), changeSets: cs.map((x) => ({ changeSetId: x.changeSetId, status: x.status, findings: x.findings })) },
    ...(cs[0] ? { href: `/reviews/${cs[0].changeSetId}` } : {}) });
}

// ------------------------------------------------------------------ step 6
function testCases(c: Ctx): Partial_ {
  const tp = c.latest['test-plan'];
  if (!tp) return absent(c, 6, 'no test plan (test-plan) was produced');
  const sc = objs(tp.data.scenarios);
  const parts = ['# Test Cases', `## Scenarios\n\n${mdTable(['ID', 'AC', 'Kind', 'Level', 'Title', 'Steps', 'Expected', 'Test data'], sc.map((s) => [s.id, s.ac_id, s.kind, s.level, s.title, strs(s.steps).map((x, i) => `${i + 1}. ${x}`).join(' '), s.expected, strs(s.test_data).join('; ')]))}`];
  if (strs(tp.data.test_data).length) parts.push(`## Test data\n\n${mdList(strs(tp.data.test_data))}`);
  if (strs(tp.data.environments).length) parts.push(`## Environments\n\n${mdList(strs(tp.data.environments))}`);
  if (strs(tp.data.out_of_scope).length) parts.push(`## Out of scope\n\n${mdList(strs(tp.data.out_of_scope))}`);
  return ready(parts.join('\n\n'), { ...meta(tp), data: tp.data });
}
function testScripts(c: Ctx): Partial_ {
  const files = uniqueFiles(c, (f) => TEST_RE.test(f.path));
  const reports = c.all.filter((s) => s.kind === 'test-report');
  const tests = [...new Set(reports.flatMap((r) => Object.keys(obj(r.data.tests))))];
  if (!files.length && !tests.length) return absent(c, 6, 'no automated test was added or changed');
  const parts = ['# Automated Test Scripts'];
  if (files.length) parts.push(`## Test files in the change\n\n${fileTable(files)}`);
  if (tests.length) parts.push(`## Tests reported by QA\n\n${mdList(tests)}`);
  return ready(parts.join('\n\n'), { source: files.length ? 'diff' : 'test-report', viewData: codeView(files, `${statsOf(files)}${tests.length ? `; ${tests.length} test(s) reported by QA` : ''}`), data: { files: files.map((f) => f.path), tests } });
}
const PASS = new Set(['passed', 'pass', 'ok']);
function testExecution(c: Ctx): Partial_ {
  const reports = c.all.filter((s) => s.kind === 'test-report').sort((a, b) => a.version - b.version);
  const qa = reached(c, 6) || passed(c, 5) ? c.in.qaReport : null;
  if (!reports.length && !(qa && qa.tasks.length)) return absent(c, 6, 'no test execution was recorded');
  const latestTests = Object.entries(obj(reports[reports.length - 1]?.data.tests)).map(([k, v]) => [k, str(v)] as const);
  const passedN = latestTests.filter(([, v]) => PASS.has(v)).length;
  const tiles: NonNullable<DashboardTab['tiles']> = [];
  if (qa) tiles.push({ label: 'Verdict', value: qa.verdict, tone: tone(qa.verdict === 'passed', qa.verdict === 'blocked') }, { label: 'Verifier', value: qa.verifier.status, tone: tone(qa.verifier.status === 'passed', qa.verifier.status === 'pending') },
    { label: 'Tasks completed', value: `${qa.totals.completed}/${qa.totals.tasks}`, tone: tone(qa.totals.completed === qa.totals.tasks, true) }, { label: 'ACs proven', value: `${qa.totals.proven}/${qa.totals.acceptance}`, tone: tone(qa.totals.proven === qa.totals.acceptance, true) });
  if (latestTests.length) tiles.push({ label: 'Tests passed', value: `${passedN}/${latestTests.length}`, tone: tone(passedN === latestTests.length), note: `QA run v${reports[reports.length - 1]!.version}` });
  const flaky = [...new Set(reports.flatMap((r) => strs(r.data.flaky)))];
  if (flaky.length) tiles.push({ label: 'Flaky', value: String(flaky.length), tone: 'warn', note: flaky.slice(0, 3).join(', ') });
  const tabs: DashboardTab[] = [{ key: 'summary', title: 'Summary', tiles,
    ...(reports.length > 1 ? { series: [{ title: 'Passed tests per QA run', unit: 'tests', points: reports.map((r) => ({ x: `v${r.version}`, y: Object.values(obj(r.data.tests)).filter((v) => PASS.has(str(v))).length })) }] } : {}) }];
  if (reports.length) {
    tabs.push({ key: 'tests', title: 'Tests', tables: [{ title: 'Latest QA run', columns: ['Test', 'Result'], rows: latestTests.map(([k, v]) => [k, v]) },
      { title: 'AC → tests', columns: ['AC', 'Tests'], rows: Object.entries(obj(reports[reports.length - 1]!.data.ac_links)).map(([k, v]) => [k, strs(v).join(', ')]) }] });
  }
  if (qa) {
    tabs.push({ key: 'tasks', title: 'Tasks & gates', tables: [{ title: 'Tasks', columns: ['Task', 'Role', 'Status', 'Gates'], rows: qa.tasks.map((t) => cells([t.title ?? t.taskId, t.role, t.status, t.gates.map((g) => `${g.gate}:${g.status}`).join(' ')])) }] },
      { key: 'acceptance', title: 'Acceptance', tables: [{ title: 'Acceptance criteria', columns: ['AC', 'Covered by', 'Proven'], rows: qa.acceptance.map((a) => [a.acId, a.coveredBy.join(', '), a.proven ? 'yes' : 'no']) }] });
  }
  return ready(dashboardMarkdown('Test Execution Report', tabs), { ...(reports.length ? meta(reports[reports.length - 1]) : { source: 'qa report' }), viewData: { tabs }, data: { reports: reports.map((r) => r.data), verification: qa ? { verdict: qa.verdict, verifier: qa.verifier, totals: qa.totals } : null } });
}
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
function bugReports(c: Ctx): Partial_ {
  const qa = c.in.qaReport;
  if (!qa || !reached(c, 6)) return absent(c, 6, 'no QA report is available');
  const tabs: DashboardTab[] = [{
    key: 'bugs', title: 'Bugs',
    tiles: [{ label: 'Open', value: String(qa.totals.openBugs), tone: qa.totals.openBugs ? 'warn' : 'ok' }, { label: 'Blocking', value: String(qa.totals.blockingBugs), tone: qa.totals.blockingBugs ? 'bad' : 'ok' }, { label: 'Total', value: String(qa.bugs.length), tone: 'info' }],
    tables: [{ title: 'Bug list', columns: ['ID', 'Severity', 'Source', 'Title', 'Status', 'Acceptance', 'Task'], rows: qa.bugs.map((b) => cells([b.id, b.severity, b.source, b.title, b.status, b.acceptanceRefs.join(', '), b.taskId])) }],
    series: [{ title: 'Bugs by severity', unit: 'bugs', points: SEVERITIES.map((s) => ({ x: s, y: qa.bugs.filter((b) => b.severity === s).length })) }],
  }];
  return ready(dashboardMarkdown('Bug Reports', tabs), { source: 'qa report', viewData: { tabs }, data: qa.bugs, status: qa.totals.openBugs ? 'open' : 'clear' });
}
function qaSignoff(c: Ctx): Partial_ {
  const qa = c.in.qaReport;
  if (!qa || !reached(c, 6)) return absent(c, 6, 'no QA report is available');
  const signed = qa.verdict === 'passed' || qa.signoff.decision === 'approved';
  const tabs: DashboardTab[] = [{
    key: 'signoff', title: 'Sign-off',
    tiles: [
      { label: 'Verdict', value: qa.verdict, tone: tone(qa.verdict === 'passed', qa.verdict === 'blocked') },
      { label: 'Sign-off', value: qa.signoff.required ? qa.signoff.decision ?? 'pending' : 'not required', ...(qa.signoff.by ? { note: `by ${qa.signoff.by}` } : {}), tone: !qa.signoff.required || qa.signoff.decision === 'approved' ? 'ok' : qa.signoff.decision === 'rejected' ? 'bad' : 'warn' },
      { label: 'Tasks completed', value: `${qa.totals.completed}/${qa.totals.tasks}`, tone: tone(qa.totals.completed === qa.totals.tasks, true) },
      { label: 'ACs proven', value: `${qa.totals.proven}/${qa.totals.acceptance}`, tone: tone(qa.totals.proven === qa.totals.acceptance, true) },
      { label: 'Open bugs', value: String(qa.totals.openBugs), tone: qa.totals.blockingBugs ? 'bad' : qa.totals.openBugs ? 'warn' : 'ok' },
      { label: 'Verifier', value: qa.verifier.status, tone: tone(qa.verifier.status === 'passed', qa.verifier.status === 'pending') },
    ],
    tables: [{ title: 'Failures', columns: ['Failure'], rows: qa.failures.map((f) => [f]) }, { title: 'Blockers', columns: ['Blocker'], rows: qa.blockers.map((b) => [b]) }].filter((t) => t.rows.length),
  }];
  const doc = dashboardMarkdown('QA Sign-off', tabs);
  const data = { verdict: qa.verdict, signoff: qa.signoff, totals: qa.totals, generatedAt: qa.generatedAt };
  if (signed) return ready(doc, { source: 'qa report (gate GQ)', status: 'approved', viewData: { tabs }, data });
  const reason = `QA verdict ${qa.verdict}${qa.blockers[0] ? `: ${qa.blockers[0]}` : qa.failures[0] ? `: ${qa.failures[0]}` : ''}`;
  return { state: passed(c, 6) ? 'missing' : 'pending', reason, content: doc, source: 'qa report (gate GQ)', viewData: { tabs }, data };
}

// ------------------------------------------------------------------ step 7
function releasesOf(c: Ctx) { return [...(c.in.releases ?? [])].sort((a, b) => str(a.createdAt).localeCompare(str(b.createdAt))); }
const noRelease = (c: Ctx) => absent(c, 7, 'the work item is not part of any release (releasing is a deployment-policy decision)');

function cicd(c: Ctx): Partial_ {
  const ci = c.in.qaReport?.pullRequest.ci;
  const wf = uniqueFiles(c, (f) => CI_RE.test(f.path));
  const plans = c.all.filter((s) => s.kind === 'change-plan');
  const hasCi = !!ci && (ci.checks.length > 0 || ['passed', 'failed', 'pending'].includes(ci.status));
  if (!hasCi && !wf.length && !plans.length) {
    if (ci?.status === 'not_configured' && reached(c, 5)) return na('no CI is configured for the repository');
    return absent(c, 7, 'no CI run, pipeline change or DevOps change plan was recorded');
  }
  const parts = ['# CI/CD Pipeline'];
  if (hasCi) parts.push(`## CI of the result head${ci!.headSha ? ` \`${mdText(ci!.headSha)}\`` : ''}: ${ci!.status}\n\n${mdTable(['Check', 'State', 'URL'], ci!.checks.map((x) => [x.name, x.state, x.url]))}`);
  if (wf.length) parts.push(`## Pipeline files changed\n\n${fileTable(wf)}`);
  for (const p of plans) parts.push(`## DevOps change plan v${p.version}\n\n${mdTable(['Field', 'Value'], [['Plan output', p.data.plan_output_ref], ['Pinned', p.data.pinned === true ? 'yes' : 'no'], ['Rollback', p.data.rollback]])}`);
  const summary = [hasCi ? `CI ${ci!.status}: ${ci!.checks.map((x) => `${x.name}=${x.state}`).join(', ') || 'no checks'}` : '', wf.length ? `${wf.length} pipeline file(s) changed` : '', plans.length ? `${plans.length} DevOps change plan(s)` : ''].filter(Boolean).join('; ');
  return ready(parts.join('\n\n'), { source: hasCi ? 'result pull request CI' : wf.length ? 'diff' : 'change-plan', viewData: codeView(wf, summary), data: { ci: ci ?? null, workflowFiles: wf.map((f) => f.path), changePlans: plans.map((p) => p.data) } });
}
function deploymentArtifacts(c: Ctx): Partial_ {
  const rs = releasesOf(c);
  if (!rs.length) return noRelease(c);
  const arts = rs.flatMap((r) => r.artifacts.map((a) => cells([r.version, a.name, a.digest])));
  if (!arts.length) return absent(c, 7, `release ${rs[rs.length - 1]!.version} carries no artifacts`);
  const tabs: DashboardTab[] = [{ key: 'artifacts', title: 'Artifacts', tiles: [{ label: 'Releases', value: String(rs.length), tone: 'info' }, { label: 'Artifacts', value: String(arts.length), tone: 'ok' }],
    tables: [{ title: 'Artifacts by release', columns: ['Release', 'Artifact', 'Digest'], rows: arts }] }];
  return ready(dashboardMarkdown('Deployment Artifacts', tabs), { source: 'releases', viewData: { tabs }, data: rs.map((r) => ({ releaseId: r.releaseId, version: r.version, artifacts: r.artifacts })), href: `/deployments/releases/${rs[rs.length - 1]!.releaseId}` });
}
function releaseNotes(c: Ctx): Partial_ {
  const rs = releasesOf(c);
  if (!rs.length) return noRelease(c);
  const parts = ['# Release Notes'];
  for (const r of rs) parts.push(`## ${mdText(r.version)} — ${mdText(r.title)} (${mdText(r.status)}${r.releasedAt ? `, released ${mdText(r.releasedAt)}` : ''})\n\n${mdText(r.notes) || `- ${mdText(c.wi.title)} (${mdText(c.wi.workItemId)})`}`);
  const last = rs[rs.length - 1]!;
  return ready(parts.join('\n\n'), { source: 'releases', status: last.status, data: rs.map((r) => ({ releaseId: r.releaseId, version: r.version, notes: r.notes })), href: `/deployments/releases/${last.releaseId}` });
}
function productionDeployment(c: Ctx): Partial_ {
  const rs = releasesOf(c);
  if (!rs.length) return noRelease(c);
  const deps = rs.flatMap((r) => r.deployments.map((d) => ({ ...d, release: r.version })));
  const rbs = rs.flatMap((r) => r.rollbacks.map((x) => ({ ...x, release: r.version })));
  const ok = deps.filter((d) => d.kind === 'deploy' && d.status === 'succeeded');
  const prod = ok.find((d) => /^prod/i.test(d.environment)) ?? ok[ok.length - 1];
  const last = deps[deps.length - 1];
  const tabs: DashboardTab[] = [{
    key: 'deployments', title: 'Deployments',
    tiles: [
      { label: 'Deployed to', value: prod ? prod.environment : 'not deployed', tone: prod ? 'ok' : 'warn', ...(prod ? { note: `release ${prod.release}` } : {}) },
      { label: 'Last run', value: last ? `${last.kind} ${last.status}` : 'none', tone: !last ? 'info' : last.status === 'succeeded' ? 'ok' : ['failed', 'rolled_back'].includes(last.status) ? 'bad' : 'warn', ...(last ? { note: last.environment } : {}) },
      { label: 'Rollbacks', value: String(rbs.length), tone: rbs.length ? 'warn' : 'ok' },
    ],
    tables: [{ title: 'Deployment runs', columns: ['Release', 'Environment', 'Kind', 'Status', 'Started', 'Finished', 'Error'], rows: deps.map((d) => cells([d.release, d.environment, d.kind, d.status, d.createdAt, d.finishedAt, d.error])) }],
  }];
  if (rbs.length) tabs.push({ key: 'rollbacks', title: 'Rollbacks', tables: [{ title: 'Rollbacks', columns: ['Release', 'Trigger', 'Reason', 'Status', 'At'], rows: rbs.map((x) => cells([x.release, x.trigger, x.reason, x.status, x.createdAt])) }] });
  const doc = dashboardMarkdown('Production Deployment', tabs);
  const data = { deployments: deps, rollbacks: rbs };
  if (prod) return ready(doc, { source: 'deployments', status: `deployed to ${prod.environment}`, viewData: { tabs }, data, href: `/deployments/releases/${rs[rs.length - 1]!.releaseId}` });
  if (!deps.length) return absent(c, 7, `release ${rs[rs.length - 1]!.version} was not deployed`);
  return { ...absent(c, 7, `no successful deployment (last: ${last!.environment} ${last!.status})`), content: doc, viewData: { tabs }, data };
}

// ------------------------------------------------------------------ assembly
const BUILDERS: Record<DeliverableKind, (c: Ctx) => Partial_> = {
  business_requirements: (c) => requirementsDeliverable(c, 'business', 'Business Requirements'),
  functional_requirements: (c) => requirementsDeliverable(c, 'functional', 'Functional Requirements'),
  non_functional_requirements: (c) => requirementsDeliverable(c, 'non_functional', 'Non-Functional Requirements'),
  business_rules: businessRules,
  prd, product_backlog: productBacklog, epics_features_stories: hierarchy, acceptance_criteria: acceptanceCriteria,
  architecture_diagram: architectureDiagram, database_erd: erd, api_specification: apiSpecification, technical_design_document: tdd, security_design: securityDesign,
  user_flows: userFlows, wireframes, ui_designs: uiDesigns, interactive_prototype: prototype, design_system: designSystem,
  source_code: sourceCode, database_migrations: databaseMigrations, api_implementations: apiImplementations, pull_requests: pullRequests, code_review_reports: codeReview,
  test_cases: testCases, automated_test_scripts: testScripts, test_execution_reports: testExecution, bug_reports: bugReports, qa_signoff: qaSignoff,
  cicd_pipeline: cicd, deployment_artifacts: deploymentArtifacts, release_notes: releaseNotes, production_deployment: productionDeployment,
};
const SUPPORTING_BUILDERS: Record<SupportingKind, (c: Ctx) => Partial_> = { discovery_brief: discoveryBrief, clarifications };
const NATURAL_FORMAT: Partial<Record<DeliverableKind, DeliverableFormat>> = {
  architecture_diagram: 'mermaid', database_erd: 'mermaid', user_flows: 'mermaid', wireframes: 'html', ui_designs: 'html', interactive_prototype: 'html',
};

export const VIEW: Record<DeliverableKind | SupportingKind, DeliverableView> = {
  business_requirements: 'document', functional_requirements: 'document', non_functional_requirements: 'document', business_rules: 'document',
  prd: 'document', product_backlog: 'document', epics_features_stories: 'document', acceptance_criteria: 'document',
  architecture_diagram: 'diagram', database_erd: 'diagram', api_specification: 'document', technical_design_document: 'document', security_design: 'document',
  user_flows: 'diagram', wireframes: 'canvas', ui_designs: 'canvas', interactive_prototype: 'canvas', design_system: 'design_system',
  source_code: 'code', database_migrations: 'code', api_implementations: 'code', pull_requests: 'dashboard', code_review_reports: 'document',
  test_cases: 'document', automated_test_scripts: 'code', test_execution_reports: 'dashboard', bug_reports: 'dashboard', qa_signoff: 'dashboard',
  cicd_pipeline: 'code', deployment_artifacts: 'dashboard', release_notes: 'document', production_deployment: 'dashboard',
  discovery_brief: 'document', clarifications: 'document',
};

function finish(kind: DeliverableKind | SupportingKind, title: string, p: Partial_, supporting = false): Deliverable {
  const format = p.format ?? NATURAL_FORMAT[kind as DeliverableKind] ?? 'markdown';
  const out: Deliverable = { kind, title, state: p.state, format, view: VIEW[kind] };
  for (const [k, v] of Object.entries(p)) if (v !== undefined && k !== 'format' && k !== 'state') (out as unknown as Record<string, unknown>)[k] = v;
  if (supporting) out.supporting = true;
  return out;
}

/** The 7 steps with their deliverables (catalog order; supporting records last in step 1). */
export function deriveDeliverables(input: DeriveInput): Step[] {
  const c = makeCtx(input);
  return STEPS.map((s) => {
    const items: Deliverable[] = CATALOG.filter((d) => d.step === s.step).map((d) => {
      let p: Partial_;
      try { p = BUILDERS[d.kind](c); } catch (e) { p = { state: 'missing', reason: `could not render: ${e instanceof Error ? e.message : String(e)}` }; }
      return finish(d.kind, d.title, p);
    });
    for (const sup of SUPPORTING.filter((x) => x.step === s.step)) {
      let p: Partial_;
      try { p = SUPPORTING_BUILDERS[sup.kind](c); } catch (e) { p = { state: 'missing', reason: `could not render: ${e instanceof Error ? e.message : String(e)}` }; }
      items.push(finish(sup.kind, sup.title, p, true));
    }
    const counted = items.filter((i) => !i.supporting);
    const counts = { ready: counted.filter((i) => i.state === 'ready').length, total: counted.length, notApplicable: counted.filter((i) => i.state === 'not_applicable').length };
    const state: StepState = passed(c, s.step) ? 'done' : reached(c, s.step) ? (c.stopped || (s.step === 7 && c.wi.status === 'rolled_back') ? 'blocked' : 'in_progress') : c.stopped ? 'blocked' : 'pending';
    return { step: s.step, key: s.key, title: s.title, objective: s.objective, state, counts, items };
  });
}
