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
}
export interface WorkflowState { ref: WorkflowRef; phase: string; status: string; detail: Record<string, unknown>; pendingSignals: string[] }

export interface OrchestratorClient {
  submitWorkItem(input: SubmitWorkItemInput): Promise<WorkflowRef>;
  signal(ref: WorkflowRef, name: SignalName, payload: Record<string, unknown>, actor: string): Promise<void>;
  describe(ref: WorkflowRef): Promise<WorkflowState>;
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
  async submitWorkItem(i: SubmitWorkItemInput) {
    if (this.failWith) throw this.failWith;
    this.submitted.push(i);
    return { tenantId: i.scope.tenantId, workflowId: `wi-${i.workItemId}`, runId: `run-${this.submitted.length}` };
  }
  async signal(ref: WorkflowRef, name: SignalName, payload: Record<string, unknown>, actor: string) {
    if (this.failWith) throw this.failWith;
    this.signals.push({ ref, name, payload, actor });
  }
  async describe(ref: WorkflowRef) { return { ref, phase: 'unknown', status: 'RUNNING', detail: {}, pendingSignals: [] }; }
}
