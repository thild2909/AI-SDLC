/**
 * SDLC deliverables in the Workspace (docs/superpowers/plans/2026-12-02-sdlc-deliverables.md): which work items a
 * conversation drives, the 7-step catalog used for labels / ordering while the platform answer loads, and small view
 * helpers. Pure (no React): server- and client-safe.
 */

/** Platform work item ids (`wi_` + lower-case ULID). */
const WI_RE = /\bwi_[0-9a-hjkmnp-tv-z]{26}\b/g;

export interface StepMeta { step: number; key: string; title: string; objective: string; kinds: readonly string[] }

export const SDLC_STEPS: readonly StepMeta[] = [
  { step: 1, key: 'requirements', title: 'Requirement Analysis', objective: 'Understand exactly what the customer wants to build.',
    kinds: ['business_requirements', 'functional_requirements', 'non_functional_requirements', 'business_rules'] },
  { step: 2, key: 'planning', title: 'Product Planning & Specification', objective: 'Transform requirements into actionable development tasks.',
    kinds: ['prd', 'product_backlog', 'epics_features_stories', 'acceptance_criteria'] },
  { step: 3, key: 'architecture', title: 'System Architecture & Design', objective: 'Define how the system will be designed and implemented.',
    kinds: ['architecture_diagram', 'database_erd', 'api_specification', 'technical_design_document', 'security_design'] },
  { step: 4, key: 'uiux', title: 'UI/UX Design', objective: 'Transform requirements and system designs into actual user interfaces.',
    kinds: ['user_flows', 'wireframes', 'ui_designs', 'interactive_prototype', 'design_system'] },
  { step: 5, key: 'development', title: 'Development & Implementation', objective: 'Transform designs and technical specifications into source code.',
    kinds: ['source_code', 'database_migrations', 'api_implementations', 'pull_requests', 'code_review_reports'] },
  { step: 6, key: 'testing', title: 'Testing & Quality Assurance', objective: 'Ensure the software works correctly, reliably, and consistently.',
    kinds: ['test_cases', 'automated_test_scripts', 'test_execution_reports', 'bug_reports', 'qa_signoff'] },
  { step: 7, key: 'release', title: 'Deployment & Release', objective: 'Deploy the software to the production environment.',
    kinds: ['cicd_pipeline', 'deployment_artifacts', 'release_notes', 'production_deployment'] },
];

export const DELIVERABLE_TITLE: Readonly<Record<string, string>> = {
  business_requirements: 'Business Requirements', functional_requirements: 'Functional Requirements',
  non_functional_requirements: 'Non-Functional Requirements', business_rules: 'Business Rules',
  prd: 'Product Requirements Document (PRD)', product_backlog: 'Product Backlog', epics_features_stories: 'Epics / Features / User Stories',
  acceptance_criteria: 'Acceptance Criteria',
  architecture_diagram: 'System Architecture Diagram', database_erd: 'Database Schema / ERD', api_specification: 'API Specifications',
  technical_design_document: 'Technical Design Document (TDD)', security_design: 'Security Design',
  user_flows: 'User Flows', wireframes: 'Wireframes', ui_designs: 'UI Designs', interactive_prototype: 'Interactive Prototypes', design_system: 'Design System',
  source_code: 'Source Code', database_migrations: 'Database Migrations', api_implementations: 'API Implementations', pull_requests: 'Pull Requests (PRs)',
  code_review_reports: 'Code Review Reports',
  test_cases: 'Test Cases', automated_test_scripts: 'Automated Test Scripts', test_execution_reports: 'Test Execution Reports', bug_reports: 'Bug Reports',
  qa_signoff: 'QA Sign-off',
  cicd_pipeline: 'CI/CD Pipeline', deployment_artifacts: 'Deployment Artifacts', release_notes: 'Release Notes', production_deployment: 'Production Deployment',
};

/**
 * The deliverable the latest successful `save_deliverable_document` of a conversation produced (its preview key:
 * the target kind, or `doc:<name>` for an extra document), with the tool call id so a new save is noticed.
 */
export function lastSavedDocument(thread: ThreadLike | null | undefined): { callId: string; workItemId: string; kind: string } | null {
  let out: { callId: string; workItemId: string; kind: string } | null = null;
  for (const m of thread?.messages ?? []) for (const t of (m.tools ?? []) as Array<{ id?: string; name?: string; ok?: boolean; input?: unknown }>) {
    if (t.name !== 'save_deliverable_document' || t.ok !== true || !t.input || typeof t.input !== 'object') continue;
    const i = t.input as { workItemId?: unknown; target?: unknown; name?: unknown };
    if (typeof i.workItemId !== 'string' || typeof i.name !== 'string') continue;
    out = { callId: String(t.id ?? ''), workItemId: i.workItemId, kind: typeof i.target === 'string' && i.target ? i.target : `doc:${i.name}` };
  }
  return out;
}

/** Catalog deliverable kinds a saved document can fill (assistant tool save_deliverable_document). */
export const DELIVERABLE_TARGETS = Object.keys(DELIVERABLE_TITLE) as [string, ...string[]];

export const TOTAL_DELIVERABLES = SDLC_STEPS.reduce((n, s) => n + s.kinds.length, 0);

/** Minimal structural view of a workspace thread (components/workspace/types.ts) — kept loose so old threads parse. */
export interface ThreadLike {
  messages: Array<{
    role?: string;
    text?: string;
    tools?: Array<{ input?: unknown; summary?: string | undefined }>;
    proposals?: Array<{ result?: string | undefined; href?: string | undefined; action?: unknown }>;
  }>;
}

const firstWi = (s: unknown): string | null => {
  if (typeof s !== 'string') return null;
  WI_RE.lastIndex = 0;
  const m = WI_RE.exec(s);
  WI_RE.lastIndex = 0;
  return m ? m[0] : null;
};

/** A tool call that targets one work item (`{ id }` / `{ workItemId }`), not a listing that merely mentions many. */
const targetOfTool = (input: unknown): string | null => {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  return firstWi(o.workItemId) ?? firstWi(o.id);
};

/**
 * The one work item this conversation is about, or null. A conversation follows a single work item, chosen by how
 * directly the chat drove it (latest wins within a tier):
 *   1. a work item this chat created (confirmed `create_work_item` card: result "created wi_…");
 *   2. one it acted on (another confirmed card's link, or a tool call targeting that id);
 *   3. one the user named in their own message.
 * Ids that only appear in listings (tool summaries, the assistant's text) never bind the chat.
 */
export function workItemOfThread(thread: ThreadLike | null | undefined): string | null {
  if (!thread) return null;
  let created: string | null = null, acted: string | null = null, named: string | null = null;
  for (const m of thread.messages ?? []) {
    for (const p of m.proposals ?? []) {
      if (!p.result) continue; // not confirmed
      const c = p.result.startsWith('created ') ? firstWi(p.result) : null;
      if (c) created = c;
      else acted = firstWi(p.href) ?? acted;
    }
    for (const t of m.tools ?? []) acted = targetOfTool(t.input) ?? acted;
    if (m.role === 'user') named = firstWi(m.text) ?? named;
  }
  return created ?? acted ?? named;
}

function safeJson(v: unknown): string {
  try { return JSON.stringify(v) ?? ''; } catch { return ''; }
}

export type DeliverableState = 'ready' | 'pending' | 'not_applicable' | 'missing';
export const STATE_LABEL: Record<DeliverableState, string> = { ready: 'Ready', pending: 'Not started', not_applicable: 'Not applicable', missing: 'Missing' };

/** "4/5" style progress: ready over the deliverables that apply. */
export function progress(items: readonly { state: string; supporting?: boolean | null | undefined }[]): { ready: number; applicable: number } {
  const counted = items.filter((i) => !i.supporting); // supporting records (discovery brief, clarifications) are shown, not counted
  const applicable = counted.filter((i) => i.state !== 'not_applicable').length;
  return { ready: counted.filter((i) => i.state === 'ready').length, applicable };
}

/** File name for downloading a deliverable. */
export function downloadName(workItemId: string, kind: string, format: string, version?: number | null): string {
  const ext = format === 'html' ? 'html' : format === 'mermaid' ? 'mmd' : format === 'json' ? 'json' : 'md';
  return `${workItemId}-${kind}${version ? `-v${version}` : ''}.${ext}`;
}
