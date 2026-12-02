/** Work domain records and persistence port (docs/08 §3). */
import type {
  AcceptanceCriterion, Budget, EffectPolicy, LifecycleMode, ProofLevel, SideEffectClass, SpecBody, SpecVersionStatus, TaskStatus,
  VerificationStatus, WorkItem, WorkItemStatus, WorkflowDescriptor, NodeKind, DecidedBy, RiskTier,
} from '../common/contracts.js';
import type { TxContext } from '../common/tx.js';
import type { GateSummary } from './gate-summary.js';

export interface WorkItemRecord extends WorkItem {
  updatedAt: string;
  /** Autopilot (console Autonomous mode, migration 0030): the platform decides this work item's Inbox items (inbox/autopilot.ts). */
  autopilot?: boolean; autopilotBy?: string; autopilotSince?: string;
}
export interface AutopilotPatch { enabled: boolean; by: string; at: string }

export interface SpecRecord { specId: string; tenantId: string; workItemId: string; lifecycleMode: LifecycleMode; currentVersion: number; createdAt: string }

export interface SpecVersionRecord {
  specId: string; version: number; tenantId: string; workItemId: string; lifecycleMode: LifecycleMode;
  body: SpecBody; status: SpecVersionStatus; replayScore?: number; contentHash: string;
  approvedBy?: string; approvedAt?: string; createdBy: string; createdAt: string;
}

export interface AcAmendment {
  amendmentId: string; tenantId: string; specId: string; acId: string;
  fromVersion: number; toVersion: number; kind: 'modified' | 'removed';
  beforeText: string; afterText: string; before: AcceptanceCriterion; after: AcceptanceCriterion | null;
  reason: string; approvedBy: string; createdAt: string;
}

export type WorkflowStatus = 'sealed' | 'running' | 'completed' | 'failed' | 'cancelled';
export interface WorkflowRecord {
  workflowId: string; tenantId: string; workItemId: string; specId: string; specVersion: number;
  descriptor: WorkflowDescriptor; profileHash: string; temporalWorkflowId: string;
  status: WorkflowStatus; createdAt: string; updatedAt: string;
}

export interface TaskRecord {
  taskId: string; tenantId: string; workflowId: string; workItemId: string; nodeId: string; title: string;
  nodeKind: NodeKind; role?: string; sideEffectClass: SideEffectClass; effectPolicy: EffectPolicy;
  contract?: unknown; contractHash?: string;
  status: TaskStatus; verificationStatus: VerificationStatus; proofLevel?: ProofLevel;
  attempt: number; maxAttempts: number; budget: Budget; spent: Partial<Budget>;
  ownershipPaths: string[]; priority: number; blocked: boolean;
  dependsOn: string[]; outputContract?: string; acceptanceRefs: string[];
  fencingToken?: number; gateSummary?: GateSummary; updatedAt: string;
}

export interface Lease { taskId: string; tenantId: string; holder: string; fencingToken: number; heartbeatAt: string; expiresAt: string }

export type TaskPatch = Partial<Pick<TaskRecord, 'status' | 'verificationStatus' | 'proofLevel' | 'attempt' | 'fencingToken' | 'gateSummary' | 'priority' | 'blocked' | 'spent' | 'contract' | 'contractHash'>>;

export interface WorkStore {
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T>;

  insertWorkItem(ctx: TxContext, wi: WorkItemRecord): Promise<void>;
  getWorkItem(ctx: TxContext, workItemId: string): Promise<WorkItemRecord | null>;
  listWorkItems(ctx: TxContext, q: { projectId?: string; status?: string; riskTier?: string }): Promise<WorkItemRecord[]>;
  updateWorkItemStatus(ctx: TxContext, workItemId: string, from: WorkItemStatus, to: WorkItemStatus, at: string): Promise<boolean>;
  /** Sets autopilot on/off: autopilot_by = p.by, autopilot_since = p.at when enabled (NULL when disabled). */
  setWorkItemAutopilot(ctx: TxContext, workItemId: string, p: AutopilotPatch): Promise<boolean>;
  /** Sets the risk tier (orchestrator re-assessment; callers only ever raise it). */
  setWorkItemRiskTier(ctx: TxContext, workItemId: string, p: { tier: RiskTier; decidedBy: DecidedBy; at: string }): Promise<boolean>;

  insertSpec(ctx: TxContext, spec: SpecRecord): Promise<void>;
  getSpec(ctx: TxContext, specId: string): Promise<SpecRecord | null>;
  getSpecByWorkItem(ctx: TxContext, workItemId: string): Promise<SpecRecord | null>;
  setSpecCurrentVersion(ctx: TxContext, specId: string, version: number): Promise<void>;
  insertSpecVersion(ctx: TxContext, v: SpecVersionRecord): Promise<void>;
  getSpecVersion(ctx: TxContext, specId: string, version: number): Promise<SpecVersionRecord | null>;
  listSpecVersions(ctx: TxContext, specId: string): Promise<SpecVersionRecord[]>;
  updateDraftBody(ctx: TxContext, specId: string, version: number, body: SpecBody, contentHash: string): Promise<boolean>;
  updateSpecVersionStatus(ctx: TxContext, specId: string, version: number, from: SpecVersionStatus, to: SpecVersionStatus, approval?: { approvedBy: string; approvedAt: string }): Promise<boolean>;
  setReplayScore(ctx: TxContext, specId: string, version: number, score: number): Promise<void>;
  insertAmendment(ctx: TxContext, a: AcAmendment): Promise<void>;
  listAmendments(ctx: TxContext, specId: string): Promise<AcAmendment[]>;

  insertWorkflow(ctx: TxContext, wf: WorkflowRecord): Promise<void>;
  getWorkflow(ctx: TxContext, workflowId: string): Promise<WorkflowRecord | null>;
  getWorkflowByWorkItem(ctx: TxContext, workItemId: string): Promise<WorkflowRecord | null>;
  replaceWorkflowDescriptor(ctx: TxContext, workflowId: string, expectedHash: string, descriptor: WorkflowDescriptor, profileHash: string, at: string): Promise<boolean>;
  updateWorkflowStatus(ctx: TxContext, workflowId: string, from: WorkflowStatus, to: WorkflowStatus, at: string): Promise<boolean>;

  insertTasks(ctx: TxContext, tasks: TaskRecord[]): Promise<void>;
  deleteTasksOfWorkflow(ctx: TxContext, workflowId: string): Promise<void>;
  getTask(ctx: TxContext, taskId: string): Promise<TaskRecord | null>;
  listTasks(ctx: TxContext, workflowId: string): Promise<TaskRecord[]>;
  updateTask(ctx: TxContext, taskId: string, expectedStatus: TaskStatus, patch: TaskPatch, at: string): Promise<TaskRecord | null>;

  getLease(ctx: TxContext, taskId: string): Promise<Lease | null>;
  nextFencingToken(ctx: TxContext): Promise<number>;
  casLease(ctx: TxContext, expectedToken: number | null, lease: Lease): Promise<boolean>;
  deleteLease(ctx: TxContext, taskId: string, token: number): Promise<boolean>;
  listExpiredLeases(ctx: TxContext, now: string): Promise<Lease[]>;

  recordPlanApproval(ctx: TxContext, a: { approvalId: string; workflowId: string; profileHash: string; approvedBy: string; approvedAt: string }): Promise<void>;
  getPlanApproval(ctx: TxContext, workflowId: string): Promise<{ approvalId: string; profileHash: string; approvedBy: string; approvedAt: string } | null>;
}
