/**
 * REST /v1 for deployments (problem+json errors, `{items, nextCursor}` collections, `{id}:action` custom methods).
 *  environments: GET/POST /v1/environments, GET/PUT /v1/environments/{id}, POST /v1/environments/{id}:archive
 *  releases:     GET/POST /v1/releases, GET/PUT /v1/releases/{id}, POST /v1/releases/{id}:submit|:cancel|:approve|:rollback
 *  deployments:  GET /v1/deployments, GET /v1/deployments/{id}, GET /v1/deployments/{id}/logs?after=
 *  misc:         GET /v1/deploy/board?projectId=, GET /v1/deploy/candidates?projectId=, GET /v1/deploy/target-schemas,
 *                GET /v1/deploy/cost-policy?projectId=, PUT /v1/deploy/cost-policy (lead/admin)
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { PlatformError } from '../common/errors.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import { DeploymentsApi } from './api.js';
import * as T from './types.js';

const WRITE = ['member', 'lead', 'approver', 'admin'];
const ADMIN = ['lead', 'admin'];
const APPROVE = ['approver', 'lead', 'admin'];
const IdParam = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

@Controller('v1/environments')
export class EnvironmentsController {
  constructor(@Inject(DeploymentsApi) private readonly api: DeploymentsApi) {}
  @Get() list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listEnvironments(c, parse(T.ProjectQuery, q)); }
  @Post() @HttpCode(201) @Roles(...ADMIN) create(@CallerCtx() c: Caller, @Body() b: unknown) { return this.api.createEnvironment(c, parse(T.CreateEnvironmentInput, b)); }
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') raw: string) { const { id, action } = splitAction(raw); if (action) noRoute('GET', raw); return this.api.getEnvironment(c, parse(IdParam, id)); }
  @Put(':id') @Roles(...ADMIN) update(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.api.updateEnvironment(c, parse(T.UpdateEnvironmentInput, { ...(b as object), id })); }
  @Post(':id') @HttpCode(200) @Roles(...ADMIN) action(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action === 'archive') return this.api.archiveEnvironment(c, parse(IdParam, id));
    return noRoute('POST', `/v1/environments/${raw}`);
  }
}

@Controller('v1/releases')
export class ReleasesController {
  constructor(@Inject(DeploymentsApi) private readonly api: DeploymentsApi) {}
  @Get() list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listReleases(c, parse(T.ListReleasesQuery, q)); }
  @Post() @HttpCode(201) @Roles(...WRITE) create(@CallerCtx() c: Caller, @Body() b: unknown) { return this.api.createRelease(c, parse(T.CreateReleaseInput, b)); }
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') raw: string) { const { id, action } = splitAction(raw); if (action) noRoute('GET', raw); return this.api.getRelease(c, parse(IdParam, id)); }
  @Put(':id') @Roles(...WRITE) update(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.api.updateRelease(c, parse(T.UpdateReleaseInput, { ...(b as object), id })); }
  @Post(':id') @HttpCode(200) @Roles(...WRITE) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    const body = { ...((b ?? {}) as object), id };
    if (action === 'submit') return this.api.submitRelease(c, parse(T.SubmitReleaseInput, body));
    if (action === 'cancel') return this.api.cancelRelease(c, parse(T.CancelReleaseInput, body));
    if (action === 'approve' || action === 'rollback') {
      if (!c.roles.some((r) => APPROVE.includes(r) || r === 'platform-admin')) return this.forbidden(action);
      return action === 'approve' ? this.api.decideRelease(c, parse(T.DecideReleaseInput, body)) : this.api.rollbackRelease(c, parse(T.RollbackReleaseInput, body));
    }
    return noRoute('POST', `/v1/releases/${raw}`);
  }
  private forbidden(action: string): never {
    throw new PlatformError('PERMISSION_DENIED', `requires role ${APPROVE.join('|')} to ${action}`, 'RBAC');
  }
}

@Controller('v1/deployments')
export class DeploymentsController {
  constructor(@Inject(DeploymentsApi) private readonly api: DeploymentsApi) {}
  @Get() list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listDeployments(c, parse(T.ListDeploymentsQuery, q)); }
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.getDeployment(c, parse(IdParam, id)); }
  @Get(':id/logs') logs(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) { return this.api.logs(c, parse(IdParam, id), parse(T.LogsQuery, q)); }
}

@Controller('v1/deploy')
export class DeployMiscController {
  constructor(@Inject(DeploymentsApi) private readonly api: DeploymentsApi) {}
  @Get('board') board(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.board(c, parse(T.ProjectQuery, q)); }
  @Get('candidates') candidates(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.candidates(c, parse(z.object({ projectId: IdParam }), q).projectId); }
  @Get('target-schemas') schemas(@CallerCtx() c: Caller) { return this.api.targetSchemas(c); }
  @Get('cost-policy') costPolicy(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.getCostPolicy(c, parse(z.object({ projectId: IdParam }), q).projectId); }
  @Put('cost-policy') @Roles(...ADMIN) setCostPolicy(@CallerCtx() c: Caller, @Body() b: unknown) { return this.api.setCostPolicy(c, parse(T.SetCostPolicyInput, b)); }
}

export const DEPLOYMENT_CONTROLLERS = [EnvironmentsController, ReleasesController, DeploymentsController, DeployMiscController];
