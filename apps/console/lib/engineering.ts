/**
 * Engineering = the SDLC as 8 connected steps (pure; server- and client-safe). Each step: objective, the workflow
 * (who does what, where the human gate is), the deliverables it must leave, and the console tools that manage them.
 * Steps 1–7 reuse the deliverable catalog of lib/deliverables.ts (kinds are a platform contract); step 8 (Monitoring &
 * Maintenance) closes the loop: incidents → RCA → bug work items → back into steps 1–2 (improvement backlog).
 *
 * Where a work item is in the SDLC comes from its platform status (lib/work.ts PIPELINE); the records themselves are
 * read per work item from the platform (`/work/<id>/deliverables?kind=`).
 */
import { DELIVERABLE_TITLE, SDLC_STEPS } from './deliverables';

export type Actor = 'ai' | 'human' | 'system';
export interface WorkflowStep { text: string; by: Actor }
export interface StepDeliverable { kind: string; title: string }
export interface EngineeringStep {
  step: number; slug: string; title: string; short: string; objective: string;
  /** Who reviews / approves the step's output (the human gate). */
  approver: string;
  workflow: WorkflowStep[];
  deliverables: StepDeliverable[];
  /** Console pages that manage this step's records. */
  tools: Array<{ href: string; label: string }>;
}

const ai = (text: string): WorkflowStep => ({ text, by: 'ai' });
const human = (text: string): WorkflowStep => ({ text, by: 'human' });
const sys = (text: string): WorkflowStep => ({ text, by: 'system' });

/** Catalog kinds of steps 1–7 (lib/deliverables.ts), so both views always list the same records. */
const catalog = (n: number): StepDeliverable[] =>
  (SDLC_STEPS.find((s) => s.step === n)?.kinds ?? []).map((kind) => ({ kind, title: DELIVERABLE_TITLE[kind] ?? kind }));

export const STEP8_TITLE: Readonly<Record<string, string>> = {
  monitoring_dashboard: 'Monitoring Dashboard', incident_reports: 'Incident Reports', root_cause_analysis: 'Root Cause Analysis', improvement_backlog: 'Improvement Backlog',
};

export const ENGINEERING_STEPS: readonly EngineeringStep[] = [
  {
    step: 1, slug: 'requirements', title: 'Requirement Analysis', short: 'Requirements',
    objective: 'Understand exactly what the customer wants to build.', approver: 'Requester (approve or request changes)',
    workflow: [
      human('Receive customer inputs (documents, PDFs, meeting notes, emails).'),
      ai('Requirement Agent analyzes the business requirements.'),
      ai('Identify missing, conflicting or unclear requirements.'),
      ai('Generate clarification questions for the BA/PO.'),
      human('BA/PO reviews and confirms the answers.'),
      ai('Standardize and structure the requirements.'),
      human('The requester approves the requirements or asks for changes; the agents revise until approved.'),
    ],
    deliverables: catalog(1),
    tools: [{ href: '/request', label: 'New request' }, { href: '/backlog', label: 'Requirement sources & backlog' }, { href: '/inbox', label: 'Clarification questions' }],
  },
  {
    step: 2, slug: 'planning', title: 'Product Planning & Specification', short: 'Planning & Spec',
    objective: 'Transform requirements into actionable development tasks.', approver: 'Requester (approve or request changes)',
    workflow: [
      ai('Analyze the functional requirements.'),
      ai('Break requirements down into Epics, Epics into Features.'),
      ai('Generate User Stories and Acceptance Criteria.'),
      ai('Identify dependencies and priorities.'),
      human('The requester approves the PRD, backlog and acceptance criteria or asks for changes; the agents revise until approved.'),
    ],
    deliverables: catalog(2),
    tools: [{ href: '/backlog', label: 'Product backlog' }, { href: '/work', label: 'Work items' }, { href: '/inbox', label: 'Spec approvals' }],
  },
  {
    step: 3, slug: 'architecture', title: 'System Architecture & Design', short: 'Architecture',
    objective: 'Define how the system will be designed and implemented.', approver: 'Requester (approve or request changes)',
    workflow: [
      ai('Architecture Agent analyzes the PRD.'),
      ai('Propose the system architecture.'),
      ai('Design the database / ERD and define the API specifications.'),
      ai('Define the backend / frontend structure and the security architecture.'),
      ai('Generate the Technical Design Document.'),
      human('The requester approves each design (contract, data model, security) or asks for changes; development waits for it.'),
    ],
    deliverables: catalog(3),
    tools: [{ href: '/architecture', label: 'Architecture documents & ADRs' }, { href: '/inbox', label: 'Plan approvals' }],
  },
  {
    step: 4, slug: 'uiux', title: 'UI/UX Design', short: 'UI/UX Design',
    objective: 'Transform requirements and system designs into actual user interfaces.', approver: 'Requester (approve or request changes)',
    workflow: [
      ai('Analyze the user stories and identify the user journeys.'),
      ai('Create the information architecture.'),
      ai('Generate wireframes, then UI designs.'),
      ai('Build interactive prototypes.'),
      ai('Validate consistency with the design system.'),
      human('The requester approves the UI/UX design or asks for changes; development waits for it.'),
    ],
    deliverables: catalog(4),
    tools: [{ href: '/work', label: 'Work items (design records)' }],
  },
  {
    step: 5, slug: 'development', title: 'Development & Implementation', short: 'Development',
    objective: 'Transform designs and technical specifications into source code.', approver: 'Requester (approve or request changes)',
    workflow: [
      ai('Coding Agent reads the PRD and the Technical Design Document.'),
      ai('Generate the implementation plan; split it into small coding units.'),
      ai('Generate frontend and backend code, database migrations, APIs and integrations.'),
      sys('Run static analysis and linting.'),
      ai('Perform the AI code review.'),
      human('The requester approves the implementation or asks for changes; the agents rework it until approved.'),
    ],
    deliverables: catalog(5),
    tools: [{ href: '/reviews', label: 'Code & Reviews' }, { href: '/harness', label: 'Agent runs (harness)' }],
  },
  {
    step: 6, slug: 'testing', title: 'Testing & Quality Assurance', short: 'Testing & QA',
    objective: 'Ensure the software works correctly, reliably and consistently.', approver: 'Requester (approve or request changes)',
    workflow: [
      ai('Analyze the acceptance criteria.'),
      ai('Generate test scenarios, test cases and unit tests.'),
      sys('Run integration, end-to-end and security tests.'),
      ai('Analyze failures and identify root causes; propose or implement fixes.'),
      sys('Run regression tests.'),
      human('The requester signs off QA or asks for changes; the work is fixed and re-tested until approved.'),
    ],
    deliverables: catalog(6),
    tools: [{ href: '/testing', label: 'Testing & QA' }],
  },
  {
    step: 7, slug: 'release', title: 'Deployment & Release', short: 'Deployment',
    objective: 'Deploy the software to the production environment.', approver: 'Requester (approve or request changes; SE4 needs a second approver)',
    workflow: [
      human('The requester approves the release or asks for changes; the work is reworked and re-tested until approved.'),
      sys('Merge the approved change; the project CI (where configured) builds and tests it.'),
      human('Assemble a release in Deployments and deploy it to an environment.'),
      sys('Verify the release (release gates G5 / G6); roll back if verification fails.'),
    ],
    deliverables: catalog(7),
    tools: [{ href: '/deployments', label: 'Releases & deployments' }, { href: '/deployments/environments', label: 'Environments' }],
  },
  {
    step: 8, slug: 'monitoring', title: 'Monitoring & Maintenance', short: 'Monitoring',
    objective: 'Watch the system after release and feed what is learned back into the backlog.', approver: 'On-call / Tech Lead',
    workflow: [
      sys('Collect application logs and infrastructure metrics.'),
      sys('Track error rates and performance.'),
      ai('Analyze anomalies; detect and classify incidents.'),
      ai('Propose a root cause analysis.'),
      ai('Create bug tickets.'),
      human('Triage: new requests go into the product backlog (back to step 1–2).'),
    ],
    deliverables: Object.entries(STEP8_TITLE).map(([kind, title]) => ({ kind, title })),
    tools: [{ href: '/monitoring', label: 'Monitoring & incidents' }, { href: '/backlog', label: 'Improvement backlog' }],
  },
];

export const stepBySlug = (slug: string) => ENGINEERING_STEPS.find((s) => s.slug === slug);

/**
 * The SDLC step(s) a work item is in now, from its platform status. `planned` covers architecture and UI/UX together
 * (their design tasks run in parallel); `done` = released, now under monitoring.
 */
const CURRENT: Readonly<Record<string, readonly number[]>> = {
  intake: [1], discovery: [1], clarifying: [1], specified: [2], planned: [3, 4], in_progress: [5], verifying: [6],
  awaiting_approval: [7], releasing: [7], done: [8], rolled_back: [7],
};
/** A person is the next actor at this status (answer questions, approve the release). Stage approvals at other
 * statuses come from open Inbox items (StepFacts.waiting). */
const WAITING = new Set(['clarifying', 'awaiting_approval']);

export type StepState = 'done' | 'current' | 'waiting' | 'pending' | 'stopped';

export function stepState(status: string, step: number): StepState {
  if (status === 'rejected' || status === 'cancelled') return 'stopped';
  const cur = CURRENT[status];
  if (!cur) return 'pending';
  if (cur.includes(step)) return status === 'rolled_back' ? 'stopped' : WAITING.has(status) ? 'waiting' : 'current';
  return step < Math.min(...cur) ? 'done' : 'pending';
}

/**
 * What the platform knows of a work item, when loaded: its per-step state from the deliverables view (design steps 3–4
 * run while the item is `in_progress`, so its status alone cannot tell them from development) and whether a person
 * has an open Inbox item on it (spec / plan / design / release approval, question, escalation).
 */
export interface StepFacts { steps?: ReadonlyMap<number, { state: string }> | undefined; waiting?: boolean | undefined }

/**
 * A step's state for one work item: the platform's step state when known (steps 1–7), else the status mapping; an
 * open Inbox item turns the step being worked on into "waiting on a person".
 */
export function resolveStepState(status: string, step: number, f: StepFacts = {}): StepState {
  const base = stepState(status, step);
  if (base === 'stopped' || step === 8) return base;
  const p = f.steps?.get(step)?.state;
  const st: StepState = p === 'done' ? 'done' : p === 'in_progress' ? 'current' : p === 'pending' ? 'pending' : p === 'blocked' ? 'stopped' : base;
  const personNext = f.waiting || WAITING.has(status);
  if (st === 'waiting' && !personNext) return 'current';
  if (st !== 'current' || !personNext) return st;
  // the person blocks the earliest step in progress (e.g. a design approval holds step 3, not development after it)
  const first = f.steps ? Math.min(...[...f.steps].filter(([, v]) => v.state === 'in_progress').map(([k]) => k)) : step;
  return step === first || !Number.isFinite(first) ? 'waiting' : 'current';
}

/** Steps a work item is in now (empty for rejected / cancelled). */
export const currentSteps = (status: string): readonly number[] => (status === 'rejected' || status === 'cancelled' ? [] : CURRENT[status] ?? []);

/** Where a step's records of one work item are read (the platform deliverables view; step 8 lives in Monitoring). */
export function recordsHref(workItemId: string, step: EngineeringStep, kind?: string, projectId?: string): string {
  // Incidents are per project / environment, not per work item: open Monitoring on the work item's project.
  if (step.step === 8) return `/monitoring${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`;
  const k = kind ?? step.deliverables[0]?.kind;
  return `/work/${encodeURIComponent(workItemId)}/deliverables${k ? `?kind=${encodeURIComponent(k)}` : ''}`;
}

export const STATE_TEXT: Readonly<Record<StepState, string>> = {
  done: 'Done', current: 'In progress', waiting: 'Waiting on a person', pending: 'Not started', stopped: 'Stopped',
};
