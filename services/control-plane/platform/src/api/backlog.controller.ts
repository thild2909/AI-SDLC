/**
 * REST /v1 for the product backlog (0037): work item backlog updates, requirement dependencies, the backlog tree and
 * requirement attachments, Product Agent decompositions (0041; `POST /v1/work-items/{id}:decompose` lives on the work
 * items controller). Same RBAC as work items: viewers read; member / lead / approver / admin write.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import * as S from './schemas.js';
import { ApiFacade, type Caller } from './facade.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from './http.js';

const WRITE = ['member', 'lead', 'approver', 'admin'];

@Controller('v1')
export class BacklogController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}

  /** PATCH /v1/work-items/{id} — parent, priority, value score, dependencies, title / description. */
  @Patch('work-items/:id') @Roles(...WRITE) update(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.updateWorkItem(c, parse(S.Id, id), parse(S.UpdateWorkItemInput, b)); }
  /** GET /v1/backlog?projectId=… | ?rootId=… — backlog tree (children by priority, container rollups, dependencies). */
  @Get('backlog') tree(@CallerCtx() c: Caller, @Query() q: unknown) { return this.f.backlogTree(c, parse(S.BacklogTreeQuery, q)); }

  @Get('work-items/:id/dependencies') deps(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.dependencies(c, parse(S.Id, id)); }
  @Put('work-items/:id/dependencies') @Roles(...WRITE) setDeps(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.setDependencies(c, parse(S.Id, id), parse(S.SetDependenciesInput, b).dependsOn); }

  @Get('work-items/:id/attachments') attachments(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.listAttachments(c, parse(S.Id, id)); }
  /** POST /v1/work-items/{id}/attachments — JSON {filename, contentType, contentBase64, sourceKind?}. */
  @Post('work-items/:id/attachments') @HttpCode(201) @Roles(...WRITE) upload(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.uploadAttachment(c, parse(S.Id, id), parse(S.AttachmentUploadInput, b)); }
  @Get('attachments/:id') attachment(@CallerCtx() c: Caller, @Param('id') raw: string) { const { id, action } = splitAction(raw); if (action) noRoute('GET', `/v1/attachments/${raw}`); return this.f.attachment(c, parse(S.Id, id)); }
  @Get('attachments/:id/content') content(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.attachmentContent(c, parse(S.Id, id)); }
  /** Product Agent decomposition proposals of an epic / feature (newest first). */
  @Get('work-items/:id/decompositions') decompositions(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.listDecompositions(c, parse(S.Id, id)); }
  @Get('work-items/:id/decompositions/:pid') decomposition(@CallerCtx() c: Caller, @Param('id') id: string, @Param('pid') raw: string) {
    const { id: pid, action } = splitAction(raw); if (action) noRoute('GET', `/v1/work-items/${id}/decompositions/${raw}`);
    return this.f.getDecomposition(c, parse(S.Id, id), parse(S.Id, pid));
  }
  /** `:accept` {items, edits?, start?} creates the selected children · `:dismiss` closes the proposal without creating anything. */
  @Post('work-items/:id/decompositions/:pid') @HttpCode(200) @Roles(...WRITE) decide(@CallerCtx() c: Caller, @Param('id') id: string, @Param('pid') raw: string, @Body() b: unknown) {
    const { id: pid, action } = splitAction(raw);
    if (action === 'accept') return this.f.acceptDecomposition(c, parse(S.Id, id), parse(S.Id, pid), parse(S.AcceptDecompositionInput, b));
    if (action === 'dismiss') return this.f.dismissDecomposition(c, parse(S.Id, id), parse(S.Id, pid));
    return noRoute('POST', `/v1/work-items/${id}/decompositions/${raw}`);
  }
  @Delete('attachments/:id') @Roles(...WRITE) remove(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.removeAttachment(c, parse(S.Id, id)); }
}
