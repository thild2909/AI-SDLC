/** Policy Engine types (docs/03 §8.1). Policies are typed code: classes implementing `Policy`. */
import type { AgentRole, AutonomyLevel, DecidedBy, Effect, PolicyDecision, PolicyPhase, PolicyScope, PolicyVerdict, RiskTier, SideEffectClass } from '../common/contracts.js';
import type { ShellAnalysis } from '../clients/guard.client.js';

export interface PolicyToolRef {
  toolId: string; capability: string; sideEffectClass: SideEffectClass; effects?: Effect[];
  riskLevel?: 'low' | 'medium' | 'high' | 'critical'; dataClassification?: 'public' | 'internal' | 'confidential' | 'restricted';
}
export interface PolicyTaskScope { taskId?: string; allowedCapabilities?: string[]; protectedPaths?: string[]; forbiddenActions?: string[]; maxToolCalls?: number }
export interface PolicyBudgetSnapshot { spentUsd?: number; limitUsd?: number; spentTokens?: number; limitTokens?: number; estimatedUsd?: number; estimatedTokens?: number }

export interface PolicyContext {
  tenantId: string; projectId?: string; sessionId: string; actor: string; role?: AgentRole;
  autonomy: AutonomyLevel; riskTier?: RiskTier;
  resource: string; action: string;
  tool?: PolicyToolRef; args?: Record<string, unknown>;
  /** Shell command line; analysed by the Rust guard into argv segments BEFORE any matching. */
  command?: string;
  writePaths?: string[]; readPaths?: string[];
  egress?: { host: string; method?: string; path?: string; url?: string };
  content?: unknown;
  task?: PolicyTaskScope; budget?: PolicyBudgetSnapshot;
  /** Set when the budget ledger could not be read: budget-governed phases fail closed. */
  budgetUnavailable?: string;
  attrs?: Record<string, unknown>;
}

export interface SessionState { labels: string[]; counters: Record<string, number>; riskScore: number }
export type StateUpdate =
  | { op: 'addLabel'; label: string }
  | { op: 'removeLabel'; label: string }
  | { op: 'incr'; counter: string; by: number }
  | { op: 'risk'; delta: number; reason?: string };

/** One segment of a (possibly compound) command, as returned by GuardService.AnalyzeShell. */
export interface ShellPart { index: number; text: string; argv: string[]; operator: string; category: string; flags: string[] }

export interface PolicyInput {
  phase: PolicyPhase; ctx: PolicyContext; state: Readonly<SessionState>; content: unknown;
  /** Set when the engine evaluates one segment of a shell command (shell-aware policies). */
  shellPart?: ShellPart;
  /** Whole-command analysis from the guard (available to every policy). */
  shell?: ShellAnalysis;
}

export interface PolicyOutcome {
  verdict: PolicyVerdict; reason: string; labels?: string[]; transformed?: unknown; stateUpdates?: StateUpdate[]; decidedBy?: DecidedBy;
}

export interface ScopeSelector { tenantId?: string; projectId?: string; role?: AgentRole; sessionId?: string }

export interface Policy {
  readonly id: string;
  readonly scope: PolicyScope;
  readonly phases: readonly PolicyPhase[] | 'all';
  readonly description: string;
  readonly selector?: ScopeSelector;
  /** Evaluated once per shell segment (strictest part wins → a compound never inherits an allow). */
  readonly shellAware?: boolean;
  /** Per-policy timeout override (guard-backed policies need more than the default). */
  readonly timeoutMs?: number;
  /** Return null to abstain. Throwing = policy error (fail-closed phases ⇒ deny). */
  evaluate(input: PolicyInput): PolicyOutcome | null | Promise<PolicyOutcome | null>;
}

export interface PolicyEvaluation {
  verdict: PolicyVerdict; decision: PolicyDecision; content: unknown; held: boolean;
  errors: { policyId: string; message: string }[]; shell?: ShellAnalysis;
}
