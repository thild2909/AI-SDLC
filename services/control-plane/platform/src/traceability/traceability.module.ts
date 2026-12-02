/**
 * Nest wiring of traceability (docs/modules/traceability.md): REST controller, the tRPC API binding and the projector
 * loop (domain events → Knowledge Graph). The knowledge client is disabled with an empty address and in tests.
 */
import { Inject, Injectable, Module, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PgEventStore } from '../events/event-store.js';
import { FacadeModule } from '../modules.js';
import { ImpactService } from '../impact/impact.service.js';
import { LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { TraceabilityApi, bindTraceabilityApi } from './api.js';
import { TRACEABILITY_CONTROLLERS } from './controller.js';
import { GrpcKnowledgeGraph, type KnowledgeGraphPort } from './knowledge.client.js';
import { PgCursorStore, PgSpecRequirementsStore, PgTraceFacts } from './store.js';
import { TraceabilityProjector, TraceabilityService } from './traceability.service.js';

const KNOWLEDGE = Symbol('TRACEABILITY_KNOWLEDGE');

/** Fixed-interval loop (one sweep at a time, failures logged, stopped on shutdown). */
export class ProjectorLoop {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = true;
  constructor(private readonly projector: Pick<TraceabilityProjector, 'sweep'>, private readonly intervalMs: number, private readonly log?: Pick<pino.Logger, 'warn' | 'info'>) {}
  start() {
    if (!this.stopped || this.intervalMs <= 0) return;
    this.stopped = false;
    const run = () => {
      if (this.stopped) return;
      this.running = this.projector.sweep().then((r) => {
        const projected = r.runs.reduce((n, x) => n + x.projected, 0);
        if (projected) this.log?.info({ tenants: r.tenants, projected }, 'traceability projection');
        if (r.failed.length) this.log?.warn({ failed: r.failed, stops: r.runs.filter((x) => x.stopped).map((x) => x.stopped) }, 'traceability projection stopped for some tenants (retried next tick)');
      }).catch((e) => this.log?.warn({ err: e instanceof Error ? e.message : String(e) }, 'traceability projection sweep failed')).finally(() => {
        this.running = undefined;
        if (!this.stopped) this.timer = setTimeout(run, this.intervalMs);
      });
    };
    this.timer = setTimeout(run, this.intervalMs);
  }
  async stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); await this.running; }
}

@Injectable()
class TraceabilityHost implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly loop: ProjectorLoop;
  constructor(@Inject(TraceabilityApi) private readonly api: TraceabilityApi, @Inject(ApiFacade) private readonly facade: ApiFacade,
    @Inject(KNOWLEDGE) private readonly knowledge: KnowledgeGraphPort | null, @Inject(PLATFORM_CONFIG) cfg: PlatformConfig, @Inject(LOGGER) log: pino.Logger) {
    this.loop = new ProjectorLoop(api.projector!, cfg.MSN_ENV === 'test' || !knowledge ? 0 : cfg.MSN_TRACEABILITY_INTERVAL_MS, log);
  }
  onModuleInit() { bindTraceabilityApi(this.facade, this.api); }
  onApplicationBootstrap() { this.loop.start(); }
  async onApplicationShutdown() { await this.loop.stop(); this.knowledge?.close?.(); }
}

@Module({
  imports: [FacadeModule],
  controllers: TRACEABILITY_CONTROLLERS,
  providers: [
    {
      provide: KNOWLEDGE, inject: [PLATFORM_CONFIG],
      useFactory: (cfg: PlatformConfig): KnowledgeGraphPort | null => {
        const addr = cfg.MSN_KNOWLEDGE_ADDR || cfg.MSN_INTELLIGENCE_AI_ADDR;
        return addr && cfg.MSN_ENV !== 'test' ? new GrpcKnowledgeGraph(cfg.MSN_PROTO_DIR, addr, cfg.MSN_TRACEABILITY_DEADLINE_MS) : null;
      },
    },
    {
      provide: TraceabilityApi, inject: [Db, PgEventStore, KNOWLEDGE, LOGGER, { token: ImpactService, optional: true }],
      useFactory: (db: Db, events: PgEventStore, knowledge: KnowledgeGraphPort | null, log: pino.Logger, impact?: ImpactService) => {
        const facts = new PgTraceFacts(db);
        const requirements = new PgSpecRequirementsStore(db);
        const cursors = new PgCursorStore(db);
        const k = knowledge ?? undefined;
        return new TraceabilityApi(new TraceabilityService({ facts, requirements, cursors, knowledge: k }),
          new TraceabilityProjector({ events, facts, requirements, cursors, knowledge: k, log }), impact ?? undefined);
      },
    },
    TraceabilityHost,
  ],
  exports: [TraceabilityApi],
})
export class TraceabilityModule {}
