/** Human Inbox domain types — docs/03 §15.1, docs/06 §8. */
import { z } from 'zod';
import { RiskTier, SideEffectClass, type Approval, type Intervention } from '../common/contracts.js';
import type { TxContext } from '../common/tx.js';

export const InboxKind = z.enum(['question', 'approval', 'escalation']);
export type InboxKind = z.infer<typeof InboxKind>;
export const InboxStatus = z.enum(['open', 'answered', 'decided', 'expired', 'cancelled']);
export type InboxStatus = z.infer<typeof InboxStatus>;

export const QuestionOption = z.object({ id: z.string().min(1), label: z.string().min(1), description: z.string().optional() });
export type QuestionOption = z.infer<typeof QuestionOption>;
/** Clarification question: options + a recommended option (docs/03 §4.1). */
export const QuestionPayload = z.object({
  question: z.string().min(1), options: z.array(QuestionOption).min(1), recommendedOptionId: z.string(),
  recommendationRationale: z.string().optional(), allowFreeText: z.boolean().default(false), context: z.string().optional(), blocking: z.boolean().default(true),
}).refine((q) => q.options.some((o) => o.id === q.recommendedOptionId), { message: 'recommendedOptionId must be one of the options' })
  .refine((q) => new Set(q.options.map((o) => o.id)).size === q.options.length, { message: 'option ids must be unique' });
export type QuestionPayload = z.infer<typeof QuestionPayload>;

/** Approval package = action + impact (from KG) + diff + evidence + risk (docs/03 §15.1). */
export const ApprovalPackage = z.object({
  action: z.string().min(1), sideEffectClass: SideEffectClass,
  impact: z.object({
    summary: z.string().min(1), affectedComponents: z.array(z.string()).default([]), blastRadius: z.enum(['low', 'medium', 'high']).optional(),
    /** where `blastRadius` / affected sets come from: Knowledge Graph impact (`graph`) or the risk-tier rule (`heuristic`) */
    basis: z.enum(['graph', 'heuristic']).optional(),
    affectedServices: z.array(z.string()).optional(), affectedWorkItems: z.array(z.string()).optional(), affectedTests: z.array(z.string()).optional(),
  }),
  diffRef: z.string().optional(), evidenceIds: z.array(z.string()).default([]),
  risk: z.object({ tier: RiskTier.optional(), notes: z.string().optional() }).optional(),
  rollbackPlan: z.string().optional(),
  /** When the approval answers a policy ASK, the PDP decision it resolves (held state updates commit on approve). */
  policyDecisionId: z.string().optional(),
  /** Forces the 2-person rule even below SE4 (Go orchestrator sends `two_person_rule`). */
  twoPersonRule: z.boolean().optional(),
  /** Caller-specific details kept verbatim (part of the package hash). */
  details: z.record(z.unknown()).optional(),
});
export type ApprovalPackage = z.infer<typeof ApprovalPackage>;

export const EscalationSource = z.enum(['repair_limit', 'stall_breaker', 'sla_timeout', 'budget', 'policy', 'failure', 'other']);
export const EscalationPayload = z.object({
  reason: z.string().min(1), source: EscalationSource, attributionId: z.string().optional(),
  options: z.array(QuestionOption).default([]), recommendedOptionId: z.string().optional(), escalatedFromItemId: z.string().optional(),
  diagnosis: z.record(z.unknown()).optional(),
  /**
   * Who escalated. `harness`: an in-session escalation (budget / turn limit / stall) — the orchestrator turns the same
   * outcome into its own Inbox question for the graph node, so this item is informational for the workflow (nobody
   * waits on its decision; autopilot never spends the work item's retry budget or cancels anything for it).
   */
  origin: z.enum(['harness', 'orchestrator', 'platform']).optional(),
});
export type EscalationPayload = z.infer<typeof EscalationPayload>;

export interface InboxResponse { by: string; optionId?: string; text?: string; decision?: 'approved' | 'rejected'; at: string }
export interface InboxItem {
  itemId: string; tenantId: string; kind: InboxKind; status: InboxStatus; title: string;
  projectId?: string; workItemId?: string; taskId?: string; requestedBy: string; assignee?: string;
  payload: QuestionPayload | ApprovalPackage | EscalationPayload; response?: InboxResponse; approvalId?: string;
  slaDueAt: string; expiresAt: string; escalatedAt?: string; escalationLevel: number; createdAt: string; resolvedAt?: string;
}
export interface ApprovalDecision { approvalId: string; tenantId: string; approver: string; decision: 'approved' | 'rejected'; rationale: string; packageHash: string; decidedAt: string }
export interface ApprovalRow extends Approval { package: ApprovalPackage; recordHash?: string }
export interface ApprovalRecord {
  evidenceRef: string; approvalId: string; tenantId: string; taskId?: string; workItemId?: string; action: string; sideEffectClass: Approval['sideEffectClass'];
  packageHash: string; decision: 'approved' | 'rejected' | 'expired'; requestedBy: string; requestedAt: string; decidedAt: string;
  decisions: Array<Pick<ApprovalDecision, 'approver' | 'decision' | 'rationale' | 'decidedAt'>>; recordHash: string;
}
export type InterventionRecord = Intervention;
export interface InterventionFilter { taskId?: string; workItemId?: string; since?: string; until?: string }

export interface InboxStore {
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T>;
  insertItem(ctx: TxContext, item: InboxItem): Promise<void>;
  getItem(ctx: TxContext, itemId: string): Promise<InboxItem | null>;
  getItemByApproval(ctx: TxContext, approvalId: string): Promise<InboxItem | null>;
  updateItem(ctx: TxContext, item: InboxItem, expected: { status: InboxStatus; escalationLevel: number }): Promise<boolean>;
  listItems(ctx: TxContext, f: { status?: InboxStatus; kind?: InboxKind; assignee?: string; taskId?: string; workItemId?: string }): Promise<InboxItem[]>;
  insertApproval(ctx: TxContext, a: ApprovalRow): Promise<void>;
  getApproval(ctx: TxContext, approvalId: string): Promise<ApprovalRow | null>;
  updateApproval(ctx: TxContext, a: ApprovalRow, expectedApprover: string | undefined): Promise<boolean>;
  insertDecision(ctx: TxContext, d: ApprovalDecision): Promise<void>;
  listDecisions(ctx: TxContext, approvalId: string): Promise<ApprovalDecision[]>;
  insertIntervention(ctx: TxContext, iv: InterventionRecord): Promise<void>;
  listInterventions(ctx: TxContext, f: InterventionFilter): Promise<InterventionRecord[]>;
}
