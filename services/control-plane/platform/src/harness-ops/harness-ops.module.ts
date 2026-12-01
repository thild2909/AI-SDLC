/**
 * Nest wiring of the Harness operations module (console "Harness"): harness-runner client (HARNESS_OPS_CLIENT,
 * overridable in tests), StreamEvents bridge, budget control, REST controller (/v1/harness/...), SSE live stream,
 * registration for the tRPC sub-router and the in-process `approval.decided` hook that applies approved budget raises.
 *
 * RBAC: every authenticated user (viewer+) reads; operator actions and budget changes need lead|admin; raising a budget
 * above the risk-tier default additionally needs an approver's Inbox decision.
 */
import { Body, Controller, Get, Inject, Injectable, Module, Param, Post, Put, Query, Res, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { ApiFacade, type Caller } from '../api/facade.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PgEventSink } from '../events/sink.js';
import { InboxService } from '../inbox/inbox.service.js';
import { InterventionLogger } from '../inbox/interventions.js';
import { FacadeModule, LifecycleModule } from '../modules.js';
import { PolicyService } from '../policy/policy.service.js';
import { LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import { BudgetManager } from '../work/budget.js';
import { WorkItemService } from '../work/work-items.service.js';
import { WorkflowService } from '../work/workflows.service.js';
import { BUDGET_ACTION, HarnessBudgetService, PgBudgetRequestStore } from './budgets.js';
import { HarnessEventBridge } from './event-bridge.js';
import { GrpcHarnessOpsClient, type HarnessOpsClient } from './harness.client.js';
import { HarnessOpsService, WorkScopeResolver } from './harness-ops.service.js';
import * as M from './model.js';
import { registerHarnessOps } from './registry.js';

export const HARNESS_OPS_CLIENT = Symbol('HARNESS_OPS_CLIENT');
export const OPERATOR_ROLES = ['lead', 'admin'] as const;

interface RawReply { hijack?: () => void; raw: { writeHead(s: number, h: Record<string, string>): void; write(c: string): boolean; end(): void; on(ev: 'close', fn: () => void): void } }

@Controller('v1/harness')
export class HarnessOpsController {
  constructor(@Inject(HarnessOpsService) private readonly s: HarnessOpsService) {}

  @Get('sessions') list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.s.listSessions(c, parse(M.ListSessionsQuery, q)); }
  @Get('sessions/:id') get(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action) noRoute('GET', `/v1/harness/sessions/${raw}`);
    return this.s.session(c, parse(M.SessionId, id));
  }
  @Get('sessions/:id/checkpoints') checkpoints(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.checkpoints(c, parse(M.SessionId, id)); }
  /** Polling form of the live stream: `after` = last seen cursor. */
  @Get('sessions/:id/events') events(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) { return this.s.events(c, parse(M.SessionId, id), parse(M.EventsQuery, q).after); }
  /** Server-sent events: `event: harness` with the bridged event as data, `id` = cursor (Last-Event-ID resumes). */
  @Get('sessions/:id/stream') async stream(@CallerCtx() c: Caller, @Param('id') rawId: string, @Query() q: unknown, @Res() reply: RawReply) {
    const id = parse(M.SessionId, rawId);
    await this.s.assertSession(c, id);
    let after = parse(M.EventsQuery, q).after;
    reply.hijack?.();
    const out = reply.raw;
    out.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const flush = () => {
      const r = this.s.pollVerified(c, id, after);
      for (const e of r.items) out.write(`id: ${e.cursor}\nevent: harness\ndata: ${JSON.stringify(e)}\n\n`);
      if (r.items.length) after = r.items[r.items.length - 1]!.cursor;
      if (r.error) out.write(`event: stream-error\ndata: ${JSON.stringify({ message: r.error })}\n\n`);
    };
    const unsubscribe = this.s.subscribe(c, id, flush);
    const ping = setInterval(() => out.write(': ping\n\n'), 15_000);
    out.on('close', () => { clearInterval(ping); unsubscribe(); });
    flush();
  }
  /** POST /v1/harness/sessions/{id}:steer | :pause | :resume | :cancel | :resume-from-checkpoint (lead/admin). */
  @Post('sessions/:id') @Roles(...OPERATOR_ROLES) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id: rawId, action } = splitAction(raw);
    const id = parse(M.SessionId, rawId);
    switch (action) {
      case 'steer': return this.s.steer(c, id, parse(M.SteerInput, b));
      case 'pause': return this.s.pause(c, id, parse(M.PauseInput, b));
      case 'resume': { const i = parse(M.ResumeInput, b); return this.s.resume(c, id, { reason: i.reason, reasonCode: i.reasonCode, ...(i.checkpointId ? { checkpointId: i.checkpointId } : {}) }); }
      case 'cancel': return this.s.cancel(c, id, parse(M.CancelInput, b));
      case 'resume-from-checkpoint': return this.s.resumeFromCheckpoint(c, id, parse(M.ResumeFromCheckpointInput, b));
    }
    return noRoute('POST', `/v1/harness/sessions/${raw}`);
  }
  @Get('runner') runner(@CallerCtx() c: Caller) { return this.s.runnerHealth(c); }
  @Get('policies/matrix') matrix(@CallerCtx() c: Caller) { return this.s.policyMatrix(c); }
  @Get('approval-points') approvalPoints(@CallerCtx() c: Caller) { return this.s.approvalPoints(c); }
  @Get('budgets') budgets(@CallerCtx() c: Caller) { return this.s.budgets(c); }
  @Get('budgets/:kind/:id') budget(@CallerCtx() c: Caller, @Param('kind') kind: string, @Param('id') id: string) { return this.s.budget(c, parse(M.BudgetScopeQuery, { kind, id })); }
  @Put('budgets/:kind/:id') @Roles(...OPERATOR_ROLES) setBudget(@CallerCtx() c: Caller, @Param('kind') kind: string, @Param('id') id: string, @Body() b: unknown) {
    const body = (b && typeof b === 'object' ? b : {}) as Record<string, unknown>;
    return this.s.setBudget(c, parse(M.SetBudgetInput, { ...body, scope: { kind, id } }));
  }
}

@Injectable()
export class HarnessOpsHooks implements OnModuleInit, OnApplicationShutdown {
  private unsubscribe?: () => void;
  constructor(@Inject(HarnessOpsService) private readonly s: HarnessOpsService, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(PgEventSink) private readonly sink: PgEventSink,
    @Inject(HarnessEventBridge) private readonly bridge: HarnessEventBridge, @Inject(HarnessBudgetService) private readonly budgets: HarnessBudgetService,
    @Inject(HARNESS_OPS_CLIENT) private readonly client: HarnessOpsClient, @Inject(LOGGER) private readonly log: pino.Logger) {}
  onModuleInit() {
    registerHarnessOps(this.facade, this.s);
    this.bridge.start();
    // apply an approved budget raise right after the decision (the event fires before commit: re-read shortly after)
    this.unsubscribe = this.sink.subscribe((e) => {
      const p = e.payload as { action?: unknown };
      if (e.eventType !== 'approval.decided' || p?.action !== BUDGET_ACTION) return;
      const t = setTimeout(() => { this.budgets.reconcile(e.tenantId).catch((err) => this.log.warn({ err: String(err) }, 'budget reconcile failed')); }, 100);
      t.unref?.();
    });
  }
  onApplicationShutdown() { this.unsubscribe?.(); this.bridge.stop(); this.client.close?.(); }
}

@Module({
  imports: [LifecycleModule, FacadeModule],
  controllers: [HarnessOpsController],
  providers: [
    { provide: HARNESS_OPS_CLIENT, inject: [PLATFORM_CONFIG], useFactory: (c: PlatformConfig): HarnessOpsClient => new GrpcHarnessOpsClient(c.MSN_PROTO_DIR, c.MSN_HARNESS_ADDR, c.MSN_HARNESS_DEADLINE_MS) },
    { provide: HarnessEventBridge, inject: [HARNESS_OPS_CLIENT], useFactory: (client: HarnessOpsClient) => new HarnessEventBridge(client) },
    {
      provide: HarnessBudgetService, inject: [Db, BudgetManager, InboxService, InterventionLogger, PgEventSink, WorkflowService, WorkItemService],
      useFactory: (db: Db, budgets: BudgetManager, inbox: InboxService, interventions: InterventionLogger, events: PgEventSink, workflows: WorkflowService, workItems: WorkItemService) =>
        new HarnessBudgetService({ budgets, requests: new PgBudgetRequestStore(db), resolver: new WorkScopeResolver(db, workflows, workItems), inbox, interventions, events }),
    },
    {
      provide: HarnessOpsService, inject: [HARNESS_OPS_CLIENT, HarnessEventBridge, HarnessBudgetService, InterventionLogger, PgEventSink, PolicyService, WorkflowService],
      useFactory: (client: HarnessOpsClient, bridge: HarnessEventBridge, budgets: HarnessBudgetService, interventions: InterventionLogger, events: PgEventSink, policy: PolicyService, workflows: WorkflowService) =>
        new HarnessOpsService({ client, bridge, budgets, interventions, events, policy, workflows }),
    },
    HarnessOpsHooks,
  ],
  exports: [HarnessOpsService, HARNESS_OPS_CLIENT, HarnessBudgetService],
})
export class HarnessOpsModule {}
