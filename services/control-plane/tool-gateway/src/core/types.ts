/**
 * Typed tool registrations (Craft Anything CA4 ToolSpec + Effects, Agent Reach AR1 capability contract).
 * Behaviour is code: every tool is a `defineTool({...})` call with a zod input schema, effects, side-effect class,
 * risk, toolset and ORDERED backends with security posture.
 */
import type { ErrorCode } from './errors.js';
import type { InputSchema } from './schema.js';

export const EFFECTS = [
  'mutates_session', 'mutates_target', 'writes_fs', 'launches_process', 'network', 'may_discard',
  'executes_foreign_code', 'mutates_device', 'idempotent', 'carries_target_content',
] as const;
export type Effect = (typeof EFFECTS)[number];

export const SIDE_EFFECT_CLASSES = ['SE0', 'SE1', 'SE2', 'SE3', 'SE4'] as const;
export type SideEffectClass = (typeof SIDE_EFFECT_CLASSES)[number];
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type DataClassification = 'public' | 'internal' | 'confidential' | 'restricted';
export type BackendTrust = 'high' | 'medium' | 'low';
export type TrustLevel = 'system' | 'approved' | 'internal' | 'untrusted';
export type ResourceKind = 'branch' | 'pr' | 'preview_env' | 'cloud_resource' | 'sandbox' | 'file';

/** One entry of a tool's ordered backend list. posture 0..3 — fallback only to posture ≥ primary. */
export interface BackendRef { id: string; trust: BackendTrust; posture: number }

/** Resource ownership hooks (AR7 "delete only what you created"). */
export interface OwnershipRule {
  /** The resource the call mutates must have been created by THIS task (checked before any backend call). */
  requires?: { kind: ResourceKind; ref: (args: Record<string, unknown>) => string | undefined };
  /** Record the resource this call created (after success). */
  creates?: { kind: ResourceKind; ref: (args: Record<string, unknown>, items: readonly unknown[]) => string | undefined; ttlMs: number };
}

export interface ToolSpec {
  toolId: string;
  capability: string;
  version: string;
  summaryForAgent: string;
  summaryForHuman?: string;
  input: InputSchema;
  effects: Effect[];
  sideEffectClass: SideEffectClass;
  riskLevel: RiskLevel;
  dataClassification: DataClassification;
  backends: BackendRef[];
  timeoutMs: number;
  retry: { max: number; on: ErrorCode[] };
  toolset: string;
  owner: string;
  ownership?: OwnershipRule;
  /**
   * 'system': only platform services may call the tool (principal `system:<service>`), never an agent (the harness
   * always sends `agent:<role>:<run>`). Such tools are never listed in an agent catalog nor auto-enabled for a task.
   */
  callers?: 'system';
}

/** Context handed to a backend for a single attempt. */
export interface BackendInvocationContext {
  tenantId: string;
  taskId?: string;
  toolId: string;
  capability: string;
  backendId: string;
  attempt: number;
  /** Absolute epoch ms by which the whole chain must finish (single global deadline). */
  deadlineAt: number;
  /** Time budget for this attempt (≤ remaining chain budget). */
  timeoutMs: number;
  signal: AbortSignal;
}

/**
 * A concrete implementation behind one or more capabilities (API client, CLI, MCP server …).
 * Throw `GatewayError(code, …)` for a classified failure; any other throw is INTERNAL.
 */
export interface ToolBackend {
  readonly id: string;
  invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]>;
  /** Live probe used by HealthMonitor.check(); must return >0 items when healthy. */
  liveTest?(): Promise<unknown[]>;
  /** Environment fingerprint (version, config hash …). A change invalidates breaker pauses and health evidence. */
  fingerprint?(): string;
  /**
   * Optional circuit-breaker scope per call (e.g. the target host for web fetch): a block/pause on one site must not
   * pause the backend for every other site (Agent Reach per-platform cooldown). Default: the whole backend.
   */
  breakerScope?(args: Record<string, unknown>): string | undefined;
  close?(): Promise<void>;
}

/** Caller context of one Invoke. */
export interface ToolCallContext {
  tenantId: string;
  projectId?: string;
  principal?: string;
  role?: string;
  sessionId?: string;
  taskId?: string;
  agentRunId?: string;
  idempotencyKey?: string;
  fencingToken?: number;
  policyDecisionId?: string;
  /** Total budget for the whole backend chain. Default: gateway chainDeadlineMs or 2 × tool timeout. */
  deadlineMs?: number;
  /** Raise the minimum backend posture for this call (never lowers the primary's posture). */
  minPosture?: number;
  /** Resource-governor key override (default: tool id). */
  resource?: string;
  /** Toolsets explicitly enabled by the caller (in addition to core and auto-enabled ones). */
  enabledToolsets?: string[];
}

export interface ToolAttempt { backend: string; ok: boolean; code?: ErrorCode; elapsedMs: number; skipped?: 'paused' | 'unhealthy' | 'posture' | 'unregistered' }

export interface OverflowInfo { ref: string; totalItems: number; returnedItems: number; totalBytes: number; summary: string }

export interface GatewayEnvelope {
  schemaVersion: 1;
  ok: boolean;
  capability: string;
  toolId: string;
  backend?: string;
  items: Record<string, unknown>[];
  trust: TrustLevel;
  attempts: ToolAttempt[];
  elapsedMs: number;
  error?: { code: ErrorCode; message: string; hint: string; retryable: boolean };
  invocationId: string;
  policyDecisionId?: string;
  /** Present when trust = untrusted: nonce of the data envelope in `wrapped`. */
  nonce?: string;
  /** Untrusted output rendered inside a nonce-tagged envelope — the only form that may enter an LLM context. */
  wrapped?: string;
  overflow?: OverflowInfo;
  /** Toolsets this call auto-enabled for the task (CA5). */
  autoEnabledToolsets?: string[];
  /** True when the envelope is a replay of an earlier recorded invocation (idempotency). */
  replayed?: boolean;
  /**
   * Set when the prompt-injection screen flagged the result: it is still returned (unless the PDP withheld it), always
   * inside the nonce envelope with an explicit warning, and must be treated as hostile data.
   */
  untrusted?: boolean;
  injection?: {
    score: number; severity: 'low' | 'medium' | 'high';
    findings: Array<{ kind: string; severity: 'low' | 'medium' | 'high'; path: string; excerpt: string }>;
    /** TOOL_RESULT policy outcome for the flagged result (absent when no PDP is configured). */
    policy?: { verdict: 'allow' | 'ask' | 'deny' | 'transform' | 'error'; reason: string; decisionId?: string };
  };
  /** The PDP withheld a flagged result (ask ⇒ pending human review, deny): the full output is kept at `ref`. */
  withheld?: { ref: string; verdict: 'ask' | 'deny'; decisionId?: string };
}

export type SufficiencyVerdict = { ok: true } | { ok: false; code: ErrorCode; reason: string };
/** Content-sufficiency hook (AR9): a login wall or captcha page is not a successful result. */
export type SufficiencyCheck = (items: readonly unknown[], meta: { tool: ToolSpec; backendId: string }) => SufficiencyVerdict;
