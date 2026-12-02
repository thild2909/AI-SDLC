/**
 * Nest wiring of the Knowledge Infrastructure (0050): store, service (blob store + AI ingest client), the tRPC binding
 * and the stage-gate projector loop. The loop runs when MSN_KNOWLEDGE_STAGE_GATE is on (default: local/dev only) and
 * never under MSN_ENV=test (tests drive the projector directly). KNOWLEDGE_AI is overridable in tests.
 */
import { Inject, Injectable, Module, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import type { BlobStore } from '../evidence/blob.js';
import { PgEventStore } from '../events/event-store.js';
import { FacadeModule, LifecycleModule } from '../modules.js';
import { BLOB_STORE, LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { HttpKnowledgeAi, type KnowledgeAi } from './ai.client.js';
import { KnowledgeApi, bindKnowledgeApi } from './api.js';
import { loadKnowledgeConfig, type KnowledgeConfig } from './config.js';
import { KnowledgeService } from './knowledge.service.js';
import { MemoryStageGateCursor, PgCursorSource, PgStageGateCursor, PgStageGateFacts, StageGateLoop, StageGateProjector } from './stage-gate.js';
import { PgKnowledgeStore } from './store.js';

export const KNOWLEDGE_AI = Symbol('KNOWLEDGE_AI');
export const KNOWLEDGE_CONFIG = Symbol('KNOWLEDGE_CONFIG');

@Injectable()
class KnowledgeHost implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly loop: StageGateLoop | null;
  constructor(@Inject(KnowledgeApi) private readonly api: KnowledgeApi, @Inject(ApiFacade) private readonly facade: ApiFacade,
    @Inject(KNOWLEDGE_CONFIG) kc: KnowledgeConfig, @Inject(PLATFORM_CONFIG) cfg: PlatformConfig, @Inject(LOGGER) log: pino.Logger) {
    this.loop = api.stageGate && cfg.MSN_ENV !== 'test' ? new StageGateLoop(api.stageGate, kc.stageGateIntervalMs, log) : null;
  }
  onModuleInit() { bindKnowledgeApi(this.facade, this.api); }
  onApplicationBootstrap() { this.loop?.start(); }
  async onApplicationShutdown() { await this.loop?.stop(); }
}

@Module({
  imports: [FacadeModule, LifecycleModule],
  providers: [
    { provide: KNOWLEDGE_CONFIG, inject: [PLATFORM_CONFIG], useFactory: (cfg: PlatformConfig) => loadKnowledgeConfig(cfg.MSN_ENV) },
    {
      provide: KNOWLEDGE_AI, inject: [KNOWLEDGE_CONFIG, PLATFORM_CONFIG],
      useFactory: (kc: KnowledgeConfig, cfg: PlatformConfig): KnowledgeAi => new HttpKnowledgeAi(kc.aiUrl, kc.aiToken ?? cfg.MSN_SERVICE_TOKEN, kc.aiTimeoutMs),
    },
    {
      provide: KnowledgeApi, inject: [Db, PgEventStore, BLOB_STORE, KNOWLEDGE_AI, KNOWLEDGE_CONFIG, LOGGER],
      useFactory: (db: Db, events: PgEventStore, blobs: BlobStore, ai: KnowledgeAi, kc: KnowledgeConfig, log: pino.Logger) => {
        const store = new PgKnowledgeStore(db);
        const svc = new KnowledgeService({ store, blobs, ai, maxUploadBytes: kc.maxUploadBytes, log });
        const projector = kc.stageGate
          ? new StageGateProjector({ events, facts: new PgStageGateFacts(db), store, cursor: new PgStageGateCursor(db, new MemoryStageGateCursor(new PgCursorSource(db), kc.stageGateBackfill), log), log })
          : null;
        return new KnowledgeApi(svc, projector);
      },
    },
    KnowledgeHost,
  ],
  exports: [KnowledgeApi],
})
export class KnowledgeModule {}
