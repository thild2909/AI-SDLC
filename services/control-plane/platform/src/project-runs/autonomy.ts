/**
 * Autonomy by decision class ("Human as Requester", docs/modules/autonomy.md) — the platform is the source of truth.
 *
 * Every Inbox decision is classified into
 *  - `routine_technical`    — AI decides & executes (plan approval, QA sign-off over passing GQ evidence, in-sandbox SE0–SE1
 *                             tool calls, technical clarification answers);
 *  - `reversible_technical` — AI decides by policy and logs (design review, backlog decomposition acceptance, story
 *                             release / result-PR merge below T3, SE2–SE3 actions below T3);
 *  - `business_critical`    — the requester decides (requirements / scope, financial / cost, production / public release,
 *                             irreversible data changes, security-risk acceptance, external commitments).
 *
 * Per project `autonomy_mode`:
 *  - `supervised` (default): today's behaviour — nothing here changes who decides (the classification is informative).
 *  - `requester`: only business-critical decisions go to the human. Requirements approvals of stories (spec, discovery
 *    sign-off) are covered by ONE PRD / scope confirmation per project run (or per epic). Tier caps: T3+ production
 *    release and security-risk acceptance always stay human; SE4 / two-person approvals are never decided by policy.
 *
 * Pure & deterministic: the caller supplies the context (mode, tier, PRD confirmation, work item level).
 */
import { atLeast, type RiskTier, type SideEffectClass } from '../common/contracts.js';

export const AUTONOMY_MODES = ['supervised', 'requester'] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];
export const DECISION_CLASSES = ['routine_technical', 'reversible_technical', 'business_critical'] as const;
export type DecisionClass = (typeof DECISION_CLASSES)[number];
export const BUSINESS_SUBTYPES = ['requirements', 'financial', 'production_release', 'irreversible_data', 'security_risk', 'external_commitment'] as const;
export type BusinessSubtype = (typeof BUSINESS_SUBTYPES)[number];
export type DecisionOutcome = 'auto_approved' | 'auto_answered' | 'auto_resolved' | 'asked_user';

export interface Classification { decisionClass: DecisionClass; subtype?: BusinessSubtype; rule: string; reversible: boolean }

/** Project-level actions requested by the ProjectLifecycle workflow (orchestrator internal/workflows/project.go). */
export const PROJECT_ACTIONS = {
  /** PRD / scope confirmation of the project (once per run): requirements. */
  prd: 'project.prd',
  /** Acceptance of the Product Agent decomposition (features / stories). */
  backlogAccept: 'project.backlog_accept',
  /** Budget / deadline exceeded: continue with more budget? */
  budget: 'project.budget',
  /** Production / public release of the project's stories. */
  release: 'project.release',
  /** Final acceptance of the delivered product by the requester. */
  acceptance: 'project.acceptance',
} as const;

const prefixOf = (action: string) => (action.includes(':') ? action.slice(0, action.indexOf(':')) : action);
const seRank = (se: SideEffectClass | undefined) => (se ? Number(se.slice(2)) : 0);
const atLeastT3 = (tier: RiskTier | undefined) => !!tier && atLeast.risk(tier, 'T3');

/**
 * Classifies an approval action. `tier` is the work item's risk tier (unknown ⇒ treated as below T3 for reversibility,
 * but SE4 / two-person approvals are always business-critical).
 */
export function classifyApproval(input: { action: string; sideEffectClass?: SideEffectClass; tier?: RiskTier; twoPersonRule?: boolean }): Classification {
  const { action, sideEffectClass: se, tier } = input;
  const p = prefixOf(action).toLowerCase();
  const biz = (subtype: BusinessSubtype, rule: string, reversible = false): Classification => ({ decisionClass: 'business_critical', subtype, rule, reversible });
  const reversible = (rule: string): Classification => ({ decisionClass: 'reversible_technical', rule, reversible: true });
  const routine = (rule: string): Classification => ({ decisionClass: 'routine_technical', rule, reversible: true });

  if (se === 'SE4' || input.twoPersonRule) return biz('irreversible_data', 'se4_or_two_person_always_human');
  // SDLC stage gates (spec, plan, design, development, QA, release): the requester reviews every stage's deliverables
  if (/^(spec|plan|design_review|development_review|qa_signoff|release|discovery_signoff)$/.test(p)) return biz(p === 'release' ? 'production_release' : 'requirements', 'sdlc_stage_gate_requester', true);
  // project-level business decisions (ProjectLifecycle)
  if (p === PROJECT_ACTIONS.prd || p === 'prd' || p === 'scope') return biz('requirements', 'prd_scope_confirmation', true);
  if (p === PROJECT_ACTIONS.budget || p === 'budget.increase' || /^(cost|purchase|buy|subscription|billing|service\.buy)/.test(p)) return biz('financial', 'spending_needs_requester');
  if (p === 'deploy') {
    // deploy:<release>:<environment> — internal / staging environments are technical, production / public ones are not
    const env = action.split(':')[2] ?? '';
    return /prod|live|public|customer/i.test(env) || seRank(se) >= 3 ? biz('production_release', 'production_or_public_release') : reversible('internal_or_staging_deploy');
  }
  if (p === PROJECT_ACTIONS.release || p === 'publish' || /production/.test(p)) return biz('production_release', 'production_or_public_release');
  if (p === PROJECT_ACTIONS.acceptance) return biz('requirements', 'final_acceptance_by_requester', true);
  if (p === PROJECT_ACTIONS.backlogAccept) return reversible('decomposition_is_replannable');
  // story requirements (one PRD confirmation covers them in requester mode)
  if (p === 'spec' || p === 'discovery_signoff') return biz('requirements', 'story_requirements', true);
  // risk acceptance / waivers / irreversible data / external commitments
  if (p === 'waive' || /risk_accept|security\.accept|accept_risk/.test(p)) return biz('security_risk', 'risk_acceptance');
  if (/^(data\.|migration\.destructive|db\.drop|delete_data)/.test(p)) return biz('irreversible_data', 'irreversible_data_change');
  if (/^(external\.|contract|legal|vendor)/.test(p)) return biz('external_commitment', 'external_commitment');
  if (p === 'budget.extend') return biz('financial', 'agent_budget_extension', true);
  // technical lifecycle approvals
  if (p === 'plan') return routine('plan_is_technical');
  if (p === 'qa_signoff') return routine('qa_signoff_over_passing_gq_evidence');
  if (p === 'design_review') return reversible('design_is_reversible');
  if (p === 'release' || p === 'merge' || p.startsWith('pr.') || p === 'pr') {
    // story release approval = merge of the result PR + entering `releasing` (production deploys are separate `deploy:`
    // approvals); T3+ stays human (tier cap: production release)
    return atLeastT3(tier) ? biz('production_release', 'tier_cap_t3_release') : reversible('story_release_below_t3_is_revertible');
  }
  // generic: gate approvals (`task:`), policy ASKs, harness session actions — by side-effect class
  if (seRank(se) <= 1) return routine('sandboxed_se0_se1');
  if (seRank(se) === 2) return reversible('se2_reversible');
  return atLeastT3(tier) ? biz('production_release', 'tier_cap_t3_se3') : reversible('se3_below_t3_reversible');
}

/** Context of the work item an Inbox item belongs to (AutonomyService.contextFor). */
export interface AutonomyContext {
  mode: AutonomyMode; projectId: string; tier?: RiskTier;
  /** Backlog level of the work item (epic / feature items are project-level: requirements). */
  level?: 'epic' | 'feature' | 'story';
  /** The PRD / scope of the project run (or the root epic) was confirmed by the requester. */
  prdConfirmed: boolean;
  runId?: string; epicId?: string;
  /** Principal ref decisions are attributed to (`autopilot:<by>`): the requester. */
  onBehalfOf?: string;
}

export interface PolicyVerdict { auto: boolean; classification: Classification; rule: string; reason: string }

/** Decides whether the policy may decide an approval (true) or the requester must (false). */
export function decideApproval(ctx: AutonomyContext, input: { action: string; sideEffectClass?: SideEffectClass; tier?: RiskTier; twoPersonRule?: boolean }): PolicyVerdict {
  const c = classifyApproval({ ...input, ...(input.tier ?? ctx.tier ? { tier: input.tier ?? ctx.tier } : {}) });
  if (ctx.mode !== 'requester') return { auto: false, classification: c, rule: 'supervised_mode', reason: 'supervised mode: every approval the tier requires is decided by a human' };
  if (c.decisionClass !== 'business_critical') return { auto: true, classification: c, rule: c.rule, reason: `${c.decisionClass} (${c.rule}): decided by policy in requester mode` };
  if (c.subtype === 'requirements' && c.rule === 'story_requirements' && ctx.prdConfirmed) {
    return { auto: true, classification: c, rule: 'covered_by_prd_confirmation', reason: 'story requirements are covered by the PRD / scope the requester confirmed for this project' };
  }
  return { auto: false, classification: c, rule: c.rule, reason: `business-critical (${c.subtype}): the requester decides` };
}

/** Words that make a clarification question a business decision (cost, legal, policy, publishing …; EN + VI). */
const BUSINESS_QUESTION = /\b(cost|costs|budget|price|pricing|paid|payment|purchase|buy|subscription|licen[cs]e|vendor|contract|legal|compliance|gdpr|privacy policy|business (rule|policy)|commission|discount|tax|revenue share|go[- ]live|publish|public launch|production data|delete (all|customer|user) data)\b|chi phí|ngân sách|giá bán|thanh toán|hợp đồng|pháp lý|chính sách kinh doanh|hoa hồng|thuế|công bố/i;

/**
 * Classifies a clarification question. Project-level (epic / feature) questions are requirements; story-level questions
 * are technical (answered by an explicit, logged assumption) unless they ask for a business decision.
 */
export function classifyQuestion(input: { question: string; level?: 'epic' | 'feature' | 'story'; taskScoped?: boolean }): Classification {
  if (input.level === 'epic' || input.level === 'feature') return { decisionClass: 'business_critical', subtype: 'requirements', rule: 'project_level_question', reversible: true };
  if (BUSINESS_QUESTION.test(input.question)) return { decisionClass: 'business_critical', subtype: /cost|budget|price|pay|purchase|buy|subscription|licen|chi phí|ngân sách|giá|thanh toán/i.test(input.question) ? 'financial' : 'requirements', rule: 'business_question', reversible: true };
  return { decisionClass: 'routine_technical', rule: input.taskScoped ? 'task_question_assumption' : 'technical_question_assumption', reversible: true };
}

export function decideQuestion(ctx: AutonomyContext, input: { question: string; taskScoped?: boolean }): PolicyVerdict {
  const c = classifyQuestion({ question: input.question, ...(ctx.level ? { level: ctx.level } : {}), ...(input.taskScoped ? { taskScoped: true } : {}) });
  if (ctx.mode !== 'requester') return { auto: false, classification: c, rule: 'supervised_mode', reason: 'supervised mode' };
  if (c.decisionClass === 'business_critical') return { auto: false, classification: c, rule: c.rule, reason: `business question (${c.subtype}): the requester answers` };
  return { auto: true, classification: c, rule: c.rule, reason: 'technical question: answered with an explicit, logged assumption' };
}

/** Escalations of a story (retry / replan / cancel of technical failures) are technical; budget escalations are financial. */
export function classifyEscalation(input: { reason: string; source?: string }): Classification {
  if (input.source === 'budget' || /budget|cost|spend/i.test(input.reason)) return { decisionClass: 'business_critical', subtype: 'financial', rule: 'budget_escalation', reversible: true };
  if (input.source === 'policy') return { decisionClass: 'business_critical', subtype: 'security_risk', rule: 'policy_escalation', reversible: false };
  return { decisionClass: 'reversible_technical', rule: 'technical_failure_bounded_retry', reversible: true };
}

/** The classification table of docs/modules/autonomy.md (rendered by the console). */
export const AUTONOMY_TABLE: ReadonlyArray<{ action: string; decisionClass: DecisionClass; subtype?: BusinessSubtype; requester: string }> = [
  { action: 'SDLC stage gates: spec / plan / design_review / development_review / qa_signoff / release', decisionClass: 'business_critical', subtype: 'requirements', requester: 'requester (never policy)' },
  { action: 'task:<task> SE0–SE1 / in-sandbox tool calls', decisionClass: 'routine_technical', requester: 'policy' },
  { action: 'technical clarification question', decisionClass: 'routine_technical', requester: 'policy (logged assumption)' },
  { action: 'project.backlog_accept (decomposition)', decisionClass: 'reversible_technical', requester: 'policy' },
  { action: 'result PR merge, T0–T2', decisionClass: 'reversible_technical', requester: 'policy' },
  { action: 'SE2 / SE3 below T3; story escalations (retry / replan)', decisionClass: 'reversible_technical', requester: 'policy (bounded)' },
  { action: 'project.prd (PRD / scope, once per run)', decisionClass: 'business_critical', subtype: 'requirements', requester: 'human' },
  { action: 'project-level / business clarification questions', decisionClass: 'business_critical', subtype: 'requirements', requester: 'human' },
  { action: 'budget.extend, project.budget, purchases', decisionClass: 'business_critical', subtype: 'financial', requester: 'human' },
  { action: 'deploy:<release>:<internal / staging env> (SE0–SE2)', decisionClass: 'reversible_technical', requester: 'policy' },
  { action: 'deploy:<release>:<production env>, project.release, release:<story> at T3+', decisionClass: 'business_critical', subtype: 'production_release', requester: 'human' },
  { action: 'SE4 / two-person / destructive data changes', decisionClass: 'business_critical', subtype: 'irreversible_data', requester: 'human (two distinct humans)' },
  { action: 'waive:<gate>, risk acceptance', decisionClass: 'business_critical', subtype: 'security_risk', requester: 'human' },
  { action: 'contracts, vendors, external commitments', decisionClass: 'business_critical', subtype: 'external_commitment', requester: 'human' },
];
