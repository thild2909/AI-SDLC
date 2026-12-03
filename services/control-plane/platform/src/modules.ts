/**
 * NestJS modules of the modular monolith. Domain classes are plain TypeScript (decorator-free, unit-testable);
 * modules wire them with factory providers. Interfaces use symbol tokens (src/tokens.ts) so tests can override
 * GUARD_CLIENT / ORCHESTRATOR_CLIENT / BLOB_STORE / OUTBOX_SINK with fakes.
 */
import { Global, Inject, Injectable, Module, Optional, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { resolve } from 'node:path';
import pino from 'pino';
import { loadConfig, type PlatformConfig } from './config/config.js';
import { systemClock, type Clock } from './common/util.js';
import { Db } from './db/db.js';
import { GrpcGuardClient, type GuardClient } from './clients/guard.client.js';
import { GrpcOrchestratorClient, type OrchestratorClient } from './clients/orchestrator.client.js';
import { PgEventStore } from './events/event-store.js';
import { NatsJetStreamSink, type OutboxSink } from './events/outbox.js';
import { PgEventSink } from './events/sink.js';
import { Metrics } from './metrics/metrics.js';
import { Authenticator, type JwksProvider } from './auth/authenticator.js';
import { PgWorkStore } from './work/pg-store.js';
import { LeaseManager } from './work/lease.js';
import { WorkItemService } from './work/work-items.service.js';
import { PgRequestIdempotencyStore } from './work/request-idempotency.js';
import { SpecService } from './work/specs.service.js';
import { WorkflowService } from './work/workflows.service.js';
import { BudgetManager, PgBudgetStore, chainBudget } from './work/budget.js';
import { HarnessBudgetService, PgBudgetRequestStore } from './harness-ops/budgets.js';
import { WorkScopeResolver } from './harness-ops/harness-ops.service.js';
import { UsageAccrual } from './harness-ops/usage.js';
import { ProjectService } from './work/projects.service.js';
import { WorkEvidenceContextResolver } from './work/context.js';
import { PgInboxStore } from './inbox/stores.js';
import { InterventionLogger } from './inbox/interventions.js';
import { InboxService } from './inbox/inbox.service.js';
import { slaTaskEscalator } from './inbox/sla-escalation.js';
import { PgEvidenceRepository } from './evidence/pg-repo.js';
import { FilesystemBlobStore, S3BlobStore, type BlobStore } from './evidence/blob.js';
import { EvidenceService } from './evidence/evidence.service.js';
import { FindingsService, PgFindingsStore } from './evidence/findings.js';
import { PgDecisionLog } from './policy/decision-log.js';
import { PgPolicyStateStore } from './policy/state.js';
import { PgApprovalLookup, PgPolicySettingsStore, PolicyService } from './policy/policy.service.js';
import { KpiService } from './kpi/kpi.service.js';
import { AuditService } from './kpi/audit.service.js';
import { LifecycleService, OrchestrationStore } from './lifecycle/lifecycle.service.js';
import { ApiFacade } from './api/facade.js';
import { ChatThreadService } from './work/chats.service.js';
import { BacklogService } from './backlog/backlog.service.js';
import { PgBacklogStore } from './backlog/store.js';
import { DecompositionService, PgDecompositionStore } from './backlog/decompose.js';
import { GrpcIntelligenceClient, type IntelligenceAi } from './clients/intelligence.client.js';
import { GrpcMemorySourceClient, SourceChangeNotifier } from './clients/memory-sources.client.js';
import { ImpactService } from './impact/impact.service.js';
import { DeploymentService } from './deployments/deployments.service.js';
import { PlatformGrpcServer } from './grpc/server.js';
import { AutopilotFastLoop, InboxSweeper, LeaseReaper, OutboxRelay } from './workers.js';
import { AutopilotDecider } from './inbox/autopilot.js';
import { AutonomyService } from './project-runs/autonomy.service.js';
import { reviewReadiness } from './reviews/readiness.js';
import { resultPullRequests } from './reviews/result-pr.js';
import { BLOB_STORE, CLOCK, GUARD_CLIENT, INTELLIGENCE_AI, JWKS_PROVIDER, LOGGER, MEMORY_SOURCES, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from './tokens.js';

// ------------------------------------------------------------------ config / infra
@Global()
@Module({
  providers: [
    { provide: PLATFORM_CONFIG, useFactory: () => loadConfig() },
    { provide: CLOCK, useValue: systemClock },
    { provide: LOGGER, useFactory: (c: PlatformConfig) => pino({ name: 'msn-platform', level: c.MSN_ENV === 'test' ? 'silent' : 'info' }), inject: [PLATFORM_CONFIG] },
  ],
  exports: [PLATFORM_CONFIG, CLOCK, LOGGER],
})
export class ConfigModule {}

@Injectable()
class DbCloser implements OnApplicationShutdown {
  constructor(@Inject(Db) private readonly db: Db) {}
  async onApplicationShutdown() { await this.db.close().catch(() => undefined); }
}
@Global()
@Module({
  providers: [{ provide: Db, useFactory: (c: PlatformConfig) => new Db(c.MSN_DATABASE_URL, c.MSN_DB_APP_ROLE, c.MSN_DB_POOL_MAX), inject: [PLATFORM_CONFIG] }, DbCloser],
  exports: [Db],
})
export class DbModule {}

@Injectable()
class ClientsCloser implements OnApplicationShutdown {
  constructor(@Inject(GUARD_CLIENT) private readonly g: GuardClient, @Inject(ORCHESTRATOR_CLIENT) private readonly o: OrchestratorClient, @Inject(MEMORY_SOURCES) private readonly m: SourceChangeNotifier) {}
  onApplicationShutdown() { this.g.close?.(); this.o.close?.(); this.m.close(); }
}
@Global()
@Module({
  providers: [
    { provide: GUARD_CLIENT, useFactory: (c: PlatformConfig) => new GrpcGuardClient(c.MSN_PROTO_DIR, c.MSN_GUARD_ADDR, c.MSN_GRPC_CLIENT_DEADLINE_MS), inject: [PLATFORM_CONFIG] },
    { provide: ORCHESTRATOR_CLIENT, useFactory: (c: PlatformConfig) => new GrpcOrchestratorClient(c.MSN_PROTO_DIR, c.MSN_ORCHESTRATOR_ADDR, c.MSN_GRPC_CLIENT_DEADLINE_MS), inject: [PLATFORM_CONFIG] },
    {
      provide: MEMORY_SOURCES, inject: [PLATFORM_CONFIG, LOGGER],
      useFactory: (c: PlatformConfig, log: pino.Logger) => {
        const addr = c.MSN_MEMORY_ADDR === 'off' ? '' : c.MSN_MEMORY_ADDR || c.MSN_INTELLIGENCE_AI_ADDR;
        return new SourceChangeNotifier(addr ? new GrpcMemorySourceClient(c.MSN_PROTO_DIR, addr, c.MSN_MEMORY_SOURCE_DEADLINE_MS) : null, log);
      },
    },
    ClientsCloser,
  ],
  exports: [GUARD_CLIENT, ORCHESTRATOR_CLIENT, MEMORY_SOURCES],
})
export class ClientsModule {}

@Global()
@Module({ providers: [Metrics], exports: [Metrics] })
export class MetricsModule {}

// ------------------------------------------------------------------ events
@Injectable()
export class OutboxRelayHost implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly relay: OutboxRelay;
  constructor(@Inject(PgEventStore) store: PgEventStore, @Inject(OUTBOX_SINK) private readonly sink: OutboxSink, @Inject(PLATFORM_CONFIG) private readonly cfg: PlatformConfig, @Inject(Metrics) metrics: Metrics, @Inject(LOGGER) log: pino.Logger) {
    this.relay = new OutboxRelay(store, sink, cfg.MSN_NATS_ENABLED ? cfg.MSN_OUTBOX_INTERVAL_MS : 0, cfg.MSN_OUTBOX_BATCH, metrics, log,
      { maxAttempts: cfg.MSN_OUTBOX_MAX_ATTEMPTS, backoffBaseMs: cfg.MSN_OUTBOX_BACKOFF_BASE_MS, backoffMaxMs: cfg.MSN_OUTBOX_BACKOFF_MAX_MS });
  }
  onApplicationBootstrap() { if (this.cfg.MSN_NATS_ENABLED) this.relay.start(); }
  async onApplicationShutdown() { await this.relay.stop(); if (this.sink instanceof NatsJetStreamSink) await this.sink.close().catch(() => undefined); }
}
@Global()
@Module({
  providers: [
    { provide: PgEventStore, useFactory: (db: Db, clock: Clock) => new PgEventStore(db, clock), inject: [Db, CLOCK] },
    { provide: PgEventSink, useFactory: (s: PgEventStore) => new PgEventSink(s), inject: [PgEventStore] },
    { provide: OUTBOX_SINK, useFactory: (c: PlatformConfig) => new NatsJetStreamSink(c.MSN_NATS_URL, c.MSN_NATS_STREAM), inject: [PLATFORM_CONFIG] },
    OutboxRelayHost,
  ],
  exports: [PgEventStore, PgEventSink, OUTBOX_SINK, OutboxRelayHost],
})
export class EventsModule {}

// ------------------------------------------------------------------ auth
@Global()
@Module({
  providers: [
    { provide: JWKS_PROVIDER, useValue: undefined },
    { provide: Authenticator, useFactory: (c: PlatformConfig, j: JwksProvider | undefined) => new Authenticator(c, j), inject: [PLATFORM_CONFIG, JWKS_PROVIDER] },
  ],
  exports: [Authenticator],
})
export class AuthModule {}

// ------------------------------------------------------------------ work
@Module({
  providers: [
    { provide: PgWorkStore, useFactory: (db: Db) => new PgWorkStore(db), inject: [Db] },
    { provide: LeaseManager, useFactory: (s: PgWorkStore, e: PgEventSink, c: Clock) => new LeaseManager(s, e, c), inject: [PgWorkStore, PgEventSink, CLOCK] },
    { provide: WorkItemService, useFactory: (s: PgWorkStore, e: PgEventSink, c: Clock) => new WorkItemService(s, e, c), inject: [PgWorkStore, PgEventSink, CLOCK] },
    { provide: SpecService, useFactory: (s: PgWorkStore, e: PgEventSink, c: Clock, m: SourceChangeNotifier) => new SpecService(s, e, c, m), inject: [PgWorkStore, PgEventSink, CLOCK, MEMORY_SOURCES] },
    { provide: WorkflowService, useFactory: (s: PgWorkStore, l: LeaseManager, e: PgEventSink, c: Clock) => new WorkflowService(s, l, e, c), inject: [PgWorkStore, LeaseManager, PgEventSink, CLOCK] },
    { provide: BudgetManager, useFactory: (db: Db, e: PgEventSink, c: Clock) => new BudgetManager(new PgBudgetStore(db), e, c), inject: [Db, PgEventSink, CLOCK] },
    { provide: ProjectService, useFactory: (db: Db, e: PgEventSink) => new ProjectService(db, e), inject: [Db, PgEventSink] },
    { provide: WorkEvidenceContextResolver, useFactory: (s: PgWorkStore) => new WorkEvidenceContextResolver(s), inject: [PgWorkStore] },
  ],
  exports: [PgWorkStore, LeaseManager, WorkItemService, SpecService, WorkflowService, BudgetManager, ProjectService, WorkEvidenceContextResolver],
})
export class WorkModule {}

// ------------------------------------------------------------------ inbox
@Module({
  imports: [WorkModule],
  providers: [
    { provide: PgInboxStore, useFactory: (db: Db) => new PgInboxStore(db), inject: [Db] },
    { provide: InterventionLogger, useFactory: (s: PgInboxStore, e: PgEventSink, c: Clock) => new InterventionLogger(s, e, c), inject: [PgInboxStore, PgEventSink, CLOCK] },
    {
      provide: InboxService, inject: [PgInboxStore, PgEventSink, InterventionLogger, CLOCK, WorkflowService, LOGGER, PLATFORM_CONFIG],
      // SLA breach: a task paused on the item is escalated (sla_timeout)
      // the submitter may approve AI-drafted specs / plans below MSN_SPEC_APPROVAL_INDEPENDENT_FROM (inbox/self-approval.ts)
      useFactory: (s: PgInboxStore, e: PgEventSink, iv: InterventionLogger, c: Clock, wf: WorkflowService, log: pino.Logger, cfg: PlatformConfig) =>
        new InboxService(s, { events: e, interventions: iv, clock: c, selfApproval: { independentFromTier: cfg.MSN_SPEC_APPROVAL_INDEPENDENT_FROM }, onEscalate: slaTaskEscalator(wf, { warn: (m, d) => log.warn(d ?? {}, m) }) }),
    },
  ],
  exports: [PgInboxStore, InterventionLogger, InboxService],
})
export class InboxModule {}

// ------------------------------------------------------------------ evidence
@Module({
  imports: [WorkModule],
  providers: [
    { provide: PgEvidenceRepository, useFactory: (db: Db) => new PgEvidenceRepository(db), inject: [Db] },
    {
      provide: BLOB_STORE, inject: [PLATFORM_CONFIG],
      useFactory: (c: PlatformConfig): BlobStore => (c.MSN_BLOB_DRIVER === 'fs' ? new FilesystemBlobStore(resolve(c.MSN_BLOB_FS_ROOT)) : new S3BlobStore({
        endpoint: c.MSN_S3_ENDPOINT, bucket: c.MSN_S3_BUCKET, region: c.MSN_S3_REGION, accessKey: c.MSN_S3_ACCESS_KEY, secretKey: c.MSN_S3_SECRET_KEY,
        objectLockHeaders: c.MSN_S3_OBJECT_LOCK, ...(c.MSN_S3_PUBLIC_ENDPOINT ? { publicEndpoint: c.MSN_S3_PUBLIC_ENDPOINT } : {}),
      })),
    },
    {
      provide: FindingsService, inject: [Db, PgEvidenceRepository, CLOCK],
      useFactory: (db: Db, r: PgEvidenceRepository, c: Clock) => new FindingsService(new PgFindingsStore(db), (ctx, ids) => r.getEvidenceMany(ctx, ids), c),
    },
    {
      provide: EvidenceService, inject: [PgEvidenceRepository, WorkEvidenceContextResolver, BLOB_STORE, PgEventSink, CLOCK, PLATFORM_CONFIG, FindingsService],
      useFactory: (r: PgEvidenceRepository, ctx: WorkEvidenceContextResolver, b: BlobStore, e: PgEventSink, c: Clock, cfg: PlatformConfig, f: FindingsService) => new EvidenceService(r, ctx, b, e, c, cfg.MSN_S3_PRESIGN_TTL_SEC, f),
    },
  ],
  exports: [PgEvidenceRepository, BLOB_STORE, EvidenceService, FindingsService],
})
export class EvidenceModule {}

// ------------------------------------------------------------------ policy
@Module({
  imports: [WorkModule],
  providers: [{
    provide: PolicyService, inject: [Db, GUARD_CLIENT, PgEventSink, BudgetManager, CLOCK, PLATFORM_CONFIG, LOGGER],
    useFactory: (db: Db, guard: GuardClient, events: PgEventSink, budgets: BudgetManager, clock: Clock, cfg: PlatformConfig, log: pino.Logger) => new PolicyService({
      guard, stateStore: new PgPolicyStateStore(db), decisionLog: new PgDecisionLog(db, events), settingsStore: new PgPolicySettingsStore(db), clock, approvalLookup: new PgApprovalLookup(db).lookup,
      policyTimeoutMs: cfg.MSN_POLICY_TIMEOUT_MS, guardTimeoutMs: cfg.MSN_POLICY_GUARD_TIMEOUT_MS, logger: { warn: (m, d) => log.warn(d ?? {}, m) },
      riskTierResolver: async (tenantId, taskId) => {
        const r = await db.withTenant(tenantId, (tx) => tx.query<{ risk_tier: string }>('SELECT w.risk_tier FROM work.tasks t JOIN work.work_items w ON w.work_item_id = t.work_item_id WHERE t.task_id = $1', [taskId]));
        const tier = r.rows[0]?.risk_tier;
        return tier === 'T0' || tier === 'T1' || tier === 'T2' || tier === 'T3' || tier === 'T4' ? tier : undefined;
      },
      budgetResolver: (tenantId, taskId) => chainBudget(budgets, tenantId, taskId),
    }),
  }],
  exports: [PolicyService],
})
export class PolicyModule {}

// ------------------------------------------------------------------ kpi / audit
@Module({
  providers: [
    { provide: KpiService, useFactory: (db: Db, c: Clock) => new KpiService(db, c), inject: [Db, CLOCK] },
    { provide: AuditService, useFactory: (db: Db, e: PgEventStore) => new AuditService(db, e), inject: [Db, PgEventStore] },
  ],
  exports: [KpiService, AuditService],
})
export class KpiModule {}

// ------------------------------------------------------------------ lifecycle (cross-module glue)
@Injectable()
export class WorkersHost implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly sweeper: InboxSweeper;
  private readonly reaper: LeaseReaper;
  private readonly fast?: AutopilotFastLoop;
  constructor(@Inject(Db) db: Db, @Inject(InboxService) inbox: InboxService, @Inject(WorkflowService) wf: WorkflowService, @Inject(PLATFORM_CONFIG) cfg: PlatformConfig, @Inject(LOGGER) log: pino.Logger,
    @Inject(LifecycleService) lifecycle: LifecycleService, @Inject(WorkItemService) workItems: WorkItemService, @Inject(PgEventSink) events: PgEventSink, @Inject(CLOCK) clock: Clock) {
    const iv = cfg.MSN_ENV === 'test' ? 0 : cfg.MSN_INBOX_SWEEP_INTERVAL_MS;
    // autopilot (console Autonomous mode) runs inside the inbox sweep: decides Inbox items of autopilot work items (inbox/autopilot.ts)
    const autopilot = cfg.MSN_AUTOPILOT_ENABLED ? new AutopilotDecider({
      inbox, workItems, lifecycle, events, clock, graceSec: cfg.MSN_AUTOPILOT_GRACE_SEC, sandboxGraceSec: cfg.MSN_AUTOPILOT_SANDBOX_GRACE_SEC, maxRetries: cfg.MSN_AUTOPILOT_MAX_RETRIES,
      maxBudgetExtensions: cfg.MSN_AUTOPILOT_MAX_BUDGET_EXTENSIONS, selfApproval: { independentFromTier: cfg.MSN_SPEC_APPROVAL_INDEPENDENT_FROM },
      workItemOfTask: async (t, taskId) => (await wf.getTask(t, taskId)).workItemId,
      // requester mode (0045): business-critical items stay human, technical ones are decided by policy and logged
      autonomy: new AutonomyService({ db, events, clock }),
      logger: { info: (m, d) => log.info(d ?? {}, m), warn: (m, d) => log.warn(d ?? {}, m) },
    }) : undefined;
    this.sweeper = new InboxSweeper(db, inbox, iv, log, autopilot, lifecycle);
    // SE0–SE1 approvals (in-sandbox tool calls) are decided by a fast loop: the agent's hook waits on them inline
    this.fast = autopilot && iv ? new AutopilotFastLoop(db, autopilot, cfg.MSN_AUTOPILOT_FAST_INTERVAL_MS, log) : undefined;
    this.reaper = new LeaseReaper(db, wf, iv ? 15_000 : 0, log);
  }
  onApplicationBootstrap() { this.sweeper.start(); this.fast?.start(); this.reaper.start(); }
  async onApplicationShutdown() { await this.sweeper.stop(); await this.fast?.stop(); await this.reaper.stop(); }
}
@Module({
  imports: [WorkModule, InboxModule, EvidenceModule, PolicyModule],
  providers: [
    { provide: OrchestrationStore, useFactory: (db: Db) => new OrchestrationStore(db), inject: [Db] },
    // product backlog (0037): hierarchy rules, dependencies, requirement attachments (blob store) + extracted text
    { provide: BacklogService, useFactory: (s: PgWorkStore, b: BlobStore, e: PgEventSink, c: Clock) => new BacklogService({ store: s, backlog: new PgBacklogStore(), blobs: b, events: e, clock: c }), inject: [PgWorkStore, BLOB_STORE, PgEventSink, CLOCK] },
    // AI proposals client (msn.ai.v1.IntelligenceService): null when MSN_INTELLIGENCE_AI_ADDR is empty
    {
      provide: INTELLIGENCE_AI, inject: [PLATFORM_CONFIG],
      useFactory: (cfg: PlatformConfig): IntelligenceAi | null => (cfg.MSN_INTELLIGENCE_AI_ADDR
        ? new GrpcIntelligenceClient(cfg.MSN_PROTO_DIR, cfg.MSN_INTELLIGENCE_AI_ADDR, { monitoringMs: cfg.MSN_MONITORING_AI_DEADLINE_MS, backlogMs: cfg.MSN_BACKLOG_AI_DEADLINE_MS }) : null),
    },
    // Product Agent decomposition proposals (0041): AI service DecomposeBacklog; children only for accepted items
    {
      provide: DecompositionService, inject: [PgWorkStore, PgEventSink, CLOCK, INTELLIGENCE_AI],
      useFactory: (s: PgWorkStore, e: PgEventSink, c: Clock, ai: IntelligenceAi | null) => new DecompositionService({ store: s, proposals: new PgDecompositionStore(), backlog: new PgBacklogStore(), events: e, clock: c, ...(ai ? { ai } : {}) }),
    },
    {
      provide: LifecycleService,
      inject: [WorkItemService, SpecService, WorkflowService, ProjectService, EvidenceService, InboxService, InterventionLogger, PolicyService, ORCHESTRATOR_CLIENT, OrchestrationStore, PgEventSink, LOGGER, BacklogService],
      useFactory: (workItems: WorkItemService, specs: SpecService, workflows: WorkflowService, projects: ProjectService, evidence: EvidenceService, inbox: InboxService, interventions: InterventionLogger,
        policy: PolicyService, orchestrator: OrchestratorClient, orchestrations: OrchestrationStore, events: PgEventSink, log: pino.Logger, backlog: BacklogService) =>
        new LifecycleService({ workItems, specs, workflows, projects, evidence, inbox, interventions, policy, orchestrator, orchestrations, events, logger: { warn: (m, d) => log.warn(d ?? {}, m) },
          sourceDocuments: (t, id) => backlog.sourceDocuments(t, id), dependencies: (t, id) => backlog.dependencies(t, id) }),
    },
    WorkersHost,
  ],
  exports: [LifecycleService, OrchestrationStore, BacklogService, DecompositionService, INTELLIGENCE_AI, WorkModule, InboxModule, EvidenceModule, PolicyModule],
})
export class LifecycleModule {}

// ------------------------------------------------------------------ grpc
@Injectable()
export class GrpcHost implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  readonly server: PlatformGrpcServer;
  constructor(
    @Inject(PLATFORM_CONFIG) private readonly cfg: PlatformConfig, @Inject(PolicyService) policy: PolicyService, @Inject(EvidenceService) evidence: EvidenceService,
    @Inject(WorkItemService) workItems: WorkItemService, @Inject(WorkflowService) workflows: WorkflowService, @Inject(SpecService) specs: SpecService, @Inject(InboxService) inbox: InboxService,
    @Inject(InterventionLogger) interventions: InterventionLogger, @Inject(LifecycleService) lifecycle: LifecycleService, @Inject(PgEventStore) events: PgEventStore, @Inject(Metrics) metrics: Metrics,
    // deployments (global DeploymentsModule): serves ReleaseService when the module is part of the app
    @Optional() @Inject(DeploymentService) deployments?: DeploymentService,
    @Inject(Db) db?: Db, @Inject(BudgetManager) budgets?: BudgetManager, @Inject(PgEventSink) sink?: PgEventSink, @Optional() @Inject(LOGGER) log?: pino.Logger,
    // graph impact of orchestrator approval packages (global ImpactModule)
    @Optional() @Inject(ImpactService) impact?: ImpactService,
  ) {
    // cost accounting: harness `usage.recorded` → event + budget charge in one transaction (harness-ops/usage.ts)
    const usage = db && budgets && sink ? new UsageAccrual({ db, events, budgets: new HarnessBudgetService({ budgets, requests: new PgBudgetRequestStore(db),
      resolver: new WorkScopeResolver(db, workflows, workItems), inbox, interventions, events: sink }) }) : undefined;
    this.server = new PlatformGrpcServer({ policy, evidence, workItems, workflows, specs, inbox, interventions, lifecycle, events, metrics, ...(cfg.MSN_GRPC_TOKEN ? { token: cfg.MSN_GRPC_TOKEN } : {}), ...(deployments ? { deployments } : {}), ...(usage ? { usage } : {}),
      reviewReadiness, resultPullRequests, reviewWaitMs: cfg.MSN_GATES_REVIEW_WAIT_MS, ...(impact ? { impact } : {}), ...(log ? { logger: { warn: (m: string, d?: Record<string, unknown>) => log.warn(d ?? {}, m) } } : {}) }, cfg.MSN_PROTO_DIR);
  }
  onModuleInit() { /* protos are loaded on start */ }
  async onApplicationBootstrap() { await this.server.start(this.cfg.MSN_PLATFORM_GRPC_HOST, this.cfg.MSN_PLATFORM_GRPC_PORT); }
  async onApplicationShutdown() { await this.server.stop(this.cfg.MSN_SHUTDOWN_DRAIN_MS); }
}
@Module({ imports: [LifecycleModule], providers: [GrpcHost], exports: [GrpcHost] })
export class GrpcModule {}

// ------------------------------------------------------------------ api facade (REST controllers + tRPC live in api.module.ts)
@Module({
  imports: [LifecycleModule, KpiModule],
  providers: [{
    provide: ApiFacade, inject: [ProjectService, WorkItemService, SpecService, WorkflowService, EvidenceService, InboxService, PolicyService, KpiService, AuditService, LifecycleService, PgEventStore, Db, FindingsService, BacklogService, DecompositionService],
    // workspace conversations (0065) need only the database
    useFactory: (projects: ProjectService, workItems: WorkItemService, specs: SpecService, workflows: WorkflowService, evidence: EvidenceService, inbox: InboxService, policy: PolicyService,
      kpi: KpiService, audit: AuditService, lifecycle: LifecycleService, events: PgEventStore, db: Db, findings: FindingsService, backlog: BacklogService, decompositions: DecompositionService) =>
      new ApiFacade({ projects, workItems, specs, workflows, evidence, inbox, policy, kpi, audit, lifecycle, events, idempotency: new PgRequestIdempotencyStore(db), findings, backlog, decompositions, chats: new ChatThreadService(db) }),
  }],
  exports: [ApiFacade],
})
export class FacadeModule {}
