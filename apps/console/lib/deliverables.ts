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

export const TOTAL_DELIVERABLES = SDLC_STEPS.reduce((n, s) => n + s.kinds.length, 0);

/** Minimal structural view of a workspace thread (components/workspace/types.ts) — kept loose so old threads parse. */
export interface ThreadLike {
  messages: Array<{
    text?: string;
    tools?: Array<{ input?: unknown; summary?: string | undefined }>;
    proposals?: Array<{ result?: string | undefined; href?: string | undefined; action?: unknown }>;
  }>;
}

/**
 * Work items this conversation created or drove, most recent first: ids found in proposal results / links, tool inputs
 * and results, and the assistant's text. At most `max`.
 */
export function workItemIdsOfThread(thread: ThreadLike | null | undefined, max = 20): string[] {
  if (!thread) return [];
  const order: string[] = [];
  const add = (s: unknown) => {
    if (s == null) return;
    const text = typeof s === 'string' ? s : safeJson(s);
    for (const m of text.matchAll(WI_RE)) order.push(m[0]);
  };
  for (const m of thread.messages ?? []) {
    for (const p of m.proposals ?? []) { add(p.href); add(p.result); add(p.action); }
    for (const t of m.tools ?? []) { add(t.input); add(t.summary); }
    add(m.text);
  }
  // most recent mention first, unique
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    if (!seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out.slice(0, max);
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
