/**
 * Nest wiring of the monitoring module (SDLC stage 8): REST controllers, the tRPC API binding and the health poll loop.
 * Bugs are filed through LifecycleService.intake; rollbacks go through DeploymentService.requestRollback (global module).
 */
import { Inject, Injectable, Module, type OnApplicationBootstrap, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade } from '../api/facade.js';
import type { IntelligenceAi } from '../clients/intelligence.client.js';
import type { Clock } from '../common/util.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { DeploymentService } from '../deployments/deployments.service.js';
import { PgEventSink } from '../events/sink.js';
import { LifecycleService } from '../lifecycle/lifecycle.service.js';
import { FacadeModule, LifecycleModule, PolicyModule } from '../modules.js';
import { InboxService } from '../inbox/inbox.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { CLOCK, INTELLIGENCE_AI, LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { WorkItemService } from '../work/work-items.service.js';
import { AutoRemediationLoop, HealthPollLoop } from '../workers.js';
import { MonitoringApi, bindMonitoringApi } from './api.js';
import { MONITORING_CONTROLLERS } from './controller.js';
import { PgDeployFacts } from './facts.js';
import { MonitoringService } from './monitoring.service.js';
import { AutoRemediationService, PgRemediationFacts, PgRemediationStore } from './remediation.js';
import { PgMonitoringStore } from './store.js';

@Injectable()
class MonitoringHost implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly loop: HealthPollLoop;
  private readonly remediationLoop: AutoRemediationLoop;
  constructor(@Inject(MonitoringApi) private readonly api: MonitoringApi, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(MonitoringService) svc: MonitoringService,
    @Inject(AutoRemediationService) remediation: AutoRemediationService, @Inject(PLATFORM_CONFIG) cfg: PlatformConfig, @Inject(LOGGER) log: pino.Logger) {
    this.loop = new HealthPollLoop(() => svc.pollAllTenants(), cfg.MSN_ENV === 'test' ? 0 : cfg.MSN_MONITORING_POLL_INTERVAL_MS, log);
    this.remediationLoop = new AutoRemediationLoop(() => remediation.sweepAll(), cfg.MSN_ENV === 'test' ? 0 : cfg.MSN_AUTO_REMEDIATION_INTERVAL_MS, log);
  }
  onModuleInit() { bindMonitoringApi(this.facade, this.api); }
  onApplicationBootstrap() { this.loop.start(); this.remediationLoop.start(); }
  async onApplicationShutdown() { await this.loop.stop(); await this.remediationLoop.stop(); }
}

@Module({
  imports: [LifecycleModule, FacadeModule, PolicyModule],
  controllers: MONITORING_CONTROLLERS,
  providers: [
    {
      provide: MonitoringService,
      inject: [Db, PgEventSink, LifecycleService, WorkItemService, DeploymentService, CLOCK, PLATFORM_CONFIG, LOGGER, INTELLIGENCE_AI],
      useFactory: (db: Db, events: PgEventSink, lifecycle: LifecycleService, workItems: WorkItemService, deployments: DeploymentService, clock: Clock, cfg: PlatformConfig, log: pino.Logger, ai: IntelligenceAi | null) => new MonitoringService({
        store: new PgMonitoringStore(db), facts: new PgDeployFacts(db), events, clock,
        fileBug: async (tenantId, by, input) => ({ workItemId: (await lifecycle.intake(tenantId, by, input)).workItem.workItemId }),
        workItemExists: async (tenantId, id) => { try { await workItems.get(tenantId, id); return true; } catch { return false; } },
        rollback: async (tenantId, by, input) => { const r = await deployments.requestRollback(tenantId, by, input); return { workflowId: r.workflowId, deploymentId: r.deploymentId }; },
        probeTimeoutMs: cfg.MSN_MONITORING_PROBE_TIMEOUT_MS, rcaWindowHours: cfg.MSN_MONITORING_RCA_WINDOW_HOURS, consoleUrl: cfg.MSN_MONITORING_CONSOLE_URL,
        // Monitoring Agent (AI RCA hypotheses): best effort after the deterministic RCA; disabled with an empty address / in tests
        ...(ai && cfg.MSN_ENV !== 'test' ? { ai, aiTimeoutMs: cfg.MSN_MONITORING_AI_DEADLINE_MS + 5000 } : {}),
        logger: { warn: (m, d) => log.warn(d ?? {}, m) },
      }),
    },
    {
      // autonomous incident recovery: gated auto-rollback through the PDP (AutoRemediationPolicy) + verification / escalation
      provide: AutoRemediationService,
      inject: [Db, PgEventSink, InboxService, PolicyService, MonitoringService, CLOCK, PLATFORM_CONFIG, LOGGER],
      useFactory: (db: Db, events: PgEventSink, inbox: InboxService, policy: PolicyService, monitoring: MonitoringService, clock: Clock, cfg: PlatformConfig, log: pino.Logger) => new AutoRemediationService({
        store: new PgRemediationStore(), incidents: new PgMonitoringStore(db), facts: new PgRemediationFacts(db), events, inbox, clock, consoleUrl: cfg.MSN_MONITORING_CONSOLE_URL,
        pdp: (req) => policy.evaluate(req),
        rollback: (tenantId, by, incidentId, reason) => monitoring.rollback(tenantId, by, incidentId, reason),
        logger: { warn: (m, d) => log.warn(d ?? {}, m), info: (m, d) => log.info(d ?? {}, m) },
      }),
    },
    { provide: MonitoringApi, inject: [MonitoringService, AutoRemediationService], useFactory: (s: MonitoringService, r: AutoRemediationService) => new MonitoringApi(s, r) },
    MonitoringHost,
  ],
  exports: [MonitoringService, MonitoringApi, AutoRemediationService],
})
export class MonitoringModule {}
