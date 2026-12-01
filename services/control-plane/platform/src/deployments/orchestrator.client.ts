/** Client of the release part of msn.orchestrator.v1.OrchestratorService (Go/Temporal ReleaseWorkflow / RollbackWorkflow). */
import * as grpc from '@grpc/grpc-js';
import { errorCodeFromProto, jsonToStruct, type ProtoError } from '../grpc/codec.js';
import { loadProtos, serviceCtor, unary } from '../grpc/proto.js';
import { PlatformError } from '../common/errors.js';
import type { WorkflowRef } from '../clients/orchestrator.client.js';

export type ReleaseSignal = 'approval_decided' | 'cancel' | 'rollback';
export interface ReleaseScope { tenantId: string; projectId: string; principal: string }

export interface ReleaseOrchestratorClient {
  startRelease(scope: ReleaseScope, releaseId: string, deploymentId: string): Promise<WorkflowRef>;
  requestRollback(scope: ReleaseScope, releaseId: string, deploymentId: string, reason: string, actor: string): Promise<WorkflowRef>;
  signal(ref: WorkflowRef, name: ReleaseSignal, payload: Record<string, unknown>, actor: string): Promise<void>;
  close?(): void;
}

/** Deterministic Temporal ids (mirrors the Go facade). */
export const releaseWorkflowId = (tenantId: string, deploymentId: string) => `rel-${tenantId}-${deploymentId}`;
export const rollbackWorkflowId = (tenantId: string, deploymentId: string) => `rb-${tenantId}-${deploymentId}`;

export class GrpcReleaseOrchestratorClient implements ReleaseOrchestratorClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 2000, credentials = grpc.credentials.createInsecure()) {
    const Ctor = serviceCtor(loadProtos(protoDir), 'msn.orchestrator.v1.OrchestratorService');
    this.client = new Ctor(addr, credentials);
  }
  startRelease(scope: ReleaseScope, releaseId: string, deploymentId: string) {
    return unary<object, WorkflowRef>(this.client, 'StartRelease', { scope, releaseId, deploymentId }, this.deadlineMs);
  }
  requestRollback(scope: ReleaseScope, releaseId: string, deploymentId: string, reason: string, actor: string) {
    return unary<object, WorkflowRef>(this.client, 'RequestRollback', { scope, releaseId, deploymentId, reason, actor }, this.deadlineMs);
  }
  async signal(ref: WorkflowRef, name: ReleaseSignal, payload: Record<string, unknown>, actor: string) {
    const err = await unary<object, ProtoError>(this.client, 'Signal', { ref, name, payload: jsonToStruct(payload), actor }, this.deadlineMs);
    const code = errorCodeFromProto(err?.code);
    if (code) throw new PlatformError(code, `orchestrator rejected signal ${name}: ${err.message}`);
  }
  close() { this.client.close(); }
}

/** In-memory fake (tests, and when no orchestrator is configured). */
export class FakeReleaseOrchestratorClient implements ReleaseOrchestratorClient {
  started: Array<{ scope: ReleaseScope; releaseId: string; deploymentId: string }> = [];
  rollbacks: Array<{ scope: ReleaseScope; releaseId: string; deploymentId: string; reason: string; actor: string }> = [];
  signals: Array<{ ref: WorkflowRef; name: ReleaseSignal; payload: Record<string, unknown>; actor: string }> = [];
  failWith?: Error;
  async startRelease(scope: ReleaseScope, releaseId: string, deploymentId: string) {
    if (this.failWith) throw this.failWith;
    this.started.push({ scope, releaseId, deploymentId });
    return { tenantId: scope.tenantId, workflowId: releaseWorkflowId(scope.tenantId, deploymentId), runId: `run-${this.started.length}` };
  }
  async requestRollback(scope: ReleaseScope, releaseId: string, deploymentId: string, reason: string, actor: string) {
    if (this.failWith) throw this.failWith;
    this.rollbacks.push({ scope, releaseId, deploymentId, reason, actor });
    return { tenantId: scope.tenantId, workflowId: rollbackWorkflowId(scope.tenantId, deploymentId), runId: `rb-run-${this.rollbacks.length}` };
  }
  async signal(ref: WorkflowRef, name: ReleaseSignal, payload: Record<string, unknown>, actor: string) {
    if (this.failWith) throw this.failWith;
    this.signals.push({ ref, name, payload, actor });
  }
}
