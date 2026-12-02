/**
 * Nest wiring of artifact versions (migration 0059): REST controller, tRPC binding and the release-baseline hook — a
 * baseline is captured after a release run reaches `released` (DeploymentService released listener, best effort,
 * logged; the on-demand capture endpoint covers a missed capture).
 */
import { Inject, Injectable, Module, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { Clock } from '../common/util.js';
import { Db } from '../db/db.js';
import { DeploymentService } from '../deployments/deployments.service.js';
import { FacadeModule } from '../modules.js';
import { CLOCK, LOGGER } from '../tokens.js';
import { VersionsApi, bindVersionsApi } from './api.js';
import { VERSIONS_CONTROLLERS } from './controller.js';
import { PgVersionsRepo } from './store.js';
import { ArtifactVersionService } from './versions.service.js';

@Injectable()
class VersionsWiring implements OnModuleInit {
  constructor(@Inject(VersionsApi) private readonly api: VersionsApi, @Inject(ApiFacade) private readonly facade: ApiFacade,
    @Inject(DeploymentService) private readonly deployments: DeploymentService, @Inject(LOGGER) private readonly log: pino.Logger) {}
  onModuleInit() {
    bindVersionsApi(this.facade, this.api);
    this.deployments.addReleasedListener(async (tenantId, e) => {
      try {
        const r = await this.api.svc.captureBaseline(tenantId, e.releaseId, { actor: e.actor, deploymentId: e.deploymentId });
        if (r.created) this.log.info({ tenantId, releaseId: e.releaseId, baselineId: r.baseline.baselineId, snapshotHash: r.baseline.snapshotHash }, 'release baseline captured');
      } catch (err) {
        this.log.warn({ tenantId, releaseId: e.releaseId, err: err instanceof Error ? err.message : String(err) }, 'release baseline capture failed (capture on demand: POST /v1/releases/{id}/baselines)');
      }
    });
  }
}

@Module({
  imports: [FacadeModule],
  controllers: VERSIONS_CONTROLLERS,
  providers: [
    { provide: VersionsApi, inject: [Db, CLOCK], useFactory: (db: Db, clock: Clock) => new VersionsApi(new ArtifactVersionService(new PgVersionsRepo(db), clock)) },
    VersionsWiring,
  ],
  exports: [VersionsApi],
})
export class VersionsModule {}
