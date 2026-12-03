/**
 * SDLC deliverables catalog (docs/superpowers/plans/2026-12-02-sdlc-deliverables.md §3): the 7 steps and the 32
 * deliverables every work item leaves as records. The `kind` strings and step numbers are a contract with the console
 * (components/workspace/deliverables/*) — never rename them.
 */

export const STEP_KEYS = ['requirement_analysis', 'product_planning', 'architecture_design', 'ui_ux_design', 'development', 'testing_qa', 'deployment_release'] as const;
export type StepKey = (typeof STEP_KEYS)[number];
export type StepNo = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface StepDef { step: StepNo; key: StepKey; title: string; objective: string }

export const STEPS: readonly StepDef[] = [
  { step: 1, key: 'requirement_analysis', title: 'Requirement Analysis', objective: 'Understand the problem and capture business, functional and non-functional requirements and business rules.' },
  { step: 2, key: 'product_planning', title: 'Product Planning & Specification', objective: 'Turn the requirements into a PRD, a prioritised backlog and testable acceptance criteria.' },
  { step: 3, key: 'architecture_design', title: 'System Architecture & Design', objective: 'Design the architecture, data model, API contract, technical design and security controls.' },
  { step: 4, key: 'ui_ux_design', title: 'UI/UX Design', objective: 'Design user flows, wireframes, UI designs, a clickable prototype and the design system in use.' },
  { step: 5, key: 'development', title: 'Development & Implementation', objective: 'Implement the change: source code, migrations, APIs, pull requests and code reviews.' },
  { step: 6, key: 'testing_qa', title: 'Testing & QA', objective: 'Verify the integrated result: test cases, automated tests, execution reports, bugs and QA sign-off.' },
  { step: 7, key: 'deployment_release', title: 'Deployment & Release', objective: 'Ship the change: CI/CD pipeline, deployment artifacts, release notes and the production deployment.' },
];

export const DELIVERABLE_KINDS = [
  'business_requirements', 'functional_requirements', 'non_functional_requirements', 'business_rules',
  'prd', 'product_backlog', 'epics_features_stories', 'acceptance_criteria',
  'architecture_diagram', 'database_erd', 'api_specification', 'technical_design_document', 'security_design',
  'user_flows', 'wireframes', 'ui_designs', 'interactive_prototype', 'design_system',
  'source_code', 'database_migrations', 'api_implementations', 'pull_requests', 'code_review_reports',
  'test_cases', 'automated_test_scripts', 'test_execution_reports', 'bug_reports', 'qa_signoff',
  'cicd_pipeline', 'deployment_artifacts', 'release_notes', 'production_deployment',
] as const;
export type DeliverableKind = (typeof DELIVERABLE_KINDS)[number];
/** Supporting records of step 1 (shown, never counted in the step's ready/total). */
export const SUPPORTING_KINDS = ['discovery_brief', 'clarifications'] as const;
export type SupportingKind = (typeof SUPPORTING_KINDS)[number];

export interface DeliverableDef { kind: DeliverableKind; title: string; step: StepNo }

export const CATALOG: readonly DeliverableDef[] = [
  { kind: 'business_requirements', title: 'Business Requirements (BR)', step: 1 },
  { kind: 'functional_requirements', title: 'Functional Requirements (FR)', step: 1 },
  { kind: 'non_functional_requirements', title: 'Non-Functional Requirements (NFR)', step: 1 },
  { kind: 'business_rules', title: 'Business Rules', step: 1 },
  { kind: 'prd', title: 'Product Requirements Document (PRD)', step: 2 },
  { kind: 'product_backlog', title: 'Product Backlog', step: 2 },
  { kind: 'epics_features_stories', title: 'Epics, Features & User Stories', step: 2 },
  { kind: 'acceptance_criteria', title: 'Acceptance Criteria', step: 2 },
  { kind: 'architecture_diagram', title: 'Architecture Diagram', step: 3 },
  { kind: 'database_erd', title: 'Database Design (ERD)', step: 3 },
  { kind: 'api_specification', title: 'API Specification', step: 3 },
  { kind: 'technical_design_document', title: 'Technical Design Document (TDD)', step: 3 },
  { kind: 'security_design', title: 'Security Design', step: 3 },
  { kind: 'user_flows', title: 'User Flows', step: 4 },
  { kind: 'wireframes', title: 'Wireframes', step: 4 },
  { kind: 'ui_designs', title: 'UI Designs', step: 4 },
  { kind: 'interactive_prototype', title: 'Interactive Prototype', step: 4 },
  { kind: 'design_system', title: 'Design System', step: 4 },
  { kind: 'source_code', title: 'Source Code', step: 5 },
  { kind: 'database_migrations', title: 'Database Migrations', step: 5 },
  { kind: 'api_implementations', title: 'API Implementations', step: 5 },
  { kind: 'pull_requests', title: 'Pull Requests', step: 5 },
  { kind: 'code_review_reports', title: 'Code Review Reports', step: 5 },
  { kind: 'test_cases', title: 'Test Cases', step: 6 },
  { kind: 'automated_test_scripts', title: 'Automated Test Scripts', step: 6 },
  { kind: 'test_execution_reports', title: 'Test Execution Reports', step: 6 },
  { kind: 'bug_reports', title: 'Bug Reports', step: 6 },
  { kind: 'qa_signoff', title: 'QA Sign-off', step: 6 },
  { kind: 'cicd_pipeline', title: 'CI/CD Pipeline', step: 7 },
  { kind: 'deployment_artifacts', title: 'Deployment Artifacts', step: 7 },
  { kind: 'release_notes', title: 'Release Notes', step: 7 },
  { kind: 'production_deployment', title: 'Production Deployment', step: 7 },
];

export const SUPPORTING: ReadonlyArray<{ kind: SupportingKind; title: string; step: StepNo }> = [
  { kind: 'discovery_brief', title: 'Discovery Brief', step: 1 },
  { kind: 'clarifications', title: 'Clarifications (Q&A)', step: 1 },
];

/** Recorded source kinds (work.deliverables.kind): orchestrator events + harness role outputs. */
export const SOURCE_KINDS = ['discovery_brief', 'spec', 'plan', 'prd', 'design-note', 'ui-spec', 'data-model', 'test-plan', 'security-report', 'test-report', 'review-verdict', 'change-plan', 'api-spec', 'document'] as const;
/** Authored documents (migration 0066): written for a step by the Workspace assistant or a person, not derived. */
export const AUTHORED_SOURCE = 'document' as const;
/** Kind of an extra authored document in a step's item list (`doc:<name>`; never a catalog kind). */
export const docItemKind = (name: string) => `doc:${name}` as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export const isSourceKind = (k: string): k is SourceKind => (SOURCE_KINDS as readonly string[]).includes(k);
/** Orchestrator `deliverable.recorded` sources. */
export const EVENT_SOURCES: ReadonlySet<string> = new Set(['discovery_brief', 'spec', 'plan', 'prd']);
/** Harness output schemas (`<kind>@<version>`) captured from `harness_completion` evidence. */
export const HARNESS_SOURCES: ReadonlySet<string> = new Set(['design-note', 'ui-spec', 'data-model', 'test-plan', 'security-report', 'test-report', 'review-verdict', 'change-plan', 'api-spec']);

export const DELIVERABLE_STATUSES = ['draft', 'in_review', 'approved', 'superseded', 'recorded'] as const;
export type DeliverableStatus = (typeof DELIVERABLE_STATUSES)[number];
export const DELIVERABLE_EVENT = 'deliverable.recorded';
