/**
 * Nest wiring of Context & Models: service, outbound clients (overridable tokens for tests), REST controller
 * (/v1/context-models/...), registration for the tRPC sub-router and the in-process `approval.decided` hook that applies
 * an approved production routing change.
 */
import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Param, Post, Put, Query, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { z } from 'zod';
import { ApiFacade, type Caller } from '../api/facade.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PgEventSink } from '../events/sink.js';
import { InboxService } from '../inbox/inbox.service.js';
import { FacadeModule, LifecycleModule } from '../modules.js';
import { LOGGER, PLATFORM_CONFIG } from '../tokens.js';
import {
  GrpcContextInspectionClient, GrpcToolCatalogClient, HttpModelGatewayAdmin, loadContextModelsConfig,
  type ContextInspectionAi, type ContextModelsConfig, type ModelGatewayAdmin, type ToolCatalog,
} from './clients.js';
import { ContextModelsService, loadDefaultTemplates } from './context-models.service.js';
import * as M from './model.js';
import { registerContextModels } from './registry.js';
import { PgUsageRepo, type UsageRepo } from './usage.js';

export const CM_CONFIG = Symbol('CM_CONFIG');
export const CM_AI = Symbol('CM_AI');
export const CM_GATEWAY = Symbol('CM_GATEWAY');
export const CM_TOOLS = Symbol('CM_TOOLS');
export const CM_USAGE = Symbol('CM_USAGE');
const LEAD = ['lead', 'admin'];
const MEMBER = ['member', 'lead', 'approver', 'admin'];
const Id = z.string().min(1).max(200);
const qInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

@Controller('v1/context-models')
export class ContextModelsController {
  constructor(@Inject(ContextModelsService) private readonly s: ContextModelsService) {}

  // templates
  @Get('templates') templates(@CallerCtx() c: Caller, @Query() q: Record<string, string>) { return this.s.listTemplates(c, parse(M.ListTemplatesInput, q.role ? { role: q.role } : {})); }
  @Get('templates/:id') template(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: Record<string, string>) {
    return this.s.getTemplate(c, parse(M.TemplateId, id), q.version ? parse(qInt(1, 1_000_000), q.version) : undefined);
  }
  @Post('templates/:id/versions') @HttpCode(201) @Roles(...LEAD) createVersion(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) {
    return this.s.createVersion(c, parse(M.CreateTemplateVersionInput, { ...(b as object), templateId: id }));
  }
  @Post('templates/:id/activate') @Roles(...LEAD) activate(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) {
    return this.s.activate(c, parse(M.ActivateTemplateInput, { ...(b as object), templateId: id }));
  }
  @Get('templates/:id/diff') diff(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: Record<string, string>) {
    const d = parse(M.DiffTemplatesInput, { templateId: id, from: Number(q.from), to: Number(q.to) });
    return this.s.diff(c, d.templateId, d.from, d.to);
  }

  // inspection
  @Get('manifests') manifests(@CallerCtx() c: Caller, @Query() q: Record<string, string>) {
    return this.s.listManifests(c, parse(M.ListManifestsInput, { ...(q.taskId ? { taskId: q.taskId } : {}), ...(q.runId ? { runId: q.runId } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.limit ? { limit: Number(q.limit) } : {}) }));
  }
  @Get('manifests/:id') manifest(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.getManifest(c, parse(Id, id)); }
  @Get('tasks') tasks(@CallerCtx() c: Caller) { return this.s.inspectableTasks(c); }
  @Post('preview') @Roles(...MEMBER) preview(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.preview(c, parse(M.PreviewInput, b)); }

  // models
  @Get('models') models(@CallerCtx() c: Caller) { return this.s.registry(c); }
  @Get('routing-changes') changes(@CallerCtx() c: Caller) { return this.s.listRoutingChanges(c); }
  @Post('routing/validate') @Roles('admin') validate(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.validateRouting(c, parse(z.object({ override: z.record(z.unknown()) }), b).override); }
  @Post('routing-changes') @HttpCode(201) @Roles('admin') request(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.requestRoutingChange(c, parse(M.RoutingChangeInput, b)); }
  /** POST /v1/context-models/routing-changes/{id}:apply | :cancel (admin). */
  @Post('routing-changes/:id') @Roles('admin') changeAction(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action === 'apply') return this.s.apply(c, id);
    if (action === 'cancel') return this.s.cancel(c, id);
    return noRoute('POST', `/v1/context-models/routing-changes/${raw}`);
  }

  // provider credentials (binding contract; secrets are write-only)
  @Get('providers') @Roles(...MEMBER) providers(@CallerCtx() c: Caller) { return this.s.listProviders(c); }
  /** PUT /v1/context-models/providers/{providerId} {kind, apiBase?, region?, enabled?, secret} (admin). */
  @Put('providers/:id') @Roles('admin') setCredential(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) {
    return this.s.setCredential(c, parse(M.SetCredentialInput, { ...(b as object), providerId: id }));
  }
  /** POST /v1/context-models/providers/{providerId}:clear | :test (admin). */
  @Post('providers/:id') @Roles('admin') providerAction(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    const ref = parse(M.ProviderRef, { providerId: id });
    if (action === 'clear') return this.s.clearCredential(c, ref);
    if (action === 'test') return this.s.testProvider(c, ref);
    return noRoute('POST', `/v1/context-models/providers/${raw}`);
  }

  // tools + usage
  @Get('tools') tools(@CallerCtx() c: Caller) { return this.s.tools(c); }
  @Get('usage') usage(@CallerCtx() c: Caller, @Query() q: Record<string, string>) {
    return this.s.usage(c, parse(M.UsageQuery, { ...(q.days ? { days: Number(q.days) } : {}), ...(q.projectId ? { projectId: q.projectId } : {}) }));
  }
}

@Injectable()
export class ContextModelsHooks implements OnModuleInit, OnApplicationShutdown {
  private unsubscribe?: () => void;
  constructor(@Inject(ContextModelsService) private readonly s: ContextModelsService, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(PgEventSink) private readonly sink: PgEventSink,
    @Inject(CM_AI) private readonly ai: ContextInspectionAi, @Inject(CM_TOOLS) private readonly tools: ToolCatalog) {}
  onModuleInit() {
    registerContextModels(this.facade, this.s);
    this.unsubscribe = this.sink.subscribe((e) => this.s.onEvent(e));
  }
  onApplicationShutdown() { this.unsubscribe?.(); this.s.stop(); this.ai.close?.(); this.tools.close?.(); }
}

@Module({
  imports: [LifecycleModule, FacadeModule],
  controllers: [ContextModelsController],
  providers: [
    { provide: CM_CONFIG, useFactory: () => loadContextModelsConfig() },
    { provide: CM_AI, inject: [PLATFORM_CONFIG, CM_CONFIG], useFactory: (p: PlatformConfig, c: ContextModelsConfig): ContextInspectionAi => new GrpcContextInspectionClient(p.MSN_PROTO_DIR, c.MSN_CONTEXT_AI_ADDR, c.MSN_CONTEXT_AI_DEADLINE_MS) },
    { provide: CM_GATEWAY, inject: [CM_CONFIG], useFactory: (c: ContextModelsConfig): ModelGatewayAdmin => new HttpModelGatewayAdmin(c.MSN_MODEL_GATEWAY_URL, c.gatewayToken, c.MSN_MODEL_GATEWAY_TIMEOUT_MS) },
    { provide: CM_TOOLS, inject: [PLATFORM_CONFIG, CM_CONFIG], useFactory: (p: PlatformConfig, c: ContextModelsConfig): ToolCatalog => new GrpcToolCatalogClient(p.MSN_PROTO_DIR, c.MSN_TOOL_GATEWAY_ADDR, c.MSN_TOOL_GATEWAY_DEADLINE_MS, undefined, p.MSN_TOOL_GATEWAY_GRPC_TOKEN) },
    { provide: CM_USAGE, inject: [Db], useFactory: (db: Db): UsageRepo => new PgUsageRepo(db) },
    {
      provide: ContextModelsService, inject: [Db, PgEventSink, InboxService, CM_AI, CM_GATEWAY, CM_TOOLS, CM_USAGE, CM_CONFIG, LOGGER],
      useFactory: (db: Db, events: PgEventSink, inbox: InboxService, ai: ContextInspectionAi, gateway: ModelGatewayAdmin, tools: ToolCatalog, usage: UsageRepo, c: ContextModelsConfig, log: pino.Logger) =>
        new ContextModelsService({ db, events, inbox, ai, gateway, tools, usage, defaults: loadDefaultTemplates(c.MSN_DATA_DIR), logger: log, credentialApprovals: c.MSN_ENV === 'prod' }),
    },
    ContextModelsHooks,
  ],
  exports: [ContextModelsService],
})
export class ContextModelsModule {}
