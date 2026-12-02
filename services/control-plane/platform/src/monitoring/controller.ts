/**
 * REST /v1 for monitoring (problem+json errors, `{items, nextCursor}` collections, `{id}:action` custom methods).
 *  ingest (webhooks):  POST /v1/monitoring/ingest/alertmanager | /sentry | /signals
 *     auth: project ingest token (`Authorization: Bearer msnmon.…`, `X-MSN-Ingest-Token`, or `?token=` for senders that
 *     cannot set headers, e.g. Sentry) — or the service token with `x-msn-tenant` (+ `project` in the payload / query).
 *  incidents:          GET /v1/incidents, GET /v1/incidents/{id},
 *                      POST /v1/incidents/{id}:acknowledge|:mitigate|:resolve|:createBug|:analyze|:rollback
 *  dashboard:          GET /v1/monitoring/summary?projectId=, GET /v1/monitoring/signals?projectId=&environmentId=&incidentId=
 *  ingest tokens:      GET/POST /v1/monitoring/ingest-tokens, POST /v1/monitoring/ingest-tokens/{id}:revoke
 *  health probe:       POST /v1/monitoring/environments/{id}:probe
 *  auto-remediation:   GET/POST /v1/monitoring/remediation/settings?projectId= (POST: lead/admin), GET /v1/monitoring/remediations
 */
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import type { Caller } from '../api/facade.js';
import { CallerCtx, noRoute, parse, Public, Roles, splitAction, type HttpReq } from '../api/http.js';
import { Authenticator, hasRole } from '../auth/authenticator.js';
import { PlatformError } from '../common/errors.js';
import { principalRef } from '../inbox/inbox.service.js';
import { MonitoringApi } from './api.js';
import type { IngestScope } from './monitoring.service.js';
import * as R from './remediation.js';
import * as T from './types.js';

const WRITE = ['member', 'lead', 'approver', 'admin'];
const ADMIN = ['lead', 'admin'];
const APPROVE = ['approver', 'lead', 'admin'];
const IdParam = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const IngestQuery = z.object({
  token: z.string().max(400).optional(), project: IdParam.optional(), environment: z.string().trim().min(1).max(128).optional(), release: z.string().trim().min(1).max(128).optional(),
}).passthrough();

@Controller('v1/monitoring/ingest')
export class MonitoringIngestController {
  constructor(@Inject(MonitoringApi) private readonly api: MonitoringApi, @Inject(Authenticator) private readonly auth: Authenticator) {}

  /** Ingest token first (project-scoped, tenant inside the token); otherwise a platform credential: service token or a lead/admin user. */
  private async scope(req: HttpReq, token: string | undefined): Promise<IngestScope> {
    const h = (k: string) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
    const authz = h('authorization');
    const bearer = /^Bearer\s+(.+)$/i.exec(authz ?? '')?.[1]?.trim();
    for (const raw of [h('x-msn-ingest-token'), bearer, token]) {
      if (!raw) continue;
      const t = await this.api.svc.authenticateIngest(raw);
      if (t) return { tenantId: t.tenantId, projectId: t.projectId, environmentId: t.environmentId, actor: `ingest:${t.tokenId}` };
    }
    if (!bearer) throw new PlatformError('NEED_LOGIN', 'missing ingest token (Authorization: Bearer msnmon.…, X-MSN-Ingest-Token or ?token=)');
    const a = await this.auth.authenticate(authz, h('x-msn-tenant'));
    if (a.kind === 'user' && !hasRole(a, ADMIN)) throw new PlatformError('PERMISSION_DENIED', `requires an ingest token, the service token or role ${ADMIN.join('|')}`, 'RBAC');
    return { tenantId: a.tenantId, projectId: null, environmentId: null, actor: a.kind === 'service' ? 'service' : principalRef(a.principal) };
  }
  private async run(req: HttpReq, source: 'alertmanager' | 'sentry' | 'generic', body: unknown, rawQuery: unknown) {
    const q = parse(IngestQuery, rawQuery);
    const scope = await this.scope(req, q.token);
    const resource = req.headers['sentry-hook-resource'];
    return this.api.svc.ingest(scope, source, body, {
      resource: Array.isArray(resource) ? resource[0] ?? null : resource ?? null,
      defaults: { ...(q.project ? { project: q.project } : {}), ...(q.environment ? { environment: q.environment } : {}), ...(q.release ? { release: q.release } : {}) },
    });
  }
  @Post('alertmanager') @Public() @HttpCode(202) alertmanager(@Req() req: HttpReq, @Body() b: unknown, @Query() q: unknown) { return this.run(req, 'alertmanager', b, q); }
  @Post('sentry') @Public() @HttpCode(202) sentry(@Req() req: HttpReq, @Body() b: unknown, @Query() q: unknown) { return this.run(req, 'sentry', b, q); }
  @Post('signals') @Public() @HttpCode(202) signals(@Req() req: HttpReq, @Body() b: unknown, @Query() q: unknown) { return this.run(req, 'generic', b, q); }
}

@Controller('v1/incidents')
export class IncidentsController {
  constructor(@Inject(MonitoringApi) private readonly api: MonitoringApi) {}
  @Get() list(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listIncidents(c, parse(T.ListIncidentsQuery, q)); }
  @Get(':id') get(@CallerCtx() c: Caller, @Param('id') raw: string) { const { id, action } = splitAction(raw); if (action) noRoute('GET', raw); return this.api.getIncident(c, parse(IdParam, id)); }
  @Post(':id') @HttpCode(200) @Roles(...WRITE) action(@CallerCtx() c: Caller, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    const body = { ...((b ?? {}) as object), id };
    if (action === 'acknowledge') return this.api.acknowledge(c, parse(T.IncidentActionInput, body));
    if (action === 'mitigate') return this.api.mitigate(c, parse(T.IncidentActionInput, body));
    if (action === 'resolve') return this.api.resolve(c, parse(T.ResolveIncidentInput, body));
    if (action === 'createBug') return this.api.createBug(c, parse(IdParam, id));
    if (action === 'analyze') return this.api.analyze(c, parse(IdParam, id));
    if (action === 'rollback') {
      if (!c.roles.some((r) => APPROVE.includes(r) || r === 'platform-admin')) throw new PlatformError('PERMISSION_DENIED', `requires role ${APPROVE.join('|')} to request a rollback`, 'RBAC');
      return this.api.rollback(c, parse(T.RollbackIncidentInput, body));
    }
    return noRoute('POST', `/v1/incidents/${raw}`);
  }
}

@Controller('v1/monitoring')
export class MonitoringController {
  constructor(@Inject(MonitoringApi) private readonly api: MonitoringApi) {}
  @Get('summary') summary(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.summary(c, parse(T.SummaryQuery, q)); }
  @Get('signals') signals(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listSignals(c, parse(T.ListSignalsQuery, q)); }
  @Get('ingest-tokens') @Roles(...ADMIN) tokens(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listIngestTokens(c, parse(T.SummaryQuery, q).projectId); }
  @Post('ingest-tokens') @HttpCode(201) @Roles(...ADMIN) createToken(@CallerCtx() c: Caller, @Body() b: unknown) { return this.api.createIngestToken(c, parse(T.CreateIngestTokenInput, b)); }
  @Post('ingest-tokens/:id') @HttpCode(200) @Roles(...ADMIN) tokenAction(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action === 'revoke') return this.api.revokeIngestToken(c, parse(IdParam, id));
    return noRoute('POST', `/v1/monitoring/ingest-tokens/${raw}`);
  }
  @Get('remediation/settings') remediationSettings(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.remediationSettings(c, parse(R.RemediationSettingsQuery, q)); }
  @Post('remediation/settings') @HttpCode(200) @Roles(...ADMIN) updateRemediationSettings(@CallerCtx() c: Caller, @Body() b: unknown) { return this.api.updateRemediationSettings(c, parse(R.UpdateRemediationSettingsInput, b)); }
  @Get('remediations') remediations(@CallerCtx() c: Caller, @Query() q: unknown) { return this.api.listRemediations(c, parse(R.ListRemediationsQuery, q)); }
  @Post('environments/:id') @HttpCode(200) @Roles(...WRITE) envAction(@CallerCtx() c: Caller, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action === 'probe') return this.api.probe(c, parse(IdParam, id));
    return noRoute('POST', `/v1/monitoring/environments/${raw}`);
  }
}

export const MONITORING_CONTROLLERS = [MonitoringIngestController, IncidentsController, MonitoringController];
