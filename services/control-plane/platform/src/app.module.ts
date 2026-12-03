/** Root module + health/metrics controllers + app configuration (filters, tRPC mount, request metrics). */
import { Controller, Get, Header, Inject, Module, Res } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { fastifyTRPCPlugin } from '@trpc/server/adapters/fastify';
import { REST_CONTROLLERS } from './api/controllers.js';
import { AdminModule } from './admin/admin.module.js';
import { ArchitectureModule } from './architecture/architecture.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { DeploymentsModule } from './deployments/deployments.module.js';
import { HarnessOpsModule } from './harness-ops/harness-ops.module.js';
import { ProjectPurgeModule } from './work/project-purge.module.js';
import { ContextModelsModule } from './context-models/context-models.module.js';
import { MonitoringModule } from './monitoring/monitoring.module.js';
import { TraceabilityModule } from './traceability/traceability.module.js';
import { ProjectRunsModule } from './project-runs/project-runs.module.js';
import { KnowledgeModule } from './knowledge/knowledge.module.js';
import { AuditExportModule } from './events/audit-export.module.js';
import { ImpactModule } from './impact/impact.module.js';
import { VersionsModule } from './versions/versions.module.js';
import { DeliverablesModule } from './deliverables/deliverables.module.js';
import { ApiFacade } from './api/facade.js';
import { AuthGuard, DrainState, ProblemFilter, Public } from './api/http.js';
import { Authenticator } from './auth/authenticator.js';
import type { PlatformConfig } from './config/config.js';
import { Db } from './db/db.js';
import { NatsJetStreamSink, type OutboxSink } from './events/outbox.js';
import { Metrics } from './metrics/metrics.js';
import {
  AuthModule, ClientsModule, ConfigModule, DbModule, EventsModule, FacadeModule, GrpcHost, GrpcModule, KpiModule, LifecycleModule, MetricsModule, OutboxRelayHost,
} from './modules.js';
import { appRouter, createTrpcContext } from './trpc/router.js';
import { OUTBOX_SINK, PLATFORM_CONFIG } from './tokens.js';

@Controller()
export class HealthController {
  constructor(@Inject(Db) private readonly db: Db, @Inject(DrainState) private readonly drain: DrainState, @Inject(OUTBOX_SINK) private readonly sink: OutboxSink,
    @Inject(PLATFORM_CONFIG) private readonly cfg: PlatformConfig, @Inject(OutboxRelayHost) private readonly relay: OutboxRelayHost, @Inject(GrpcHost) private readonly grpc: GrpcHost) {}
  @Get('healthz') @Public() health() { return { status: 'ok' }; }
  @Get('readyz') @Public() async ready(@Res() reply: { status(n: number): { send(b: unknown): void } }) {
    const checks: Record<string, string> = { db: (await this.db.ping()) ? 'ok' : 'down', grpc: this.grpc.server.boundPort ? 'ok' : 'down', draining: this.drain.draining ? 'yes' : 'no' };
    if (this.cfg.MSN_NATS_ENABLED) checks.nats = this.sink instanceof NatsJetStreamSink && this.sink.connected ? 'ok' : this.relay.relay.lastError ? `degraded: ${this.relay.relay.lastError}` : 'connecting';
    const ready = checks.db === 'ok' && checks.grpc === 'ok' && !this.drain.draining;
    reply.status(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready', checks });
  }
}

@Controller()
export class MetricsController {
  constructor(@Inject(Metrics) private readonly m: Metrics, @Inject(Db) private readonly db: Db) {}
  @Get('metrics') @Public() @Header('content-type', 'text/plain; version=0.0.4') metrics() {
    return this.m.render({ db_pool_total_connections: this.db.pool.totalCount, db_pool_idle_connections: this.db.pool.idleCount, db_pool_waiting_clients: this.db.pool.waitingCount });
  }
}

@Module({
  imports: [ConfigModule, DbModule, ClientsModule, MetricsModule, EventsModule, AuthModule, AdminModule, LifecycleModule, KpiModule, FacadeModule, GrpcModule, ArchitectureModule, ReviewsModule, DeploymentsModule, HarnessOpsModule, ContextModelsModule, MonitoringModule, TraceabilityModule, ProjectRunsModule, KnowledgeModule, ImpactModule, VersionsModule, DeliverablesModule, AuditExportModule, ProjectPurgeModule],
  controllers: [...REST_CONTROLLERS, HealthController, MetricsController],
  providers: [DrainState, { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_FILTER, useClass: ProblemFilter }],
  exports: [DrainState],
})
export class AppModule {}

/** Fastify-level setup shared by main.ts and tests: tRPC at /trpc, request-duration histogram, request ids. */
export async function configureApp(app: NestFastifyApplication): Promise<void> {
  const facade = app.get(ApiFacade);
  const auth = app.get(Authenticator);
  const drain = app.get(DrainState);
  const metrics = app.get(Metrics);
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', async (req) => { (req as unknown as { msnStart: bigint }).msnStart = process.hrtime.bigint(); drain.inflight++; });
  fastify.addHook('onResponse', async (req, reply) => {
    drain.inflight = Math.max(0, drain.inflight - 1);
    const start = (req as unknown as { msnStart?: bigint }).msnStart;
    if (start) metrics.httpDuration.observe({ http_request_method: req.method, http_route: req.routeOptions?.url ?? 'unmatched', http_response_status_code: String(reply.statusCode) }, Number(process.hrtime.bigint() - start) / 1e9);
  });
  await app.register(fastifyTRPCPlugin as never, {
    prefix: '/trpc',
    trpcOptions: { router: appRouter, createContext: ({ req }: { req: { headers: Record<string, string | string[] | undefined> } }) => createTrpcContext(facade, auth, req.headers, drain.draining) },
  } as never);
}

export function createAdapter(): FastifyAdapter {
  return new FastifyAdapter({ bodyLimit: 4 * 1024 * 1024, routerOptions: { maxParamLength: 500 }, genReqId: (req: { headers: Record<string, string | string[] | undefined> }) => String(req.headers['x-request-id'] ?? randomUUID()) });
}
