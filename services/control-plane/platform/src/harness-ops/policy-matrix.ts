/**
 * Read-only views of the tool policies per risk tier and of the human-approval points, COMPUTED from the tenant's
 * code-defined policy bundle (src/policy/bundle.ts) — never a hand-written table. Each cell runs the real policy class
 * (with the tenant's typed settings) against a representative context for that tier, so a settings change or a code
 * change shows up here immediately.
 */
import { TIER_PROFILES, RiskTier, SideEffectClass, type AutonomyLevel, type PolicyPhase, type PolicyVerdict } from '../common/contracts.js';
import type { GuardClient } from '../clients/guard.client.js';
import { buildBundle, type PolicySettings } from '../policy/bundle.js';
import { GIT_OPERATIONS, REDACTION_PHASES, type GitOperation } from '../policy/builtins.js';
import type { Policy, PolicyContext, PolicyInput, ShellPart } from '../policy/types.js';
import { requiredApprovals } from '../inbox/inbox.service.js';
import { tierBudget } from './tier-defaults.js';

export interface MatrixCell { tier: RiskTier; verdict: PolicyVerdict | 'abstain'; reason: string; policyId: string }
export interface MatrixRow { key: string; label: string; group: 'side_effect' | 'effect' | 'git' | 'platform_rule' | 'content'; cells: MatrixCell[] }
export interface ToolPolicyMatrix {
  bundleVersion: string; settingsHash: string;
  tiers: Array<{ tier: RiskTier; maxAutonomy: AutonomyLevel }>;
  rows: MatrixRow[];
  transforms: Array<{ policyId: string; phases: string[]; enabled: boolean; description: string }>;
  egress: { allowRules: string[]; metadataAlwaysDenied: true; askAfterSecret: boolean };
  limits: { maxToolCallsPerSession: number; sessionRiskAskThreshold: number; budgetAskAtPct: number; compoundCommandFloor: string | null; defaultVerdict: string };
  roleCapabilities: Record<string, string[]>;
}

/** A guard that is never consulted: matrix cells only use pure (non-guard) policies. */
const offlineGuard: GuardClient = {
  analyzeShell: async () => { throw new Error('guard not used by the policy matrix'); },
  scanSecrets: async () => ({ findings: [], redacted: '' }),
  checkEgress: async () => ({ allowed: false, reason: 'offline', matchedRule: '' }),
};

const GIT_ARGV: Record<GitOperation, string[]> = {
  push: ['git', 'push', 'origin', 'feature'], force_push: ['git', 'push', '--force', 'origin', 'feature'], reset_hard: ['git', 'reset', '--hard', 'HEAD~1'],
  clean_force: ['git', 'clean', '-fd'], branch_delete: ['git', 'branch', '-D', 'feature'], checkout_discard: ['git', 'checkout', '--', 'src/a.ts'],
  stash_drop: ['git', 'stash', 'drop'], history_rewrite: ['git', 'filter-branch', '--tree-filter', 'true'],
};
const PLATFORM_SAMPLES: Array<{ key: string; label: string; argv: string[] }> = [
  { key: 'publish', label: 'Publish a package / image (npm publish, docker push)', argv: ['npm', 'publish'] },
  { key: 'infra', label: 'Infrastructure change (terraform apply, kubectl apply, helm upgrade)', argv: ['terraform', 'apply'] },
  { key: 'ddl', label: 'Destructive DDL (DROP / TRUNCATE TABLE)', argv: ['psql', '-c', 'DROP TABLE users'] },
];
const EFFECT_SAMPLES: Array<{ key: string; label: string; tool: Partial<NonNullable<PolicyContext['tool']>> }> = [
  { key: 'executes_foreign_code', label: 'Executes foreign code', tool: { effects: ['executes_foreign_code'] } },
  { key: 'may_discard', label: 'May discard work', tool: { effects: ['may_discard'] } },
  { key: 'mutates_device', label: 'Mutates a device', tool: { effects: ['mutates_device'] } },
  { key: 'restricted_data', label: 'Restricted data classification', tool: { dataClassification: 'restricted' } },
  { key: 'critical_risk', label: 'Critical-risk tool', tool: { riskLevel: 'critical' } },
];

const ctxFor = (tier: RiskTier, tool?: Partial<NonNullable<PolicyContext['tool']>>, se: SideEffectClass = 'SE0'): PolicyContext => ({
  tenantId: 'matrix', sessionId: 'matrix', actor: 'agent:developer', autonomy: 'L4', riskTier: tier, resource: 'capability:x', action: 'x',
  ...(tool !== undefined ? { tool: { toolId: 'x', capability: 'x', sideEffectClass: se, effects: [], ...tool } } : {}),
});
const segment = (argv: string[]): ShellPart => ({ index: 0, text: argv.join(' '), argv, operator: '', category: '', flags: [] });

async function run(p: Policy, input: Omit<PolicyInput, 'phase' | 'state' | 'content'> & { phase?: PolicyPhase }): Promise<{ verdict: PolicyVerdict | 'abstain'; reason: string }> {
  const out = await p.evaluate({ phase: input.phase ?? 'TOOL_CALL', state: { labels: [], counters: {}, riskScore: 0 }, content: undefined, ...input });
  return out ? { verdict: out.verdict, reason: out.reason } : { verdict: 'abstain', reason: 'policy abstains (other policies and the default verdict decide)' };
}

/** Tool policy verdicts per tier for the tenant's bundle settings. */
export async function toolPolicyMatrix(settings: PolicySettings, settingsVersion = 0): Promise<ToolPolicyMatrix> {
  const b = buildBundle(offlineGuard, settings, settingsVersion ? { settingsVersion } : {});
  const byId = new Map(b.policies.map((p) => [p.id, p]));
  const pol = (id: string) => { const p = byId.get(id); if (!p) throw new Error(`policy ${id} missing from bundle`); return p; };
  const tiers = RiskTier.options;
  const rows: MatrixRow[] = [];
  const sed = pol('builtin.side-effect-defaults');
  for (const se of SideEffectClass.options) {
    const cells: MatrixCell[] = [];
    for (const tier of tiers) cells.push({ tier, policyId: sed.id, ...(await run(sed, { ctx: ctxFor(tier, {}, se) })) });
    rows.push({ key: se, label: `${se} tool call`, group: 'side_effect', cells });
  }
  for (const e of EFFECT_SAMPLES) {
    const cells: MatrixCell[] = [];
    for (const tier of tiers) cells.push({ tier, policyId: sed.id, ...(await run(sed, { ctx: ctxFor(tier, e.tool) })) });
    rows.push({ key: e.key, label: `${e.label} (on an SE0 tool)`, group: 'effect', cells });
  }
  const git = pol('builtin.git-guardrails');
  for (const op of GIT_OPERATIONS) {
    const cells: MatrixCell[] = [];
    for (const tier of tiers) cells.push({ tier, policyId: git.id, ...(await run(git, { ctx: ctxFor(tier), shellPart: segment(GIT_ARGV[op]) })) });
    rows.push({ key: `git:${op}`, label: `git ${op.replace(/_/g, ' ')}`, group: 'git', cells });
  }
  for (const s of PLATFORM_SAMPLES) {
    const cells: MatrixCell[] = [];
    for (const tier of tiers) {
      let cell: MatrixCell = { tier, verdict: 'abstain', reason: 'no platform rule matched', policyId: '' };
      for (const id of ['platform.deny-package-publish', 'platform.ask-infra-apply', 'platform.deny-db-drop']) {
        const p = pol(id);
        const r = await run(p, { ctx: ctxFor(tier), shellPart: segment(s.argv) });
        if (r.verdict !== 'abstain') { cell = { tier, policyId: id, ...r }; break; }
      }
      cells.push(cell);
    }
    rows.push({ key: `rule:${s.key}`, label: s.label, group: 'platform_rule', cells });
  }
  const red = pol('builtin.redaction');
  const redOn = settings.redaction.secrets || settings.redaction.pii;
  rows.push({
    key: 'content:redaction', label: 'Secrets / PII in LLM, tool-result, response or memory content', group: 'content',
    cells: tiers.map((tier) => ({ tier, policyId: red.id, verdict: redOn ? 'transform' : 'abstain', reason: redOn ? `redacted via GuardService.ScanSecrets (secrets ${settings.redaction.secrets ? 'on' : 'off'}, PII ${settings.redaction.pii ? 'on' : 'off'})` : 'redaction disabled in settings' })),
  });
  return {
    bundleVersion: b.bundleVersion, settingsHash: b.settingsHash,
    tiers: tiers.map((tier) => ({ tier, maxAutonomy: TIER_PROFILES[tier].maxAutonomy })), rows,
    transforms: [{ policyId: red.id, phases: [...REDACTION_PHASES], enabled: redOn, description: red.description }],
    egress: { allowRules: [...settings.egressAllow], metadataAlwaysDenied: true, askAfterSecret: true },
    limits: { maxToolCallsPerSession: settings.maxToolCalls, sessionRiskAskThreshold: settings.sessionRisk.askThreshold, budgetAskAtPct: Math.round(settings.budgetAskAtFraction * 100),
      compoundCommandFloor: settings.compoundCommandFloor, defaultVerdict: settings.defaultVerdict },
    roleCapabilities: settings.roleCapabilities,
  };
}

// ---------------------------------------------------------------- human approval points
export interface ApprovalPoint { key: string; label: string; source: string; tiers: Record<RiskTier, 'human' | 'two_person' | 'rule' | 'n/a'>; detail: string }
export interface ApprovalPoints { points: ApprovalPoint[]; sideEffects: Array<{ sideEffectClass: SideEffectClass; approvers: number; byTier: Record<RiskTier, PolicyVerdict | 'abstain'> }> }

const perTier = (f: (t: RiskTier) => ApprovalPoint['tiers'][RiskTier]) => Object.fromEntries(RiskTier.options.map((t) => [t, f(t)])) as ApprovalPoint['tiers'];

/**
 * Where a human must decide (the Inbox): derived from the tier profiles, the inbox two-person rule, the lifecycle's
 * plan/release rules and the side-effect matrix above.
 */
export function approvalPoints(matrix: ToolPolicyMatrix): ApprovalPoints {
  const seRows = matrix.rows.filter((r) => r.group === 'side_effect');
  const sideEffects = seRows.map((r) => {
    const se = r.key as SideEffectClass;
    return { sideEffectClass: se, approvers: requiredApprovals(se), byTier: Object.fromEntries(r.cells.map((c) => [c.tier, c.verdict])) as Record<RiskTier, PolicyVerdict | 'abstain'> };
  });
  const askRows = matrix.rows.filter((r) => r.group !== 'side_effect' && r.cells.some((c) => c.verdict === 'ask'));
  const points: ApprovalPoint[] = [
    { key: 'spec', label: 'Spec approval (G1)', source: 'lifecycle: approveSpec', tiers: perTier(() => 'human'), detail: 'Every spec version is approved by a human other than its author before planning.' },
    { key: 'plan', label: 'Plan approval', source: 'lifecycle: plan approval (T0–T1 auto-approved by rule)', tiers: perTier((t) => (['T2', 'T3', 'T4'].includes(t) ? 'human' : 'rule')), detail: 'T2+ plans wait in awaiting_plan_approval for an Inbox decision.' },
    { key: 'release', label: 'Release approval', source: 'lifecycle: releaseNeedsHuman', tiers: perTier((t) => (['T2', 'T3', 'T4'].includes(t) ? 'human' : 'rule')), detail: 'T2+ or any SE3/SE4 task needs a human release approval; otherwise rule:release-auto-approve.' },
    { key: 'reviewers', label: 'Independent reviewers', source: 'tier profile minReviewers', tiers: perTier((t) => (TIER_PROFILES[t].minReviewers >= 2 ? 'two_person' : TIER_PROFILES[t].minReviewers === 1 ? 'human' : 'n/a')), detail: RiskTier.options.map((t) => `${t}: ${TIER_PROFILES[t].minReviewers}`).join(' · ') },
    ...SideEffectClass.options.map((se): ApprovalPoint => {
      const row = seRows.find((r) => r.key === se)!;
      return { key: `se:${se}`, label: `${se} tool call`, source: 'builtin.side-effect-defaults → Inbox approval', detail: `${requiredApprovals(se)} approver(s) per approval`,
        tiers: Object.fromEntries(row.cells.map((c) => [c.tier, c.verdict === 'ask' ? (requiredApprovals(se) === 2 ? 'two_person' : 'human') : c.verdict === 'deny' ? 'n/a' : 'rule'])) as ApprovalPoint['tiers'] };
    }),
    ...askRows.map((r): ApprovalPoint => ({ key: r.key, label: r.label, source: [...new Set(r.cells.map((c) => c.policyId).filter(Boolean))].join(', '), detail: r.cells.find((c) => c.verdict === 'ask')?.reason ?? '',
      tiers: Object.fromEntries(r.cells.map((c) => [c.tier, c.verdict === 'ask' ? 'human' : c.verdict === 'deny' ? 'n/a' : 'rule'])) as ApprovalPoint['tiers'] })),
    { key: 'budget', label: 'Budget raise above the tier default', source: 'harness-ops budgets → Inbox approval', tiers: perTier(() => 'human'),
      detail: RiskTier.options.map((t) => { const d = tierBudget(t); return `${t}: ${d.tokens.toLocaleString('en')} tok · $${d.usd} · ${d.wallClockSec}s · ${d.toolCalls} calls`; }).join(' | ') },
    { key: 'budget_extension', label: 'In-session budget extension at ≥ 80 % (when the PDP answers ask)', source: 'harness REQUEST budget.extend', tiers: perTier(() => 'human'), detail: 'The harness asks the PDP; an ask goes to the Inbox and the session pauses until decided.' },
  ];
  return { points, sideEffects };
}
