/**
 * REST /v1 for SDLC deliverables (problem+json errors):
 *   GET /v1/work-items/{id}/deliverables          the 7 steps × 32 deliverables of a work item (rendered)
 *   GET /v1/deliverables/summary?workItemIds=a,b  per work item: title, status, per-step ready/total (max 20 ids)
 */
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import type { Caller } from '../api/facade.js';
import { CallerCtx, parse } from '../api/http.js';
import { DeliverableWorkItemId, DeliverablesApi, SummaryInput } from './api.js';

@Controller('v1')
export class DeliverablesController {
  constructor(@Inject(DeliverablesApi) private readonly api: DeliverablesApi) {}
  @Get('work-items/:id/deliverables') forWorkItem(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.forWorkItem(c, parse(DeliverableWorkItemId, id)); }
  @Get('deliverables/summary') summary(@CallerCtx() c: Caller, @Query('workItemIds') ids: string | undefined) {
    return this.api.summary(c, parse(SummaryInput, { workItemIds: String(ids ?? '').split(',').map((s) => s.trim()).filter(Boolean) }).workItemIds);
  }
}

export const DELIVERABLES_CONTROLLERS = [DeliverablesController];
