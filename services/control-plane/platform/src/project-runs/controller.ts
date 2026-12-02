/**
 * REST /v1 of project runs and autonomy ("Human as Requester", docs/modules/project-orchestrator.md):
 *   POST /v1/projects/{id}:run            {request, title?, mode, attachments?, budget?} → run view (201)
 *   GET  /v1/projects/{id}/run[?runId=]   run view: timeline, stories board, questions waiting for the requester, decision log, delivery
 *   GET  /v1/projects/{id}/runs           run history
 *   POST /v1/projects/{id}/run:cancel     {reason?}
 *   GET  /v1/projects/{id}/autonomy       · PUT {mode} (lead / admin)
 *   GET  /v1/projects/{id}/autonomy/decisions[?runId=&limit=]
 *   GET  /v1/autonomy/policy              the decision-class table
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';
import type { Caller } from '../api/facade.js';
import { CallerCtx, noRoute, parse, Roles, splitAction } from '../api/http.js';
import { ProjectRunsApi } from './api.js';
import * as T from './types.js';

const WRITE = ['member', 'lead', 'approver', 'admin'];

@Controller('v1/projects')
export class ProjectRunsController {
  constructor(@Inject(ProjectRunsApi) private readonly api: ProjectRunsApi) {}
  @Post(':id') @HttpCode(201) @Roles(...WRITE) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action === 'run') return this.api.start(c, parse(T.IdParam, id), parse(T.StartRunInput, b));
    return noRoute('POST', `/v1/projects/${raw}`);
  }
  @Get(':id/run') get(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) { return this.api.get(c, parse(T.IdParam, id), parse(T.RunQuery, q).runId); }
  @Get(':id/runs') list(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.list(c, parse(T.IdParam, id)); }
  @Post(':id/:sub') @HttpCode(200) @Roles(...WRITE) sub(@CallerCtx() c: Caller, @Param('id') id: string, @Param('sub') sub: string, @Body() b: unknown) {
    if (sub === 'run:cancel') return this.api.cancel(c, parse(T.IdParam, id), parse(T.CancelRunInput, b ?? {}).reason);
    return noRoute('POST', `/v1/projects/${id}/${sub}`);
  }
  @Get(':id/autonomy') autonomy(@CallerCtx() c: Caller, @Param('id') id: string) { return this.api.getAutonomy(c, parse(T.IdParam, id)); }
  @Put(':id/autonomy') @Roles('lead', 'admin') setAutonomy(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.api.setAutonomy(c, parse(T.IdParam, id), parse(T.SetAutonomyInput, b).mode); }
  @Get(':id/autonomy/decisions') decisions(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) { return this.api.decisions(c, parse(T.IdParam, id), parse(T.DecisionsQuery, q)); }
}

@Controller('v1/autonomy')
export class AutonomyPolicyController {
  constructor(@Inject(ProjectRunsApi) private readonly api: ProjectRunsApi) {}
  @Get('policy') policy() { return this.api.policy(); }
}

export const PROJECT_RUNS_CONTROLLERS = [ProjectRunsController, AutonomyPolicyController];
