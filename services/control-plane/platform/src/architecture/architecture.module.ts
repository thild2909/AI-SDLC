/**
 * Nest wiring of the Architecture & Diagrams module: service, AI client (ARCHITECTURE_AI token, overridable in tests),
 * REST controller (/v1/architecture/...), registration for the tRPC sub-router and the in-process `approval.decided` hook.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Module, Param, Patch, Post, Put, Query, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import type pino from 'pino';
import { z } from 'zod';
import { ApiFacade, type Caller } from '../api/facade.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import type { PlatformConfig } from '../config/config.js';
import { Db } from '../db/db.js';
import { PgEventSink } from '../events/sink.js';
import { ImpactService } from '../impact/impact.service.js';
import { InboxService } from '../inbox/inbox.service.js';
import { FacadeModule, LifecycleModule } from '../modules.js';
import { LOGGER, MEMORY_SOURCES, PLATFORM_CONFIG } from '../tokens.js';
import type { SourceChangeNotifier } from '../clients/memory-sources.client.js';
import { GrpcArchitectureAiClient, type ArchitectureAi } from './ai.client.js';
import { ArchitectureService } from './architecture.service.js';
import * as M from './model.js';
import { registerArchitecture } from './registry.js';

export const ARCHITECTURE_AI = Symbol('ARCHITECTURE_AI');
const WRITE = ['member', 'lead', 'approver', 'admin'];
const APPROVE = ['lead', 'approver', 'admin'];
const Id = z.string().min(1).max(200);

@Controller('v1/architecture')
export class ArchitectureController {
  constructor(@Inject(ArchitectureService) private readonly s: ArchitectureService) {}

  // documents
  @Get('documents') list(@CallerCtx() c: Caller, @Query() q: Record<string, string>) { return this.s.listDocuments(c, parse(M.ListDocumentsInput, { projectId: q.projectId, includeArchived: q.includeArchived === 'true' })); }
  @Post('documents') @HttpCode(201) @Roles(...WRITE) create(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.createDocument(c, parse(M.CreateDocumentInput, b)); }
  @Get('documents/:id') get(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: Record<string, string>) {
    return this.s.getDocument(c, parse(Id, id), q.version ? parse(z.coerce.number().int().positive(), q.version) : undefined);
  }
  @Patch('documents/:id') @Roles(...WRITE) update(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.s.updateDocument(c, parse(Id, id), parse(M.UpdateDocumentInput, b)); }
  @Get('documents/:id/versions') versions(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.listVersions(c, parse(Id, id)); }
  @Post('documents/:id/versions') @HttpCode(201) @Roles(...WRITE) save(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.s.saveVersion(c, parse(Id, id), parse(M.SaveVersionInput, b)); }
  @Get('documents/:id/versions/:v') version(@CallerCtx() c: Caller, @Param('id') id: string, @Param('v') v: string) { return this.s.getDocument(c, parse(Id, id), parse(z.coerce.number().int().positive(), v)); }
  /** GET /v1/architecture/documents/{id}/diff?from=1&to=2 — server-side diff (nodes/edges added, removed, changed). */
  @Get('documents/:id/diff') diff(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) { const d = parse(M.DiffQuery, q); return this.s.diff(c, parse(Id, id), d.from, d.to); }

  // ADRs
  @Get('adrs') adrs(@CallerCtx() c: Caller, @Query() q: Record<string, string>) { return this.s.listAdrs(c, parse(M.ListAdrsInput, q)); }
  @Post('adrs') @HttpCode(201) @Roles(...WRITE) createAdr(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.createAdr(c, parse(M.CreateAdrInput, b)); }
  @Get('adrs/:id') adr(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.getAdr(c, parse(Id, id)); }
  @Put('adrs/:id') @Roles(...WRITE) updateAdr(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.s.updateAdr(c, parse(Id, id), parse(M.UpdateAdrInput, b)); }
  /** POST /v1/architecture/adrs/{id}:request-acceptance | :deprecate (lead/approver/admin). */
  @Post('adrs/:id') @Roles(...APPROVE) adrAction(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    const reason = parse(z.object({ reason: z.string().max(2000).optional() }), b).reason;
    if (action === 'request-acceptance') return this.s.transitionAdr(c, id, { action: 'request_acceptance', ...(reason ? { reason } : {}) });
    if (action === 'deprecate') return this.s.transitionAdr(c, id, { action: 'deprecate', ...(reason ? { reason } : {}) });
    return noRoute('POST', `/v1/architecture/adrs/${raw}`);
  }
  @Post('adrs/:id/work-items') @HttpCode(201) @Roles(...WRITE) link(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.s.linkAdrWorkItem(c, parse(Id, id), parse(M.AdrLinkInput, b).workItemId, true); }
  @Delete('adrs/:id/work-items/:wi') @Roles(...WRITE) unlink(@CallerCtx() c: Caller, @Param('id') id: string, @Param('wi') wi: string) { return this.s.linkAdrWorkItem(c, parse(Id, id), parse(Id, wi), false); }

  // component → code links
  @Get('links') links(@CallerCtx() c: Caller, @Query() q: Record<string, string>) { return this.s.listLinks(c, parse(M.ListLinksInput, q)); }
  @Put('links') @Roles(...WRITE) upsertLink(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.upsertLink(c, parse(M.ComponentLinkInput, b)); }
  @Delete('links/:id') @Roles(...WRITE) deleteLink(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.deleteLink(c, parse(Id, id)); }

  // Architect Agent
  @Post('generate') @Roles(...WRITE) generate(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.generateFromRepo(c, parse(M.GenerateFromRepoInput, b)); }
  @Post('draft') @Roles(...WRITE) draft(@CallerCtx() c: Caller, @Body() b: unknown) { return this.s.draftFromWorkItem(c, parse(M.DraftFromWorkItemInput, b)); }
  @Get('work-items/:id') forWorkItem(@CallerCtx() c: Caller, @Param('id') id: string) { return this.s.forWorkItem(c, parse(Id, id)); }
}

@Injectable()
export class ArchitectureHooks implements OnModuleInit, OnApplicationShutdown {
  private unsubscribe?: () => void;
  constructor(@Inject(ArchitectureService) private readonly s: ArchitectureService, @Inject(ApiFacade) private readonly facade: ApiFacade, @Inject(PgEventSink) private readonly sink: PgEventSink,
    @Inject(ARCHITECTURE_AI) private readonly ai: ArchitectureAi) {}
  onModuleInit() {
    registerArchitecture(this.facade, this.s);
    this.unsubscribe = this.sink.subscribe((e) => this.s.onEvent(e));
  }
  onApplicationShutdown() { this.unsubscribe?.(); this.s.stop(); this.ai.close?.(); }
}

@Module({
  imports: [LifecycleModule, FacadeModule],
  controllers: [ArchitectureController],
  providers: [
    { provide: ARCHITECTURE_AI, inject: [PLATFORM_CONFIG], useFactory: (c: PlatformConfig): ArchitectureAi => new GrpcArchitectureAiClient(c.MSN_PROTO_DIR, c.MSN_ARCH_AI_ADDR, c.MSN_ARCH_AI_DEADLINE_MS) },
    {
      provide: ArchitectureService, inject: [Db, PgEventSink, InboxService, ARCHITECTURE_AI, LOGGER, { token: ImpactService, optional: true }, { token: MEMORY_SOURCES, optional: true }],
      useFactory: (db: Db, events: PgEventSink, inbox: InboxService, ai: ArchitectureAi, log: pino.Logger, impact?: ImpactService, sources?: SourceChangeNotifier) =>
        new ArchitectureService({ db, events, inbox, ai, logger: log, ...(impact ? { impact } : {}), ...(sources ? { sources } : {}) }),
    },
    ArchitectureHooks,
  ],
  exports: [ArchitectureService, ARCHITECTURE_AI],
})
export class ArchitectureModule {}
