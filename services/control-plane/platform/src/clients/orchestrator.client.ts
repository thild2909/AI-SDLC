/** Client of msn.orchestrator.v1.OrchestratorService (Go/Temporal): submit work items, deliver human signals. */
import * as grpc from '@grpc/grpc-js';
import { jsonToStruct, roleToProto, structToJson, type ProtoStruct } from '../grpc/codec.js';
import { errorCodeFromProto, type ProtoError } from '../grpc/codec.js';
import { loadProtos, serviceCtor, unary } from '../grpc/proto.js';
import { PlatformError } from '../common/errors.js';

export interface WorkflowRef { tenantId: string; workflowId: string; runId: string }
export type SignalName = 'answer' | 'spec_approved' | 'plan_approved' | 'approval_decided' | 'cancel';
export interface SubmitWorkItemInput {
  scope: { tenantId: string; projectId: string; principal: string; role?: string };
  workItemId: string; title: string; description: string; repoRef?: string; baseCommit?: string; touchedPaths?: string[];
  /** Rework run of a work item whose previous run ended in_progress / rolled_back (new run, same workflow id). */
  rework?: { round: number; fromStatus: 'in_progress' | 'rolled_back'; feedback: string; requestedBy: string };
}
export interface WorkflowState { ref: WorkflowRef; phase: string; status: string; detail: Record<string, unknown>; pendingSignals: string[] }
/** ProjectLifecycle start ("Human as Requester", project-runs). */
export interface StartProjectInput {
  scope: { tenantId: string; projectId: string; principal: string };
  runId: string; epicWorkItemId: string; title: string; request: string; mode: 'supervised' | 'requester'; budget: Record<string, unknown>;
}
/** Workflow id of a project run (orchestrator model.ProjectWorkflowID). */
export const projectWorkflowId = (tenantId: string, runId: string) => `prj-${tenantId}-${runId}`;

export interface OrchestratorClient {
  submitWorkItem(input: SubmitWorkItemInput): Promise<WorkflowRef>;
  signal(ref: WorkflowRef, name: SignalName, payload: Record<string, unknown>, actor: string): Promise<void>;
  describe(ref: WorkflowRef): Promise<WorkflowState>;
  /** Starts ProjectLifecycle (idempotent per run id); optional so older fakes keep compiling. */
  startProject?(input: StartProjectInput): Promise<WorkflowRef>;
  close?(): void;
}

export class GrpcOrchestratorClient implements OrchestratorClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 2000, credentials = grpc.credentials.createInsecure()) {
    const Ctor = serviceCtor(loadProtos(protoDir), 'msn.orchestrator.v1.OrchestratorService');
    this.client = new Ctor(addr, credentials);
  }
  async submitWorkItem(i: SubmitWorkItemInput): Promise<WorkflowRef> {
    return unary<object, WorkflowRef>(this.client, 'SubmitWorkItem', {
      scope: { tenantId: i.scope.tenantId, projectId: i.scope.projectId, principal: i.scope.principal, role: roleToProto(i.scope.role) },
      workItemId: i.workItemId, title: i.title, description: i.description, repoRef: i.repoRef ?? '', baseCommit: i.baseCommit ?? '', touchedPaths: i.touchedPaths ?? [],
      ...(i.rework ? { rework: { round: i.rework.round, fromStatus: i.rework.fromStatus, feedback: i.rework.feedback, requestedBy: i.rework.requestedBy } } : {}),
    }, this.deadlineMs).catch((e: { code?: number; details?: string }) => {
      // FAILED_PRECONDITION: a rework while the lifecycle still runs; INVALID_ARGUMENT: a malformed rework request
      if (e?.code === grpc.status.FAILED_PRECONDITION) throw new PlatformError('BUSY', e.details ?? 'work item lifecycle still running', 'LIFECYCLE_RUNNING');
      if (e?.code === grpc.status.INVALID_ARGUMENT) throw new PlatformError('BAD_INPUT', e.details ?? 'invalid submit', 'INVALID_REWORK');
      throw e;
    });
  }
  async startProject(i: StartProjectInput): Promise<WorkflowRef> {
    return unary<object, WorkflowRef>(this.client, 'StartProject', {
      scope: { tenantId: i.scope.tenantId, projectId: i.scope.projectId, principal: i.scope.principal, role: roleToProto(undefined) },
      runId: i.runId, epicWorkItemId: i.epicWorkItemId, title: i.title, request: i.request, mode: i.mode, budget: jsonToStruct(i.budget),
    }, this.deadlineMs);
  }
  async signal(ref: WorkflowRef, name: SignalName, payload: Record<string, unknown>, actor: string): Promise<void> {
    const err = await unary<object, ProtoError>(this.client, 'Signal', { ref, name, payload: jsonToStruct(payload), actor }, this.deadlineMs);
    const code = errorCodeFromProto(err?.code);
    if (code) throw new PlatformError(code, `orchestrator rejected signal ${name}: ${err.message}`);
  }
  async describe(ref: WorkflowRef): Promise<WorkflowState> {
    const r = await unary<object, { ref: WorkflowRef; phase: string; status: string; detail: ProtoStruct; pendingSignals: string[] }>(this.client, 'Describe', ref, this.deadlineMs);
    return { ref: r.ref, phase: r.phase, status: r.status, detail: structToJson(r.detail), pendingSignals: r.pendingSignals ?? [] };
  }
  close() { this.client.close(); }
}

export class FakeOrchestratorClient implements OrchestratorClient {
  submitted: SubmitWorkItemInput[] = [];
  signals: Array<{ ref: WorkflowRef; name: SignalName; payload: Record<string, unknown>; actor: string }> = [];
  failWith?: Error;
  /** Simulates a lifecycle still running: rework submits are refused like the Go server (FAILED_PRECONDITION). */
  running = false;
  async submitWorkItem(i: SubmitWorkItemInput) {
    if (this.failWith) throw this.failWith;
    if (i.rework && this.running) throw new PlatformError('BUSY', 'the work item lifecycle is still running: rework starts after it ended', 'LIFECYCLE_RUNNING');
    this.submitted.push(i);
    return { tenantId: i.scope.tenantId, workflowId: `wi-${i.workItemId}`, runId: `run-${this.submitted.length}` };
  }
  async signal(ref: WorkflowRef, name: SignalName, payload: Record<string, unknown>, actor: string) {
    if (this.failWith) throw this.failWith;
    this.signals.push({ ref, name, payload, actor });
  }
  async describe(ref: WorkflowRef) { return { ref, phase: 'unknown', status: 'RUNNING', detail: {}, pendingSignals: [] }; }
  projects: StartProjectInput[] = [];
  async startProject(i: StartProjectInput) {
    if (this.failWith) throw this.failWith;
    this.projects.push(i);
    return { tenantId: i.scope.tenantId, workflowId: projectWorkflowId(i.scope.tenantId, i.runId), runId: `prun-${this.projects.length}` };
  }
}
