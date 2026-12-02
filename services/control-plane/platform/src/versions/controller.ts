/**
 * REST /v1 for artifact versions (problem+json errors):
 *   GET  /v1/work-items/{id}/design-versions   content-hashed design versions + supersedes chains of a work item
 *   GET  /v1/releases/{id}/baselines           release baselines (spec + arch + design + release versions), with integrity check
 *   POST /v1/releases/{id}/baselines           capture the baseline of the release's current revision now (idempotent)
 *   POST /v1/design-versions/sync              version the tenant's pending design evidence now (lead/admin)
 */
import { Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import type { Caller } from '../api/facade.js';
import { CallerCtx, parse, Roles } from '../api/http.js';
import { VersionId, VersionsApi } from './api.js';

@Controller('v1')
export class VersionsController {
  constructor(@Inject(VersionsApi) private readonly api: VersionsApi) {}
  @Get('work-items/:id/design-versions') designVersions(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.designVersions(c, parse(VersionId, id)); }
  @Get('releases/:id/baselines') baselines(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.baselines(c, parse(VersionId, id)); }
  @Post('releases/:id/baselines') @HttpCode(200) @Roles('approver', 'lead', 'admin') capture(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.captureBaseline(c, parse(VersionId, id)); }
  @Post('design-versions/sync') @HttpCode(200) @Roles('lead', 'admin') sync(@CallerCtx() c: Caller) { return this.api.syncDesigns(c); }
}

export const VERSIONS_CONTROLLERS = [VersionsController];
