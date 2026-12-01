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

/** DI token of the release part of the orchestrator client (tests override it with FakeReleaseOrchestratorClient). */
export const RELEASE_ORCHESTRATOR_CLIENT = Symbol('RELEASE_ORCHESTRATOR_CLIENT');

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
      provide: DeploymentService,
      inject: [Db, PgEventSink, ProjectService, WorkItemService, WorkflowService, EvidenceService, InboxService, LifecycleService, RELEASE_ORCHESTRATOR_CLIENT, WorkEvidenceContextResolver, CLOCK, LOGGER],
      useFactory: (db: Db, events: PgEventSink, projects: ProjectService, workItems: WorkItemService, workflows: WorkflowService, evidence: EvidenceService, inbox: InboxService,
        lifecycle: LifecycleService, orchestrator: ReleaseOrchestratorClient, contexts: WorkEvidenceContextResolver, clock: Clock, log: pino.Logger) => {
        const svc = new DeploymentService({ db, events, projects, workItems, workflows, evidence, inbox, lifecycle, orchestrator, contexts, clock, logger: { warn: (m, d) => log.warn(d ?? {}, m) } });
        lifecycle.addApprovalListener((t, a, item, actor, comment) => svc.onApprovalDecided(t, a, item, actor, comment));
        return svc;
      },
    },
    { provide: DeploymentsApi, inject: [DeploymentService], useFactory: (s: DeploymentService) => new DeploymentsApi(s) },
    DeploymentsWiring,
  ],
  exports: [DeploymentService, DeploymentsApi, RELEASE_ORCHESTRATOR_CLIENT],
})
export class DeploymentsModule {}
