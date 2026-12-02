/**
 * Nest wiring of change impact analysis. Global so deployments / architecture / traceability can inject the
 * ImpactService (optionally) without import cycles. The knowledge client is off in tests and with an empty address:
 * every analysis then reports `basis: 'heuristic'`.
 */
import { Global, Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PLATFORM_CONFIG } from '../tokens.js';
import { ImpactService } from './impact.service.js';
import { GrpcKnowledgeImpact, type KnowledgeImpactPort } from './knowledge-impact.client.js';
import { PgImpactFacts } from './store.js';

/** DI token of the KnowledgeService.Impact client (null = off; tests may override it with FakeKnowledgeImpact). */
export const KNOWLEDGE_IMPACT = Symbol('KNOWLEDGE_IMPACT');

@Injectable()
class ImpactShutdown implements OnApplicationShutdown {
  constructor(@Inject(KNOWLEDGE_IMPACT) private readonly k: KnowledgeImpactPort | null) {}
  onApplicationShutdown() { this.k?.close?.(); }
}

@Global()
@Module({
  providers: [
    {
      provide: KNOWLEDGE_IMPACT, inject: [PLATFORM_CONFIG],
      useFactory: (cfg: PlatformConfig): KnowledgeImpactPort | null => {
        const addr = cfg.MSN_KNOWLEDGE_ADDR || cfg.MSN_INTELLIGENCE_AI_ADDR;
        return addr && cfg.MSN_ENV !== 'test' ? new GrpcKnowledgeImpact(cfg.MSN_PROTO_DIR, addr, cfg.MSN_IMPACT_DEADLINE_MS) : null;
      },
    },
    { provide: ImpactService, inject: [Db, KNOWLEDGE_IMPACT], useFactory: (db: Db, k: KnowledgeImpactPort | null) => new ImpactService({ facts: new PgImpactFacts(db), knowledge: k }) },
    ImpactShutdown,
  ],
  exports: [ImpactService, KNOWLEDGE_IMPACT],
})
export class ImpactModule {}
