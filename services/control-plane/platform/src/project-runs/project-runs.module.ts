/**
 * Nest wiring of project runs + autonomy by decision class ("Human as Requester"): REST controllers, the tRPC API
 * binding, msn.platform.v1.ProjectRunService on the platform gRPC server (ProjectLifecycle steps), and the
 * requester-mode GQ hook (PR approvals satisfied by policy). The autopilot decider gets its AutonomyService in
 * modules.ts (WorkersHost).
 */
import { Inject, Injectable, Module, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { OrchestratorClient } from '../clients/orchestrator.client.js';
import type { Clock } from '../common/util.js';
import { Db } from '../db/db.js';
import { DeploymentService } from '../deployments/deployments.service.js';
import { PgEventSink } from '../events/sink.js';
import { EvidenceService } from '../evidence/evidence.service.js';
import { InboxService } from '../inbox/inbox.service.js';
import { LifecycleService, OrchestrationStore } from '../lifecycle/lifecycle.service.js';
import { BacklogService } from '../backlog/backlog.service.js';
import { DecompositionService } from '../backlog/decompose.js';
import { FacadeModule, GrpcHost, GrpcModule, LifecycleModule } from '../modules.js';
import { CLOCK, LOGGER, ORCHESTRATOR_CLIENT } from '../tokens.js';
import { ProjectService } from '../work/projects.service.js';
import { ProjectRunsApi, bindProjectRunsApi } from './api.js';
import { AutonomyService } from './autonomy.service.js';
import { PR_POLICY_RULE } from '../evidence/qa-report.js';
import { PROJECT_RUNS_CONTROLLERS } from './controller.js';
import { projectRunServiceHandlers } from './grpc.js';
import { ProjectRunService } from './project-runs.service.js';

@Injectable()
class ProjectRunsHost implements OnModuleInit {
  constructor(@Inject(ProjectRunsApi) private readonly api: ProjectRunsApi, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(GrpcHost) private readonly grpc: GrpcHost,
    @Inject(EvidenceService) private readonly evidence: EvidenceService, @Inject(LOGGER) private readonly log: pino.Logger) {}
  onModuleInit() {
    bindProjectRunsApi(this.facade, this.api);
    this.grpc.server.register('msn.platform.v1.ProjectRunService', (wrap) => projectRunServiceHandlers(this.api.runs, wrap));
    // GQ in requester mode: result-PR approvals may be satisfied by policy (AI review + verifier), logged as a decision
    const autonomy = this.api.autonomy;
    this.evidence.autonomy = {
      modeOf: async (t, wi) => (await autonomy.contextFor(t, wi))?.mode ?? 'supervised',
      prPolicyApproved: async (t, wi, pr) => {
        const ctx = await autonomy.contextFor(t, wi);
        if (!ctx) return;
        await autonomy.record(t, {
          projectId: ctx.projectId, runId: ctx.runId ?? null, workItemId: wi, inboxItemId: null, action: `pr.approval:${wi}`, decisionClass: 'reversible_technical', subtype: null,
          rule: PR_POLICY_RULE, outcome: 'auto_approved', mode: 'requester', reversible: true, evidence: { pullRequest: pr.url ?? pr.number ?? null, headSha: pr.headSha ?? null, basis: pr.approvals.policy?.evidence ?? [] },
          reason: 'result PR code approval by policy: AI review (G4) and the verifier passed on the integrated result', decidedBy: 'policy:requester-mode',
        }).catch((e: unknown) => this.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'PR policy approval log failed'));
      },
    };
  }
}

@Module({
  imports: [LifecycleModule, FacadeModule, GrpcModule],
  controllers: PROJECT_RUNS_CONTROLLERS,
  providers: [
    { provide: AutonomyService, inject: [Db, PgEventSink, CLOCK], useFactory: (db: Db, e: PgEventSink, c: Clock) => new AutonomyService({ db, events: e, clock: c }) },
    {
      provide: ProjectRunService,
      inject: [Db, PgEventSink, CLOCK, ProjectService, ApiFacade, LifecycleService, OrchestrationStore, ORCHESTRATOR_CLIENT, BacklogService, DecompositionService, InboxService, AutonomyService, LOGGER, { token: DeploymentService, optional: true }],
      useFactory: (db: Db, events: PgEventSink, clock: Clock, projects: ProjectService, facade: ApiFacade, lifecycle: LifecycleService, orchestrations: OrchestrationStore, orchestrator: OrchestratorClient,
        backlog: BacklogService, decompositions: DecompositionService, inbox: InboxService, autonomy: AutonomyService, log: pino.Logger, deployments?: DeploymentService) =>
        new ProjectRunService({ db, events, clock, projects, facade, lifecycle, orchestrations, orchestrator, backlog, decompositions, inbox, autonomy, ...(deployments ? { deployments } : {}),
          logger: { warn: (m, d) => log.warn(d ?? {}, m) } }),
    },
    { provide: ProjectRunsApi, inject: [ProjectRunService, AutonomyService], useFactory: (r: ProjectRunService, a: AutonomyService) => new ProjectRunsApi(r, a) },
    ProjectRunsHost,
  ],
  exports: [ProjectRunService, AutonomyService, ProjectRunsApi],
})
export class ProjectRunsModule {}
