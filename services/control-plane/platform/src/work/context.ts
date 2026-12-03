/** Resolves the evidence subject (tier, spec, ACs) of a task / work item from the work store. */
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import type { EvidenceContextResolver, EvidenceSubjectContext } from '../evidence/evidence.service.js';
import { blockingOpenQuestions } from './specs.service.js';
import type { WorkStore } from './types.js';

export class WorkEvidenceContextResolver implements EvidenceContextResolver {
  constructor(private readonly store: WorkStore) {}

  forTask(tenantId: string, taskId: string, outer?: TxContext): Promise<EvidenceSubjectContext> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const task = await this.store.getTask(ctx, taskId);
      if (!task) throw new PlatformError('NOT_FOUND', `task ${taskId} not found`);
      const wi = await this.store.getWorkItem(ctx, task.workItemId);
      if (!wi) throw new PlatformError('NOT_FOUND', `work item ${task.workItemId} not found`);
      const wf = await this.store.getWorkflow(ctx, task.workflowId);
      const v = wf ? await this.store.getSpecVersion(ctx, wf.specId, wf.specVersion) : null;
      if (!v && wf) {
        // spec kept by the AI service: ACs are the task's acceptance refs (proof level floor from the tier)
        return {
          taskId, nodeId: task.nodeId, ...(task.role ? { role: task.role } : {}), workItemId: wi.workItemId, projectId: wi.projectId, tier: wi.riskTier, specId: wf.specId, specVersion: wf.specVersion, externalSpec: true, blockingOpenQuestions: 0,
          acceptanceCriteria: task.acceptanceRefs.map((acId) => ({ acId, statement: acId, verificationMethods: ['unit_test'], minProofLevel: 'P0' })),
          ...(wi.ambiguityScore !== undefined ? { ambiguityScore: wi.ambiguityScore } : {}),
        };
      }
      const acs = v ? v.body.acceptanceCriteria.filter((a) => !task.acceptanceRefs.length || task.acceptanceRefs.includes(a.acId)) : [];
      return {
        taskId, nodeId: task.nodeId, ...(task.role ? { role: task.role } : {}), workItemId: wi.workItemId, projectId: wi.projectId, tier: wi.riskTier, acceptanceCriteria: acs, blockingOpenQuestions: v ? blockingOpenQuestions(v.body).length : 0,
        ...(v ? { specId: v.specId, specVersion: v.version } : {}), ...(wi.ambiguityScore !== undefined ? { ambiguityScore: wi.ambiguityScore } : {}),
      };
    }, outer);
  }

  /** Tasks of the work item's (latest) plan with their status (used by the pre-production G6 rule). */
  tasksOfWorkItem(tenantId: string, workItemId: string, outer?: TxContext): Promise<{ taskId: string; nodeId?: string; status: string; role?: string; title?: string; acceptanceRefs?: string[] }[]> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const wf = await this.store.getWorkflowByWorkItem(ctx, workItemId);
      return wf ? (await this.store.listTasks(ctx, wf.workflowId)).map((t) => ({ taskId: t.taskId, nodeId: t.nodeId, status: t.status, ...(t.role ? { role: t.role } : {}), title: t.title, acceptanceRefs: t.acceptanceRefs })) : [];
    }, outer);
  }

  forWorkItem(tenantId: string, workItemId: string, outer?: TxContext): Promise<EvidenceSubjectContext> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.store.getWorkItem(ctx, workItemId);
      if (!wi) throw new PlatformError('NOT_FOUND', `work item ${workItemId} not found`);
      const spec = await this.store.getSpecByWorkItem(ctx, workItemId);
      const versions = spec ? await this.store.listSpecVersions(ctx, spec.specId) : [];
      const v = versions.filter((x) => x.status === 'approved').pop() ?? versions.find((x) => x.version === spec?.currentVersion) ?? versions[versions.length - 1];
      return {
        workItemId, projectId: wi.projectId, tier: wi.riskTier, acceptanceCriteria: v?.body.acceptanceCriteria ?? [], blockingOpenQuestions: v ? blockingOpenQuestions(v.body).length : 0,
        ...(v ? { specId: v.specId, specVersion: v.version } : {}), ...(wi.ambiguityScore !== undefined ? { ambiguityScore: wi.ambiguityScore } : {}),
      };
    }, outer);
  }
}
