/**
 * Nest wiring of SDLC deliverables (migration 0061): REST controller, tRPC binding, and the capture port on the gRPC
 * server (EventService.Append `deliverable.recorded`, EvidenceService.Record `harness_completion` role outputs).
 */
import { Inject, Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { ApiFacade } from '../api/facade.js';
import type { Clock } from '../common/util.js';
import { Db } from '../db/db.js';
import { EvidenceService } from '../evidence/evidence.service.js';
import { FacadeModule, GrpcHost, GrpcModule, LifecycleModule } from '../modules.js';
import { CLOCK } from '../tokens.js';
import { DeliverablesApi, bindDeliverablesApi } from './api.js';
import { DELIVERABLES_CONTROLLERS } from './controller.js';
import { DeliverablesService } from './service.js';
import { PgDeliverableFacts, PgDeliverablesRepo } from './store.js';

@Injectable()
class DeliverablesWiring implements OnModuleInit {
  constructor(@Inject(DeliverablesApi) private readonly api: DeliverablesApi, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(GrpcHost) private readonly grpc: GrpcHost) {}
  onModuleInit() {
    bindDeliverablesApi(this.facade, this.api);
    this.grpc.server.attachDeliverables(this.api.svc);
  }
}

@Module({
  imports: [FacadeModule, GrpcModule, LifecycleModule],
  controllers: DELIVERABLES_CONTROLLERS,
  providers: [
    {
      provide: DeliverablesApi, inject: [Db, CLOCK, EvidenceService],
      useFactory: (db: Db, clock: Clock, evidence: EvidenceService) => new DeliverablesApi(new DeliverablesService(new PgDeliverablesRepo(db), new PgDeliverableFacts(db), clock, (t, wi) => evidence.qaReport(t, wi))),
    },
    DeliverablesWiring,
  ],
  exports: [DeliverablesApi],
})
export class DeliverablesModule {}
