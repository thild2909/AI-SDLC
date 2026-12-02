/**
 * REST /v1 (docs/08 §9). Custom methods use the `{id}:action` form; find-my-way captures `wi_1:cancel` as the
 * `:id` param, which `splitAction` decodes. All handlers are tenant-scoped through the authenticated caller.
 */
import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';
import * as S from './schemas.js';
import { ApiFacade, type Caller } from './facade.js';
import { AllowService, CallerCtx, noRoute, parse, Roles, splitAction } from './http.js';
import { BacklogController } from './backlog.controller.js';

const WRITE = ['member', 'lead', 'approver', 'admin'];

@Controller('v1/projects')
export class ProjectsController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Post() @HttpCode(201) @Roles('lead', 'admin') create(@CallerCtx() c: Caller, @Body() b: unknown) { return this.f.createProject(c, parse(S.CreateProjectInput, b)); }
  @Get() list(@CallerCtx() c: Caller) { return this.f.listProjects(c); }
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.getProject(c, parse(S.Id, id)); }
  @Get(':id/repositories') repos(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.listRepositories(c, parse(S.Id, id)); }
  @Post(':id/repositories') @HttpCode(201) @Roles('lead', 'admin') addRepo(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.addRepository(c, parse(S.Id, id), parse(S.AddRepositoryInput, b)); }
}

@Controller('v1/work-items')
export class WorkItemsController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  /** Idempotent with body `idempotencyKey` (or the `Idempotency-Key` header; the body wins). */
  @Post() @HttpCode(201) @Roles(...WRITE) create(@CallerCtx() c: Caller, @Body() b: unknown, @Headers('idempotency-key') key?: string) {
    const body = key && b && typeof b === 'object' && !Array.isArray(b) && (b as Record<string, unknown>).idempotencyKey === undefined ? { ...(b as Record<string, unknown>), idempotencyKey: key } : b;
    return this.f.createWorkItem(c, parse(S.CreateWorkItemInput, body));
  }
  @Get() list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.f.listWorkItems(c, parse(S.ListWorkItemsQuery, q)); }
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') raw: string) { const { id, action } = splitAction(raw); if (action) noRoute('GET', raw); return this.f.workItemDetail(c, id); }
  @Post(':id') @Roles(...WRITE) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action === 'cancel') return this.f.cancelWorkItem(c, id, parse(S.CancelInput, b).reason);
    if (action === 'start') return this.f.startWorkItem(c, id);
    if (action === 'rework') return this.f.reworkWorkItem(c, id, parse(S.ReworkInput, b).feedback);
    if (action === 'autopilot') return this.f.setAutopilot(c, id, parse(S.SetAutopilotInput, b).enabled);
    if (action === 'decompose') return this.f.decomposeWorkItem(c, id, parse(S.DecomposeInput, b ?? {}));
    return noRoute('POST', `/v1/work-items/${raw}`);
  }
  @Get(':id/questions') questions(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.listQuestions(c, id); }
  @Post(':id/spec') @HttpCode(201) @Roles(...WRITE) draftSpec(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.draftSpec(c, id, parse(S.DraftSpecInput, b)); }
  @Get(':id/plan') plan(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.planOfWorkItem(c, id); }
  @Get(':id/traceability') traceability(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.traceability(c, id); }
  @Get(':id/qa-report') qaReport(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.qaReport(c, id); }
}

@Controller('v1/questions')
export class QuestionsController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Post(':id') @Roles(...WRITE) answer(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action !== 'answer') noRoute('POST', `/v1/questions/${raw}`);
    return this.f.answerQuestion(c, id, parse(S.AnswerInput, b));
  }
}

@Controller('v1/specs')
export class SpecsController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get(':id/versions/:v') get(@CallerCtx() c: Caller, @Param('id') id: string, @Param('v') v: string) { return this.f.specVersion(c, id, parse(S.Version, v)); }
  @Put(':id/versions/:v') @Roles(...WRITE) put(@CallerCtx() c: Caller, @Param('id') id: string, @Param('v') v: string, @Body() b: unknown) { return this.f.updateSpecVersion(c, id, parse(S.Version, v), parse(S.UpdateSpecInput, b)); }
  @Post(':id/versions/:v') @Roles('approver', 'lead', 'admin') approve(@CallerCtx() c: Caller, @Param('id') id: string, @Param('v') raw: string) {
    const { id: v, action } = splitAction(raw);
    if (action !== 'approve' || !/^\d+$/.test(v)) noRoute('POST', `/v1/specs/${id}/versions/${raw}`);
    return this.f.approveSpec(c, id, Number(v));
  }
  @Post(':id/amendments') @HttpCode(201) @Roles('approver', 'lead', 'admin') amend(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.amendSpec(c, id, parse(S.AmendmentInput, b)); }
}

@Controller('v1/plans')
export class PlansController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.planView(c, id); }
  @Post(':id') @Roles('approver', 'lead', 'admin') approve(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action !== 'approve') noRoute('POST', `/v1/plans/${raw}`);
    return this.f.approvePlan(c, id, parse(S.ApprovePlanInput, b).profileHash);
  }
}

@Controller('v1/tasks')
export class TasksController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.task(c, id); }
  /** Event log of the task (polling form of the SSE stream: `after` = last seen seq). */
  @Get(':id/events') events(@CallerCtx() c: Caller, @Param('id') id: string, @Query() q: unknown) { return this.f.taskEvents(c, id, parse(S.TaskEventsQuery, q).after ?? 0); }
  @Get(':id/evidence-bundle') bundle(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.bundle(c, id); }
  @Post(':id') @Roles(...WRITE) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action === 'steer') return this.f.steer(c, id, parse(S.SteerInput, b));
    if (action === 'evaluate-gates') return this.f.evaluateTaskGates(c, id, parse(S.EvaluateGatesInput, b));
    return noRoute('POST', `/v1/tasks/${raw}`);
  }
}

@Controller('v1/inbox')
export class InboxController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get() list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.f.listInbox(c, parse(S.ListInboxQuery, q)); }
  @Post(':id') @Roles(...WRITE) decide(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action !== 'decide') noRoute('POST', `/v1/inbox/${raw}`);
    return this.f.decide(c, id, parse(S.DecideInput, b));
  }
}

@Controller('v1/evidence')
export class EvidenceController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.evidence(c, id); }
}

/** Findings lifecycle (0027): list/report per work item, `POST /v1/findings/{id}:retest` and `{id}:disposition`. */
@Controller('v1')
export class FindingsController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get('work-items/:id/findings') list(@CallerCtx() c: Caller, @Param('id') id: string) { return this.f.listFindings(c, parse(S.Id, id)); }
  @Post('work-items/:id/findings') @HttpCode(201) @Roles(...WRITE) report(@CallerCtx() c: Caller, @Param('id') id: string, @Body() b: unknown) { return this.f.reportFinding(c, parse(S.Id, id), parse(S.ReportFindingInput, b)); }
  @Get('findings/:id') get(@CallerCtx() c: Caller, @Param('id') raw: string) { const { id, action } = splitAction(raw); if (action) noRoute('GET', `/v1/findings/${raw}`); return this.f.finding(c, id); }
  @Post('findings/:id') @Roles(...WRITE) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action === 'retest') return this.f.recordRetest(c, id, parse(S.RecordRetestInput, b));
    if (action === 'disposition') return this.f.setFindingDisposition(c, id, parse(S.SetFindingDispositionInput, b));
    return noRoute('POST', `/v1/findings/${raw}`);
  }
}

@Controller('v1/policies')
export class PoliciesController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get(':bundle') get(@CallerCtx() c: Caller, @Param('bundle') b: string) { return this.f.policyBundle(c, b); }
  @Put(':bundle') @Roles('admin') put(@CallerCtx() c: Caller, @Param('bundle') b: string, @Body() body: unknown) { return this.f.putPolicySettings(c, b, parse(S.PutPolicyInput, body)); }
  @Get(':bundle/decisions') decisions(@CallerCtx() c: Caller, @Query() q: unknown) { return this.f.policyDecisions(c, parse(S.DecisionsQuery, q)); }
}

@Controller('v1')
export class MetricsAuditController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get('metrics/kpi') @AllowService() kpi(@CallerCtx() c: Caller, @Query() q: unknown) { return this.f.kpi(c, parse(S.KpiQuery, q)); }
  @Get('audit/executions/:id') @Roles('lead', 'admin', 'auditor') reconstruct(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action !== 'reconstruct') noRoute('GET', `/v1/audit/executions/${raw}`);
    return this.f.reconstruct(c, id);
  }
}

/** Admin: outbox dead-letter queue (poison events moved out of the tenant's stream after max attempts). */
@Controller('v1/admin/outbox/dead-letters')
export class OutboxDeadLettersController {
  constructor(@Inject(ApiFacade) private readonly f: ApiFacade) {}
  @Get() @Roles('admin') list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.f.listDeadLetters(c, parse(S.DeadLettersQuery, q)); }
  /** POST /v1/admin/outbox/dead-letters/{id}:requeue */
  @Post(':id') @Roles('admin') action(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action !== 'requeue') noRoute('POST', `/v1/admin/outbox/dead-letters/${raw}`);
    return this.f.requeueDeadLetter(c, parse(S.DeadLetterId, id));
  }
}

export const REST_CONTROLLERS = [ProjectsController, WorkItemsController, QuestionsController, SpecsController, PlansController, TasksController, InboxController, EvidenceController, FindingsController, PoliciesController, MetricsAuditController, OutboxDeadLettersController, BacklogController];
