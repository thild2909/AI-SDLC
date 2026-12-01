/**
 * msn.platform.v1.ReleaseService handlers (called by the Go ReleaseWorkflow / RollbackWorkflow activities).
 * Registered by src/grpc/server.ts when a DeploymentService is wired. Tenancy comes from `tenant_id` (internal callers).
 */
import { PlatformError } from '../common/errors.js';
import { jsonToStruct, structToJson, type ProtoStruct } from '../grpc/codec.js';
import type { DeploymentService, RunPlan } from './deployments.service.js';
import { ProductionEvidenceKind, ReleaseStatus } from './types.js';

type Req = Record<string, unknown>;
type Wrap = (method: string, fn: (req: Req) => Promise<unknown>) => unknown;
type Inband = (fn: (req: Req) => Promise<void>) => (req: Req) => Promise<unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
function tenantOf(t: unknown): string {
  if (typeof t !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(t)) throw new PlatformError('BAD_INPUT', 'tenant_id is required');
  return t;
}
const need = (v: unknown, name: string) => { const s = str(v); if (!s) throw new PlatformError('BAD_INPUT', `${name} is required`); return s; };

const planToProto = (p: RunPlan) => ({
  releaseId: p.releaseId, version: p.version, projectId: p.projectId, deploymentId: p.deploymentId, environmentId: p.environmentId, environmentName: p.environmentName,
  environmentKind: p.environmentKind, production: p.production, maxTier: p.maxTier, driver: p.driver, targetConfig: jsonToStruct(p.targetConfig), artifacts: p.artifacts,
  workItems: p.workItems.map((w) => ({ workItemId: w.workItemId, title: w.title, tier: w.tier, status: w.status, gatesPassed: w.gatesPassed, reasons: w.reasons })),
  rollbackPlan: planOut(p.rollbackPlan), requiredApprovals: p.requiredApprovals, ready: p.ready, blockers: p.blockers, frozenUntil: p.frozenUntil ?? '',
  releaseStatus: p.releaseStatus, deploymentStatus: p.deploymentStatus,
});
const planOut = (p: RunPlan['rollbackPlan']) => ({ strategy: p.strategy, toReleaseId: p.toReleaseId ?? '', toVersion: p.toVersion ?? '', artifacts: p.artifacts, steps: p.steps, previousDeploymentId: p.previousDeploymentId ?? '' });

export function releaseServiceHandlers(svc: DeploymentService, wrap: Wrap, inband: Inband) {
  return {
    PrepareRelease: wrap('PrepareRelease', async (r) => planToProto(await svc.prepareRelease(tenantOf(r.tenantId), need(r.releaseId, 'release_id'), need(r.deploymentId, 'deployment_id')))),
    TransitionRelease: wrap('TransitionRelease', inband(async (r) => {
      const to = ReleaseStatus.safeParse(str(r.to));
      if (!to.success) throw new PlatformError('BAD_INPUT', `unknown release status '${str(r.to)}'`);
      await svc.transitionRelease(tenantOf(r.tenantId), {
        releaseId: need(r.releaseId, 'release_id'), deploymentId: need(r.deploymentId, 'deployment_id'), to: to.data,
        ...(str(r.reason) ? { reason: str(r.reason) } : {}), ...(str(r.actor) ? { actor: str(r.actor) } : {}), ...(r.detail ? { detail: structToJson(r.detail as ProtoStruct) } : {}),
      });
    })),
    RequestReleaseApproval: wrap('RequestReleaseApproval', async (r) => svc.requestApproval(tenantOf(r.tenantId), need(r.releaseId, 'release_id'), need(r.deploymentId, 'deployment_id'))),
    GetReleaseApproval: wrap('GetReleaseApproval', async (r) => svc.approvalStatus(tenantOf(r.tenantId), need(r.approvalId, 'approval_id'))),
    AppendDeploymentLogs: wrap('AppendDeploymentLogs', inband(async (r) => {
      const lines = Array.isArray(r.lines) ? (r.lines as Req[]).map((l) => ({ seq: Number(l.seq ?? -1), at: str(l.at), stream: str(l.stream), line: str(l.line) })) : [];
      await svc.appendLogs(tenantOf(r.tenantId), need(r.deploymentId, 'deployment_id'), lines);
    })),
    RecordProductionEvidence: wrap('RecordProductionEvidence', async (r) => {
      const kind = ProductionEvidenceKind.safeParse(str(r.kind));
      if (!kind.success) throw new PlatformError('BAD_INPUT', `kind must be smoke|canary|telemetry (got '${str(r.kind)}')`);
      return svc.recordProductionEvidence(tenantOf(r.tenantId), {
        deploymentId: need(r.deploymentId, 'deployment_id'), kind: kind.data, passed: r.passed === true, examined: Number(r.examined ?? 0), total: Number(r.total ?? 0),
        observations: structToJson(r.observations as ProtoStruct), summary: str(r.summary),
      });
    }),
    StartRollback: wrap('StartRollback', async (r) => {
      const trigger = str(r.trigger) === 'manual' ? 'manual' : 'automatic';
      const run = await svc.startRollback(tenantOf(r.tenantId), { releaseId: need(r.releaseId, 'release_id'), deploymentId: need(r.deploymentId, 'deployment_id'), trigger, reason: str(r.reason), requestedBy: str(r.requestedBy) });
      return { rollbackId: run.rollbackId, rollbackDeploymentId: run.rollbackDeploymentId, plan: planOut(run.plan), driver: run.driver, targetConfig: jsonToStruct(run.targetConfig), environmentId: run.environmentId };
    }),
    FinishRollback: wrap('FinishRollback', inband(async (r) => { await svc.finishRollback(tenantOf(r.tenantId), { rollbackId: need(r.rollbackId, 'rollback_id'), succeeded: r.succeeded === true, error: str(r.error) }); })),
    FinalizeWorkItems: wrap('FinalizeWorkItems', async (r) => svc.finalizeWorkItems(tenantOf(r.tenantId), need(r.deploymentId, 'deployment_id'), Array.isArray(r.workItemIds) ? (r.workItemIds as unknown[]).map(String) : [])),
  };
}
