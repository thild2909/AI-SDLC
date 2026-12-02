/**
 * Built-in policies as typed classes (docs/03 §3.3, §8.1; CA4; OG5–OG7; AX9; OM10). Shell parsing and secret
 * scanning are delegated to the Rust guard; the decision logic stays here, in code with tests.
 */
import { atLeast, defaultSideEffectVerdict, type AutonomyLevel, type PolicyPhase, type PolicyVerdict } from '../common/contracts.js';
import type { GuardClient } from '../clients/guard.client.js';
import { effectiveAutonomy } from './engine.js';
import { capabilityMatches, matchesAny } from './glob.js';
import type { Policy, PolicyContext, PolicyInput, PolicyOutcome, StateUpdate } from './types.js';

const toolArgPaths = (ctx: PolicyContext): string[] => {
  const a = ctx.args ?? {}; const out: string[] = [];
  for (const k of ['path', 'file', 'file_path', 'filePath', 'target', 'destination', 'dest', 'filename']) { const v = a[k]; if (typeof v === 'string') out.push(v); }
  for (const k of ['paths', 'files']) { const v = a[k]; if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x); }
  return out;
};

// ------------------------------------------------------------------ side-effect defaults (CA4)
export class SideEffectDefaultsPolicy implements Policy {
  readonly id = 'builtin.side-effect-defaults'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Default verdict from the tool side-effect class, autonomy (capped by risk tier) and declared effects';
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    const tool = ctx.tool;
    if (!tool) return null;
    const autonomy = effectiveAutonomy(ctx);
    let verdict: PolicyVerdict = defaultSideEffectVerdict(tool.sideEffectClass, autonomy);
    const reasons = [`${tool.sideEffectClass} at autonomy ${autonomy} ⇒ ${verdict}`];
    const labels = [`se:${tool.sideEffectClass}`];
    const effects = new Set(tool.effects ?? []);
    const atLeastAsk = (why: string) => { if (verdict === 'allow') { verdict = 'ask'; reasons.push(why); } };
    if (effects.has('executes_foreign_code')) {
      labels.push('effect:executes_foreign_code');
      if (autonomy === 'L0') { verdict = 'deny'; reasons.push('executes_foreign_code is not allowed at L0'); }
      else if (!atLeast.autonomy(autonomy, 'L2')) atLeastAsk('executes_foreign_code below L2 requires approval');
    }
    if (effects.has('may_discard') && !atLeast.autonomy(autonomy, 'L3')) atLeastAsk('may_discard below L3 requires approval');
    if (effects.has('mutates_device')) atLeastAsk('mutates_device requires approval');
    if (effects.has('network')) labels.push('effect:network');
    if (tool.dataClassification === 'restricted') atLeastAsk('restricted data classification requires approval');
    if (tool.riskLevel === 'critical') atLeastAsk('critical-risk tool requires approval');
    return { verdict, reason: reasons.join('; '), labels };
  }
}

// ------------------------------------------------------------------ protected paths
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  '.eslintrc*', 'eslint.config.*', '.eslintignore', '.prettierrc*', 'prettier.config.*', 'biome.json', 'biome.jsonc', '.stylelintrc*',
  'tsconfig*.json', 'jsconfig*.json', '.golangci.*', 'ruff.toml', '.ruff.toml', '.flake8', 'mypy.ini', '.pylintrc', '.rubocop.yml', 'phpstan.neon*', '.editorconfig',
  'clippy.toml', 'rustfmt.toml', '.rustfmt.toml',
  '.github/workflows/**', '.github/actions/**', '.gitlab-ci.yml', '.gitlab/ci/**', '.circleci/**', 'Jenkinsfile', 'azure-pipelines.yml', '.buildkite/**', 'CODEOWNERS', '.github/CODEOWNERS',
  'vitest.config.*', 'vitest.workspace.*', 'jest.config.*', 'playwright.config.*', 'cypress.config.*', 'karma.conf.*', '.mocharc*', 'pytest.ini', 'tox.ini',
  '.coveragerc', 'codecov.yml', '.nycrc*', 'phpunit.xml*', '.semgrep*',
  '**/evaluator/**', '**/evaluators/**', 'bench/**', '**/heldout/**', '**/held-out/**', '**/held_out/**', '.msn/**',
];

export class ProtectedPathsPolicy implements Policy {
  readonly id = 'builtin.protected-paths'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Agents may not modify lint/tsconfig/CI/test configs or evaluator/bench/held-out assets';
  private readonly patterns: string[];
  constructor(extra: readonly string[] = []) { this.patterns = [...DEFAULT_PROTECTED_PATHS, ...extra]; }
  evaluate({ ctx, shell }: PolicyInput): PolicyOutcome | null {
    const targets = [...(shell?.touchedPaths ?? []), ...(ctx.writePaths ?? [])];
    if (ctx.tool?.effects?.includes('writes_fs') || ['write', 'delete', 'edit', 'move'].includes(ctx.action)) targets.push(...toolArgPaths(ctx));
    if (!targets.length) return null;
    const patterns = [...this.patterns, ...(ctx.task?.protectedPaths ?? [])];
    for (const t of targets) {
      const hit = matchesAny(t, patterns);
      if (hit) return { verdict: 'deny', reason: hit === '<path-escapes-root>' ? `write target '${t}' escapes the workspace root` : `write to protected path '${t}' (matches ${hit})`, labels: ['protected_path'] };
    }
    return null;
  }
}

// ------------------------------------------------------------------ git guardrails (OM10)
export type GitOperation = 'push' | 'force_push' | 'reset_hard' | 'clean_force' | 'branch_delete' | 'checkout_discard' | 'stash_drop' | 'history_rewrite';
export const GIT_OPERATIONS: readonly GitOperation[] = ['push', 'force_push', 'reset_hard', 'clean_force', 'branch_delete', 'checkout_discard', 'stash_drop', 'history_rewrite'];
export const DEFAULT_GIT_REQUIREMENTS: Record<GitOperation, { autonomy: AutonomyLevel; ask?: boolean }> = {
  push: { autonomy: 'L2' }, force_push: { autonomy: 'L3', ask: true }, reset_hard: { autonomy: 'L2' }, clean_force: { autonomy: 'L2' },
  branch_delete: { autonomy: 'L2' }, checkout_discard: { autonomy: 'L2' }, stash_drop: { autonomy: 'L2' }, history_rewrite: { autonomy: 'L3', ask: true },
};
const GIT_GLOBAL_ARG_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

/** Classify a git argv (already tokenised by the guard) into a guarded operation. */
export function classifyGit(argv: readonly string[]): GitOperation | null {
  if (argv[0] !== 'git') return null;
  let i = 1;
  while (i < argv.length && argv[i]!.startsWith('-')) { if (GIT_GLOBAL_ARG_OPTS.has(argv[i]!)) i++; i++; }
  const sub = argv[i]; const rest = argv.slice(i + 1);
  const has = (...f: string[]) => rest.some((a) => f.includes(a));
  const shortHas = (ch: string) => rest.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch));
  switch (sub) {
    case 'push':
      if (has('--force', '--force-with-lease', '--mirror', '--delete', '--prune', '--force-if-includes') || shortHas('f') || shortHas('d')
        || rest.some((a) => a.startsWith('--force-with-lease=') || (!a.startsWith('-') && (a.startsWith('+') || a.startsWith(':'))))) return 'force_push';
      return 'push';
    case 'reset': return has('--hard', '--merge', '--keep') ? 'reset_hard' : null;
    case 'clean': return has('--force') || shortHas('f') ? 'clean_force' : null;
    case 'branch': return has('--delete') || shortHas('d') || shortHas('D') ? 'branch_delete' : null;
    case 'checkout': {
      if (has('-f', '--force', '.', ':/') || shortHas('f')) return 'checkout_discard';
      const dd = rest.indexOf('--');
      return dd >= 0 && rest.length > dd + 1 ? 'checkout_discard' : null;
    }
    case 'restore': return rest.some((a) => !a.startsWith('-')) ? 'checkout_discard' : null;
    case 'stash': return rest[0] === 'drop' || rest[0] === 'clear' ? 'stash_drop' : null;
    case 'filter-branch': case 'filter-repo': return 'history_rewrite';
    case 'update-ref': return has('-d') ? 'history_rewrite' : null;
    case 'reflog': return rest[0] === 'expire' || rest[0] === 'delete' ? 'history_rewrite' : null;
    case 'gc': return rest.some((a) => a.startsWith('--prune')) ? 'history_rewrite' : null;
    default: return null;
  }
}

export class GitGuardrailsPolicy implements Policy {
  readonly id = 'builtin.git-guardrails'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Block destructive git operations below the required autonomy level (OM10)';
  private readonly req: Record<GitOperation, { autonomy: AutonomyLevel; ask?: boolean }>;
  constructor(overrides: Partial<Record<GitOperation, { autonomy: AutonomyLevel; ask?: boolean }>> = {}) { this.req = { ...DEFAULT_GIT_REQUIREMENTS, ...overrides }; }
  evaluate({ ctx, shellPart }: PolicyInput): PolicyOutcome | null {
    if (!shellPart) return null;
    const op = classifyGit(shellPart.argv);
    if (!op) return null;
    const r = this.req[op];
    const autonomy = effectiveAutonomy(ctx);
    if (!atLeast.autonomy(autonomy, r.autonomy)) return { verdict: 'deny', reason: `git ${op} requires autonomy ≥ ${r.autonomy} (have ${autonomy})`, labels: [`git:${op}`] };
    if (r.ask) return { verdict: 'ask', reason: `git ${op} always requires approval`, labels: [`git:${op}`] };
    return null;
  }
}

// ------------------------------------------------------------------ shell safety (Rust guard verdict)
/**
 * Maps the guard's whole-command verdict (pipe-to-shell, destructive rm, raw device writes, dynamic commands,
 * inline interpreter code — all decided in Rust over the parsed AST). deny ⇒ deny, ask ⇒ ask, allow ⇒ abstain.
 */
export class ShellSafetyPolicy implements Policy {
  readonly id = 'builtin.shell-safety'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Shell safety verdict from GuardService.AnalyzeShell (strictest segment wins)';
  evaluate({ shell }: PolicyInput): PolicyOutcome | null {
    if (!shell) return null;
    const cats = [...new Set(shell.segments.map((s) => s.category).filter(Boolean))].map((c) => `shell:${c}`);
    if (shell.verdict === 'deny') return { verdict: 'deny', reason: `guard: ${shell.reasons.join('; ') || 'unsafe command'}`, labels: ['shell:guard_deny', ...cats] };
    if (shell.verdict === 'ask') return { verdict: 'ask', reason: `guard: ${shell.reasons.join('; ') || 'needs approval'}`, labels: ['shell:guard_ask', ...cats] };
    if (shell.verdict !== 'allow') return { verdict: 'deny', reason: `guard returned unknown verdict '${shell.verdict}'`, labels: ['shell:guard_unknown'] };
    return null;
  }
}

// ------------------------------------------------------------------ intent anchoring (OG6)
/**
 * Capabilities granted per role in the harness taxonomy — mirror of agents/roles/*.json `capabilities` (the role
 * definitions the contract compiler uses). The harness presents these ids (and the native Claude Code tool mapping,
 * see CAPABILITY_ALIASES), so a role list in another taxonomy (`code.*`, `repo.*`, `package.*`) made every Read of an
 * architect or every `git.read` / `lint.run` of a developer an `intent:drift` ask → one Inbox approval per call.
 */
export const HARNESS_ROLE_CAPABILITIES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  architect: ['fs.read', 'git.read', 'web.search', 'web.fetch', 'todo.write'],
  ba: ['fs.read', 'todo.write'],
  developer: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'git.commit', 'test.run', 'lint.run', 'pkg.install', 'todo.write'],
  frontend: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'git.commit', 'test.run', 'lint.run', 'pkg.install', 'todo.write'],
  backend: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'git.commit', 'test.run', 'lint.run', 'pkg.install', 'todo.write'],
  designer: ['fs.read', 'git.read', 'web.search', 'web.fetch', 'todo.write'],
  database: ['fs.read', 'git.read', 'web.fetch', 'todo.write'],
  monitoring: ['fs.read', 'git.read', 'log.read', 'metric.read', 'todo.write'],
  ai_engineer: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'git.commit', 'test.run', 'lint.run', 'pkg.install', 'todo.write', 'web.fetch'],
  integration: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'git.commit', 'test.run', 'lint.run', 'pkg.install', 'todo.write', 'web.fetch'],
  compliance: ['fs.read', 'git.read', 'scan.run', 'web.fetch', 'todo.write'],
  test_planner: ['fs.read', 'git.read', 'web.fetch', 'todo.write'],
  estimator: ['fs.read', 'git.read', 'todo.write'],
  supervisor: ['fs.read', 'git.read', 'todo.write'],
  devops: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'git.commit', 'lint.run', 'test.run', 'todo.write', 'ci.dispatch', 'ci.run_status'],
  docs: ['fs.read', 'fs.write', 'git.read', 'lint.run', 'todo.write'],
  planner: ['fs.read', 'git.read', 'todo.write'],
  product: ['fs.read', 'web.search', 'web.fetch', 'todo.write'],
  qa: ['fs.read', 'fs.write', 'shell.exec', 'git.read', 'test.run', 'lint.run', 'todo.write', 'ci.run_status'],
  release: ['fs.read', 'fs.write', 'git.read', 'test.run', 'deploy.run', 'todo.write', 'ci.dispatch', 'ci.run_status'],
  reviewer: ['fs.read', 'git.read', 'lint.run', 'test.run'],
  security: ['fs.read', 'git.read', 'scan.run', 'test.run', 'web.fetch'],
  verifier: ['fs.read', 'git.read', 'test.run', 'lint.run', 'ci.run_status'],
});
/**
 * A granted capability implies these (harness-local tools and the native Claude Code tool → capability mapping of
 * adapters/claude.go: Glob → fs.glob, Grep → fs.search, LS → fs.list, BashOutput → shell.read, KillShell →
 * shell.kill, TodoWrite → plan.update; check.run is the harness's generic check runner behind test/lint).
 */
export const CAPABILITY_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'fs.read': ['fs.list', 'fs.glob', 'fs.search'],
  'shell.exec': ['shell.read', 'shell.kill'],
  'todo.write': ['plan.update'],
  'test.run': ['check.run'],
  'lint.run': ['check.run'],
  'scan.run': ['check.run'],
});
/** A capability list plus everything its entries imply (CAPABILITY_ALIASES); wildcard patterns are kept as they are. */
export const expandCapabilities = (list: readonly string[]): string[] => [...new Set(list.flatMap((c) => [c, ...(CAPABILITY_ALIASES[c] ?? [])]))];

const LEGACY_ROLE_CAPABILITIES: Record<string, string[]> = {
  product: ['work.*', 'spec.*', 'docs.read', 'docs.search', 'web.fetch', 'web.search', 'issue.*'],
  ba: ['work.*', 'spec.*', 'docs.*', 'code.read', 'code.search', 'issue.*', 'web.fetch', 'web.search'],
  architect: ['spec.*', 'docs.*', 'code.read', 'code.search', 'kg.*', 'repo.read', 'web.fetch', 'web.search'],
  planner: ['spec.read', 'work.*', 'code.read', 'code.search', 'kg.*', 'docs.read'],
  developer: ['code.*', 'fs.*', 'shell.*', 'test.*', 'repo.*', 'pr.*', 'ci.read', 'ci.logs', 'docs.*', 'kg.read', 'web.fetch', 'package.*'],
  qa: ['code.read', 'code.search', 'fs.*', 'shell.*', 'test.*', 'browser.*', 'ci.*', 'preview.*'],
  security: ['code.read', 'code.search', 'fs.read', 'shell.*', 'scan.*', 'ci.read', 'repo.read', 'web.fetch'],
  devops: ['infra.*', 'ci.*', 'deploy.*', 'shell.*', 'fs.*', 'repo.*', 'cloud.*', 'preview.*'],
  reviewer: ['code.read', 'code.search', 'repo.read', 'pr.read', 'pr.comment', 'ci.read', 'ci.logs', 'kg.read'],
  verifier: ['code.read', 'code.search', 'fs.read', 'shell.*', 'test.*', 'ci.read', 'ci.logs', 'browser.*'],
  docs: ['docs.*', 'code.read', 'code.search', 'fs.*', 'repo.read'],
  release: ['repo.*', 'pr.*', 'ci.*', 'deploy.*', 'release.*'],
  orchestrator: ['work.*', 'spec.read', 'kg.read'],
};
/** Platform taxonomy ∪ harness taxonomy (agents/roles/*.json) ∪ implied native aliases, per role. */
export const DEFAULT_ROLE_CAPABILITIES: Record<string, string[]> = Object.fromEntries(
  [...new Set([...Object.keys(LEGACY_ROLE_CAPABILITIES), ...Object.keys(HARNESS_ROLE_CAPABILITIES)])]
    .map((role) => [role, expandCapabilities([...(LEGACY_ROLE_CAPABILITIES[role] ?? []), ...(HARNESS_ROLE_CAPABILITIES[role] ?? [])])]),
);

export class IntentAnchoringPolicy implements Policy {
  readonly id = 'builtin.intent-anchoring'; readonly scope = 'role' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Tool capability must be within the approved task intent and the agent role (OG6)';
  constructor(private readonly roleCapabilities: Record<string, string[]> = DEFAULT_ROLE_CAPABILITIES) {}
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    const tool = ctx.tool;
    if (!tool) return null;
    const hitForbidden = (ctx.task?.forbiddenActions ?? []).find((f) => f === ctx.action || f === tool.toolId || capabilityMatches(tool.capability, f));
    if (hitForbidden) return { verdict: 'deny', reason: `action '${hitForbidden}' is forbidden by the task contract`, labels: ['intent:forbidden'] };
    const problems: string[] = [];
    const matches = (list: readonly string[]) => expandCapabilities(list).some((p) => capabilityMatches(tool.capability, p));
    const taskAllowed = ctx.task?.allowedCapabilities;
    const inTask = !!taskAllowed?.length && matches(taskAllowed);
    if (taskAllowed && taskAllowed.length && !inTask) problems.push(`capability '${tool.capability}' is outside the task's approved intent`);
    // the sealed task contract (compiled from the role definition) is the more specific grant: a capability it allows
    // is not re-checked against the tenant's role list (settings may still carry an older taxonomy)
    const roleAllowed = !inTask && ctx.role ? this.roleCapabilities[ctx.role] : undefined;
    if (roleAllowed && !matches([...roleAllowed, ...(HARNESS_ROLE_CAPABILITIES[ctx.role!] ?? [])])) problems.push(`capability '${tool.capability}' is not granted to role '${ctx.role}'`);
    return problems.length ? { verdict: 'ask', reason: problems.join('; '), labels: ['intent:drift'] } : null;
  }
}

// ------------------------------------------------------------------ budget (OG7/AX8)
export class BudgetPolicy implements Policy {
  readonly id = 'builtin.budget'; readonly scope = 'tenant' as const; readonly phases: readonly PolicyPhase[] = ['LLM_REQUEST', 'TOOL_CALL', 'AGENT_START'];
  readonly description = 'Deny when the budget would be exceeded; ask once spend crosses the threshold (LLM requests only)';
  constructor(private readonly askAtFraction = 0.8) {}
  evaluate({ phase, ctx }: PolicyInput): PolicyOutcome | null {
    if (ctx.budgetUnavailable !== undefined) return { verdict: 'deny', reason: `budget unavailable (fail-closed): ${ctx.budgetUnavailable}`, labels: ['budget:unavailable'], decidedBy: 'system' };
    const b = ctx.budget;
    if (!b) return null;
    let ask: string | undefined;
    for (const c of [{ name: 'usd', spent: b.spentUsd ?? 0, est: b.estimatedUsd ?? 0, limit: b.limitUsd }, { name: 'tokens', spent: b.spentTokens ?? 0, est: b.estimatedTokens ?? 0, limit: b.limitTokens }]) {
      if (c.limit === undefined) continue;
      const projected = c.spent + c.est;
      if (c.spent >= c.limit || projected > c.limit) return { verdict: 'deny', reason: `budget exhausted: ${c.name} ${projected} > limit ${c.limit}`, labels: ['budget:exhausted'] };
      if (projected >= c.limit * this.askAtFraction) ask = `budget threshold: ${c.name} ${projected} ≥ ${Math.round(this.askAtFraction * 100)}% of ${c.limit}`;
    }
    // AGENT_START / TOOL_CALL only deny on exhaustion: the harness owns the in-session threshold ask (REQUEST
    // `budget.extend`, BudgetExtensionPolicy). An ask here re-asked on EVERY tool call (one single-use Inbox approval
    // per call) and, at AGENT_START, refused each new session with an approval nobody could present back.
    if (phase === 'AGENT_START' || phase === 'TOOL_CALL') return null;
    return ask ? { verdict: 'ask', reason: ask, labels: ['budget:threshold'] } : null;
  }
}

/** The harness asks REQUEST `budget.extend` at ≥ 80 % of its in-session budget; this is what the policy matrix promises. */
export const BUDGET_EXTEND_ACTION = 'budget.extend';
export class BudgetExtensionPolicy implements Policy {
  readonly id = 'builtin.budget-extension'; readonly scope = 'tenant' as const; readonly phases: readonly PolicyPhase[] = ['REQUEST'];
  readonly description = 'In-session budget extensions (harness REQUEST budget.extend) need an approval';
  constructor(private readonly enabled = true) {}
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    if (!this.enabled || ctx.action !== BUDGET_EXTEND_ACTION) return null;
    // without this the REQUEST phase had no policy: the default verdict (allow) granted ×1.5 extensions without limit
    return { verdict: 'ask', reason: 'in-session budget extension requires approval', labels: ['budget:extension'] };
  }
}

// ------------------------------------------------------------------ session risk
export const DEFAULT_SENSITIVE_PATTERNS: readonly string[] = [
  '.env', '.env.*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_ed25519*', '**/secrets/**', 'credentials*', '**/.aws/**', '**/.ssh/**',
  '*secret*', '.npmrc', '.pypirc', '.netrc', 'kubeconfig', '**/.kube/**', '*.tfstate', '*.tfvars',
];
const URL_HOST = /^(?:https?|ftp|wss?):\/\/(?:[^@/\s]+@)?([^/:?#\s]+)/i;
const SE_ORDER = ['SE0', 'SE1', 'SE2', 'SE3', 'SE4'];

export class SessionRiskPolicy implements Policy {
  readonly id = 'builtin.session-risk'; readonly scope = 'session' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL', 'EGRESS'];
  readonly description = 'Accumulate session risk (sensitive files, new egress hosts, blast radius; denials added by the engine); ask above threshold';
  private readonly w: { sensitiveFile: number; newEgressHost: number; highSideEffect: number };
  constructor(private readonly askThreshold = 60, weights: Partial<{ sensitiveFile: number; newEgressHost: number; highSideEffect: number }> = {}, private readonly patterns: readonly string[] = DEFAULT_SENSITIVE_PATTERNS) {
    this.w = { sensitiveFile: 20, newEgressHost: 15, highSideEffect: 10, ...weights };
  }
  evaluate({ ctx, state, shell }: PolicyInput): PolicyOutcome | null {
    const updates: StateUpdate[] = []; const reasons: string[] = [];
    const paths = [...(ctx.writePaths ?? []), ...(ctx.readPaths ?? []), ...toolArgPaths(ctx), ...(shell?.touchedPaths ?? [])];
    const hosts = new Set<string>();
    if (ctx.egress?.host) hosts.add(ctx.egress.host.toLowerCase());
    // shell words are NOT paths (`grep -r secret src` is no secret file): files a command touches come from the guard's
    // AST analysis (shell.touchedPaths, above); words are only scanned for URLs (egress hosts)
    for (const seg of shell?.segments ?? []) for (const a of seg.argv.slice(1)) {
      if (a.startsWith('-')) continue;
      const m = URL_HOST.exec(a);
      if (m) hosts.add(m[1]!.toLowerCase());
    }
    // risk once per distinct sensitive path per session (re-reading the same file is not new exposure)
    for (const p of [...new Set(paths.filter((p) => matchesAny(p, this.patterns)))]) {
      if (state.labels.includes(`sensitive:${p}`)) continue;
      updates.push({ op: 'risk', delta: this.w.sensitiveFile, reason: `sensitive file ${p}` }, { op: 'addLabel', label: 'touched_sensitive_file' }, { op: 'addLabel', label: `sensitive:${p}` });
      reasons.push(`sensitive file ${p} (+${this.w.sensitiveFile})`);
    }
    for (const h of hosts) if (!state.labels.includes(`egress:${h}`)) {
      updates.push({ op: 'risk', delta: this.w.newEgressHost, reason: `new egress host ${h}` }, { op: 'addLabel', label: `egress:${h}` });
      reasons.push(`new egress host ${h} (+${this.w.newEgressHost})`);
    }
    const se = ctx.tool?.sideEffectClass;
    if (se && SE_ORDER.indexOf(se) >= SE_ORDER.indexOf('SE3')) { updates.push({ op: 'risk', delta: this.w.highSideEffect, reason: `blast radius ${se}` }); reasons.push(`blast radius ${se} (+${this.w.highSideEffect})`); }
    const delta = updates.reduce((s, u) => s + (u.op === 'risk' ? u.delta : 0), 0);
    const projected = state.riskScore + delta;
    // only the call that ADDS risk is asked about: a session above the threshold no longer turns every later SE1
    // workspace write / shell call into an approval (the risk score — incl. denials — stays recorded in the decision)
    if (projected >= this.askThreshold && delta > 0) {
      return { verdict: 'ask', reason: `session risk ${projected} ≥ threshold ${this.askThreshold}${reasons.length ? ` (${reasons.join(', ')})` : ''}`, labels: ['risk:threshold'], stateUpdates: updates };
    }
    if (!updates.length) return null;
    return { verdict: 'allow', reason: `session risk ${projected} < ${this.askThreshold} (${reasons.join(', ')})`, labels: ['risk:accumulated'], stateUpdates: updates };
  }
}

// ------------------------------------------------------------------ max tool calls
export class MaxToolCallsPolicy implements Policy {
  readonly id = 'builtin.max-tool-calls'; readonly scope = 'session' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Cap tool calls per session (task budget toolCalls overrides the default)';
  constructor(private readonly max = 300) {}
  evaluate({ ctx, state }: PolicyInput): PolicyOutcome | null {
    const max = ctx.task?.maxToolCalls ?? this.max;
    const used = state.counters['tool_calls'] ?? 0;
    if (used >= max) return { verdict: 'deny', reason: `tool call limit reached (${used}/${max})`, labels: ['budget:tool_calls'] };
    return { verdict: 'allow', reason: `tool call ${used + 1}/${max}`, stateUpdates: [{ op: 'incr', counter: 'tool_calls', by: 1 }] };
  }
}

// ------------------------------------------------------------------ redaction (Rust guard ScanSecrets)
export const REDACTION_PHASES: readonly PolicyPhase[] = ['LLM_REQUEST', 'LLM_RESPONSE', 'TOOL_RESULT', 'RESPONSE', 'MEMORY_WRITE'];
const PII_KINDS = new Set(['email', 'credit_card', 'ssn', 'phone', 'iban', 'address', 'name', 'pii']);

/** Deep redaction over every string in the content via GuardService.ScanSecrets(redact=true). */
export class RedactionPolicy implements Policy {
  readonly id = 'builtin.redaction'; readonly scope = 'platform' as const; readonly timeoutMs: number;
  readonly description = 'Redact secrets and PII from content via GuardService.ScanSecrets (TRANSFORM)';
  constructor(private readonly guard: GuardClient, private readonly opts: { pii: boolean; secrets: boolean } = { pii: true, secrets: true }, readonly phases: readonly PolicyPhase[] = REDACTION_PHASES, timeoutMs = 1500) {
    this.timeoutMs = timeoutMs;
  }
  async evaluate({ content }: PolicyInput): Promise<PolicyOutcome | null> {
    if (content === undefined || content === null || (!this.opts.secrets && !this.opts.pii)) return null;
    const findings: Record<string, number> = {};
    let changed = false;
    const walk = async (v: unknown, depth: number): Promise<unknown> => {
      if (depth > 32) return v;
      if (typeof v === 'string') {
        if (!v) return v;
        const r = await this.guard.scanSecrets({ text: v, redact: true, includePii: this.opts.pii });
        const relevant = r.findings.filter((f) => (PII_KINDS.has(f.kind) ? this.opts.pii : this.opts.secrets));
        if (!relevant.length) return v;
        for (const f of relevant) findings[f.kind] = (findings[f.kind] ?? 0) + 1;
        if (r.redacted && r.redacted !== v) { changed = true; return r.redacted; }
        // a finding without a redacted rendering is fail-closed: never pass the raw value on
        changed = true;
        return '[REDACTED]';
      }
      if (Array.isArray(v)) { const out: unknown[] = []; for (const x of v) out.push(await walk(x, depth + 1)); return out; }
      if (v && typeof v === 'object' && !(v instanceof Date)) { const o: Record<string, unknown> = {}; for (const [k, x] of Object.entries(v)) o[k] = await walk(x, depth + 1); return o; }
      return v;
    };
    const value = await walk(content, 0);
    if (!changed) return null;
    const kinds = Object.keys(findings).sort();
    const secretKinds = kinds.filter((k) => !PII_KINDS.has(k));
    return {
      verdict: 'transform', transformed: value, reason: `redacted ${kinds.map((k) => `${k}×${findings[k]}`).join(', ')}`,
      labels: kinds.map((k) => `redacted:${k}`), stateUpdates: secretKinds.length ? [{ op: 'addLabel', label: 'secret_seen' }] : [],
    };
  }
}

// ------------------------------------------------------------------ egress (Rust guard CheckEgress)
export const METADATA_HOSTS: readonly string[] = ['169.254.169.254', 'metadata.google.internal', '100.100.100.200', 'fd00:ec2::254', '[fd00:ec2::254]', 'metadata.azure.com', '169.254.170.2'];
export const DEFAULT_EGRESS_ALLOW: readonly string[] = [
  'GET,POST,PATCH,PUT api.github.com/**', 'GET github.com/**', 'GET,POST gitlab.com/api/**', 'GET registry.npmjs.org/**',
  'GET pypi.org/**', 'GET files.pythonhosted.org/**', 'GET proxy.golang.org/**', 'GET crates.io/**', 'GET static.crates.io/**',
];

export class EgressPolicy implements Policy {
  readonly id = 'builtin.egress'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['EGRESS']; readonly timeoutMs: number;
  readonly description = 'Egress allowlist DSL matched by GuardService.CheckEgress; cloud metadata endpoints always denied';
  constructor(private readonly guard: GuardClient, private readonly allow: readonly string[] = DEFAULT_EGRESS_ALLOW, timeoutMs = 1500) { this.timeoutMs = timeoutMs; }
  async evaluate({ ctx }: PolicyInput): Promise<PolicyOutcome | null> {
    const e = ctx.egress;
    if (!e || !e.host) return { verdict: 'deny', reason: 'EGRESS evaluation without a destination', labels: ['egress:invalid'] };
    const host = e.host.toLowerCase().replace(/\.$/, '');
    if (METADATA_HOSTS.includes(host)) return { verdict: 'deny', reason: `cloud metadata endpoint ${host} is never reachable`, labels: ['egress:metadata'] };
    const method = (e.method ?? 'GET').toUpperCase();
    const url = e.url ?? `https://${host}${e.path?.startsWith('/') ? e.path : `/${e.path ?? ''}`}`;
    const r = await this.guard.checkEgress({ rules: [...this.allow], method, url });
    if (!r.allowed) return { verdict: 'deny', reason: `egress ${method} ${url} blocked: ${r.reason || 'not in allowlist'}`, labels: ['egress:blocked'] };
    return { verdict: 'allow', reason: `egress allowed by '${r.matchedRule}'` };
  }
}
