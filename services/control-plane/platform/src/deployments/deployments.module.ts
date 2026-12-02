/**
 * Nest wiring of the deployments module. Global so the gRPC host (src/modules.ts) can serve ReleaseService without a
 * module import cycle. Registers the `deploy:` approval listener on the LifecycleService and binds the tRPC API.
 */
import { Global, Inject, Injectable, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { Clock } from '../common/util.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PgEventSink } from '../events/sink.js';
import { EvidenceService } from '../evidence/evidence.service.js';
import { InboxService } from '../inbox/inbox.service.js';
import { LifecycleService } from '../lifecycle/lifecycle.service.js';
import { FacadeModule, LifecycleModule } from '../modules.js';
import { CLOCK, LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { WorkEvidenceContextResolver } from '../work/context.js';
import { ProjectService } from '../work/projects.service.js';
import { WorkItemService } from '../work/work-items.service.js';
import { WorkflowService } from '../work/workflows.service.js';
import { DeploymentsApi, bindDeploymentsApi } from './api.js';
import { DEPLOYMENT_CONTROLLERS } from './controller.js';
import { DeploymentService } from './deployments.service.js';
import { GrpcReleaseOrchestratorClient, type ReleaseOrchestratorClient } from './orchestrator.client.js';
import { DeploymentTriage, GrpcDeploymentTriageClient, HttpDeploymentTriageClient, loadTriageConfig, type DeploymentTriageClient } from './triage.js';
import { PgDeployFacts } from '../monitoring/facts.js';
import { ImpactService } from '../impact/impact.service.js';

/** DI token of the release part of the orchestrator client (tests override it with FakeReleaseOrchestratorClient). */
export const RELEASE_ORCHESTRATOR_CLIENT = Symbol('RELEASE_ORCHESTRATOR_CLIENT');
/** DI token of the SE0 triage client (null = off; tests override it with FakeDeploymentTriageClient). */
export const DEPLOYMENT_TRIAGE_CLIENT = Symbol('DEPLOYMENT_TRIAGE_CLIENT');

@Injectable()
class DeploymentsWiring implements OnModuleInit, OnApplicationShutdown {
  constructor(@Inject(DeploymentsApi) private readonly api: DeploymentsApi, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(RELEASE_ORCHESTRATOR_CLIENT) private readonly client: ReleaseOrchestratorClient) {}
  onModuleInit() { bindDeploymentsApi(this.facade, this.api); }
  onApplicationShutdown() { this.client.close?.(); }
}

@Global()
@Module({
  imports: [LifecycleModule, FacadeModule],
  controllers: DEPLOYMENT_CONTROLLERS,
  providers: [
    { provide: RELEASE_ORCHESTRATOR_CLIENT, inject: [PLATFORM_CONFIG], useFactory: (c: PlatformConfig) => new GrpcReleaseOrchestratorClient(c.MSN_PROTO_DIR, c.MSN_ORCHESTRATOR_ADDR, c.MSN_GRPC_CLIENT_DEADLINE_MS) },
    {
      // SE0 deployment triage (AI service POST /v1/ops/triage) on failed runs / rollbacks; off when MSN_OPS_TRIAGE_URL is empty and in test
      provide: DEPLOYMENT_TRIAGE_CLIENT, inject: [PLATFORM_CONFIG],
      useFactory: (c: PlatformConfig): DeploymentTriageClient | null => {
        const tc = loadTriageConfig(c.MSN_ENV);
        if (c.MSN_ENV === 'test') return null;
        // MSN_OPS_TRIAGE_GRPC=1: IntelligenceService.TriageDeployment over gRPC; HTTP POST /v1/ops/triage stays the default
        if (tc.grpcAddr) return new GrpcDeploymentTriageClient(c.MSN_PROTO_DIR, tc.grpcAddr, tc.timeoutMs, tc.token);
        return tc.url ? new HttpDeploymentTriageClient(tc.url, tc.token, tc.timeoutMs) : null;
      },
    },
    {
      provide: DeploymentService,
      inject: [Db, PgEventSink, ProjectService, WorkItemService, WorkflowService, EvidenceService, InboxService, LifecycleService, RELEASE_ORCHESTRATOR_CLIENT, WorkEvidenceContextResolver, CLOCK, LOGGER, PLATFORM_CONFIG, DEPLOYMENT_TRIAGE_CLIENT, { token: ImpactService, optional: true }],
      useFactory: (db: Db, events: PgEventSink, projects: ProjectService, workItems: WorkItemService, workflows: WorkflowService, evidence: EvidenceService, inbox: InboxService,
        lifecycle: LifecycleService, orchestrator: ReleaseOrchestratorClient, contexts: WorkEvidenceContextResolver, clock: Clock, log: pino.Logger, cfg: PlatformConfig, triageClient: DeploymentTriageClient | null, impact?: ImpactService) => {
        const logger = { warn: (m: string, d?: Record<string, unknown>) => log.warn(d ?? {}, m) };
        const facts = new PgDeployFacts(db);
        const triage = triageClient ? {
          agent: new DeploymentTriage({ client: triageClient, inbox, logger }), changes: (t: string, ids: string[]) => facts.changes(t, ids),
          mode: cfg.MSN_ENV === 'test' ? ('await' as const) : ('background' as const),
        } : undefined;
        const svc = new DeploymentService({ db, events, projects, workItems, workflows, evidence, inbox, lifecycle, orchestrator, contexts, clock, logger, ...(triage ? { triage } : {}), ...(impact ? { impact } : {}) });
        lifecycle.addApprovalListener((t, a, item, actor, comment) => svc.onApprovalDecided(t, a, item, actor, comment));
        return svc;
      },
    },
    { provide: DeploymentsApi, inject: [DeploymentService], useFactory: (s: DeploymentService) => new DeploymentsApi(s) },
    DeploymentsWiring,
  ],
  exports: [DeploymentService, DeploymentsApi, RELEASE_ORCHESTRATOR_CLIENT, DEPLOYMENT_TRIAGE_CLIENT],
})
export class DeploymentsModule {}
