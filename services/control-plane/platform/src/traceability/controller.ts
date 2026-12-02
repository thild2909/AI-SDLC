/**
 * REST /v1 for traceability (problem+json errors):
 *   GET  /v1/traceability/{workItemId|projectId}   end-to-end chain (requirements → … → feedback) with gaps
 *   POST /v1/traceability/sync                      project the tenant's pending domain events now (lead/admin)
 *   GET  /v1/work-items/{id}/requirements           typed BR/FR/NFR requirements of the story's spec (?allVersions=true)
 *   GET  /v1/work-items/{id}/impact                 change impact (Knowledge Graph dependents; basis graph | heuristic)
 *   GET  /v1/work-items/{id}/design-code            design → code_change → module / component links
 */
import { Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import type { Caller } from '../api/facade.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import { RequirementsQuery, TraceabilityApi, TraceId } from './api.js';

@Controller('v1')
export class TraceabilityController {
  constructor(@Inject(TraceabilityApi) private readonly api: TraceabilityApi) {}
  @Get('traceability/:id') trace(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action) noRoute('GET', `/v1/traceability/${raw}`);
    return this.api.trace(c, parse(TraceId, id));
  }
  @Post('traceability/sync') @HttpCode(200) @Roles('lead', 'admin') sync(@CallerCtx() c: Caller) { return this.api.sync(c); }
  @Get('work-items/:id/impact') impact(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.impact(c, parse(TraceId, id)); }
  @Get('work-items/:id/design-code') designCode(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.designCode(c, parse(TraceId, id)); }
  @Get('work-items/:id/requirements') requirements(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) {
    return this.api.requirements(c, parse(TraceId, id), parse(RequirementsQuery, q).allVersions);
  }
}

export const TRACEABILITY_CONTROLLERS = [TraceabilityController];
