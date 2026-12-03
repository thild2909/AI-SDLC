/**
 * Nest wiring of project deletion (work/project-purge.ts). Kept out of FacadeModule (harness-ops and deployments
 * already import it); the service is attached to the facade at init and resumes unfinished deletions at start.
 */
import { Inject, Injectable, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { DeploymentService } from '../deployments/deployments.service.js';
import { PgEventSink } from '../events/sink.js';
import type { BlobStore } from '../evidence/blob.js';
import { GrpcHarnessOpsClient } from '../harness-ops/harness.client.js';
import { GrpcMemoryForgetClient, type MemoryForgetClient } from '../clients/memory-forget.client.js';
import type { OrchestratorClient } from '../clients/orchestrator.client.js';
import { EvidenceModule, FacadeModule } from '../modules.js';
import { BLOB_STORE, LOGGER, ORCHESTRATOR_CLIENT, PLATFORM_CONFIG } from '../tokens.js';
import { ProjectPurgeService, type PurgeDeps } from './project-purge.js';
import { HttpHarnessPurgeClient, HttpPreviewPurgeClient, harnessHttpBase } from './purge-clients.js';

@Injectable()
class ProjectPurgeWiring implements OnApplicationBootstrap, OnApplicationShutdown {
  private closers: (() => void)[] = [];
  constructor(private readonly svc: ProjectPurgeService, private readonly facade: ApiFacade, @Inject(LOGGER) private readonly log: pino.Logger, @Inject(PLATFORM_CONFIG) private readonly cfg: PlatformConfig) {
    facade.attachProjectPurge(svc);
  }
  onApplicationBootstrap() {
    if (this.cfg.MSN_ENV === 'test') return;
    // resume deletions a previous process left `deleting` (after the app is up: the steps call other services)
    setTimeout(() => { this.svc.resumeAll().then((n) => { if (n) this.log.info({ n }, 'resuming project deletions'); }).catch((e: unknown) => this.log.warn({ err: String(e) }, 'project deletion resume failed')); }, 5000).unref?.();
  }
  onApplicationShutdown() { for (const c of this.closers) c(); }
}

@Module({
  imports: [FacadeModule, EvidenceModule],
  providers: [
    {
      provide: ProjectPurgeService,
      inject: [Db, PgEventSink, ORCHESTRATOR_CLIENT, BLOB_STORE, PLATFORM_CONFIG, LOGGER, { token: DeploymentService, optional: true }],
      useFactory: (db: Db, events: PgEventSink, orchestrator: OrchestratorClient, blobs: BlobStore, cfg: PlatformConfig, log: pino.Logger, deployments?: DeploymentService) => {
        const harness = new GrpcHarnessOpsClient(cfg.MSN_PROTO_DIR, cfg.MSN_HARNESS_ADDR, cfg.MSN_HARNESS_DEADLINE_MS);
        const httpBase = harnessHttpBase(cfg.MSN_HARNESS_HTTP_URL, cfg.MSN_HARNESS_ADDR);
        const memAddr = cfg.MSN_MEMORY_ADDR === 'off' ? '' : cfg.MSN_MEMORY_ADDR || cfg.MSN_INTELLIGENCE_AI_ADDR;
        let memory: MemoryForgetClient | undefined;
        try { memory = memAddr ? new GrpcMemoryForgetClient(cfg.MSN_PROTO_DIR, memAddr) : undefined; } catch (e) { log.warn({ err: String(e) }, 'memory forget client unavailable'); }
        const deps: PurgeDeps = {
          db, events, blobs,
          signal: (ref, name, payload, actor) => orchestrator.signal(ref, name, payload, actor),
          harnessSessions: {
            list: async (tenantId, cursor) => harness.listSessions(tenantId, { limit: 200, ...(cursor ? { cursor } : {}) }),
            cancel: (ref, cause, actor) => harness.cancel(ref, cause, actor),
          },
          ...(httpBase ? { harnessFiles: new HttpHarnessPurgeClient(httpBase, cfg.MSN_GRPC_TOKEN) } : {}),
          ...(cfg.MSN_PREVIEW_RUNNER_URL && cfg.MSN_PREVIEW_API_TOKEN ? { previews: new HttpPreviewPurgeClient(cfg.MSN_PREVIEW_RUNNER_URL, cfg.MSN_PREVIEW_API_TOKEN) } : {}),
          ...(deployments ? { deployments: { footprint: (t, p) => deployments.projectFootprint(t, p), undeploy: (t, by, p, reason) => deployments.undeployProject(t, by, p, reason) } } : {}),
          ...(memory ? { memory } : {}),
          logger: { info: (m, d) => log.info(d ?? {}, m), warn: (m, d) => log.warn(d ?? {}, m) },
        };
        return new ProjectPurgeService(deps);
      },
    },
    ProjectPurgeWiring,
  ],
  exports: [ProjectPurgeService],
})
export class ProjectPurgeModule {}
