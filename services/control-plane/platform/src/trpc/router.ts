/**
 * tRPC router for the console (`import type { AppRouter } from '@msn/platform/trpc'`). Decorator-free type graph.
 * Transformer: superjson. Auth: the same bearer credentials as REST (tenant from the verified token).
 */
import { initTRPC, TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';
import { hasRole, type AuthContext, type Authenticator } from '../auth/authenticator.js';
import { HTTP_STATUS, toPlatformError } from '../common/errors.js';
import type { ApiFacade, Caller } from '../api/facade.js';
import * as S from '../api/schemas.js';
import { adminRouter } from './admin.router.js';
import { architectureRouter } from './architecture.router.js';
import { reviewsRouter } from './reviews.router.js';
import { deploymentsRouter } from './deployments.router.js';
import { monitoringRouter } from './monitoring.router.js';
import { harnessOpsRouter } from './harness-ops.router.js';
import { contextModelsRouter } from './context-models.router.js';
import { backlogRouter } from './backlog.router.js';
import { traceabilityRouter } from './traceability.router.js';
import { versionsRouter } from './versions.router.js';
import { deliverablesRouter } from './deliverables.router.js';
import { projectRunsRouter } from './project-runs.router.js';
import { knowledgeRouter } from './knowledge.router.js';

export interface TrpcContext { facade: ApiFacade; auth?: AuthContext; authError?: unknown; draining?: boolean }

/** Builds the per-request context; authentication errors are deferred to protected procedures. */
export async function createTrpcContext(facade: ApiFacade, authenticator: Authenticator, headers: Record<string, string | string[] | undefined>, draining = false): Promise<TrpcContext> {
  const h = (k: string) => { const v = headers[k]; return Array.isArray(v) ? v[0] : v; };
  try { return { facade, auth: await authenticator.authenticate(h('authorization'), h('x-msn-tenant')), draining }; } catch (e) { return { facade, authError: e, draining }; }
}

const TRPC_CODE: Record<number, TRPCError['code']> = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 422: 'UNPROCESSABLE_CONTENT', 428: 'PRECONDITION_FAILED', 429: 'TOO_MANY_REQUESTS', 503: 'SERVICE_UNAVAILABLE', 504: 'TIMEOUT' };
const toTrpc = (e: unknown) => {
  if (e instanceof TRPCError) return e;
  const pe = toPlatformError(e);
  return new TRPCError({ code: TRPC_CODE[HTTP_STATUS[pe.code]] ?? 'INTERNAL_SERVER_ERROR', message: pe.code === 'INTERNAL' ? 'internal error' : pe.message, cause: pe });
};

export const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter: ({ shape, error }) => ({ ...shape, data: { ...shape.data, msnCode: toPlatformError(error.cause ?? error).code } }),
});

export const authed = t.procedure.use(async ({ ctx, next, type }) => {
  if (!ctx.auth) throw toTrpc(ctx.authError ?? new TRPCError({ code: 'UNAUTHORIZED', message: 'missing bearer token' }));
  if (ctx.auth.kind !== 'user') throw new TRPCError({ code: 'FORBIDDEN', message: 'service credentials cannot use the console API' });
  if (ctx.draining && type === 'mutation') throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'server is draining' });
  const caller: Caller = { tenantId: ctx.auth.tenantId, principal: ctx.auth.principal, roles: ctx.auth.roles };
  const r = await next({ ctx: { ...ctx, caller } });
  // map domain errors (PlatformError) wrapped by tRPC as INTERNAL_SERVER_ERROR to their HTTP-equivalent codes
  if (!r.ok && r.error.code === 'INTERNAL_SERVER_ERROR' && r.error.cause && !(r.error.cause instanceof TRPCError)) throw toTrpc(r.error.cause);
  return r;
});
export const withRoles = (...roles: string[]) => authed.use(({ ctx, next }) => {
  if (!hasRole({ roles: ctx.caller.roles }, roles)) throw new TRPCError({ code: 'FORBIDDEN', message: `requires role ${roles.join('|')}` });
  return next();
});
const writer = withRoles('member', 'lead', 'approver', 'admin');
const approver = withRoles('approver', 'lead', 'admin');
const id = z.object({ id: S.Id });
const ChatId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const appRouter = t.router({
  admin: adminRouter,
  projects: t.router({
    list: authed.query(({ ctx }) => ctx.facade.listProjects(ctx.caller)),
    get: authed.input(id).query(({ ctx, input }) => ctx.facade.getProject(ctx.caller, input.id)),
    create: withRoles('lead', 'admin').input(S.CreateProjectInput).mutation(({ ctx, input }) => ctx.facade.createProject(ctx.caller, input)),
    update: withRoles('lead', 'admin').input(z.object({ id: S.Id, patch: S.UpdateProjectInput })).mutation(({ ctx, input }) => ctx.facade.updateProject(ctx.caller, input.id, input.patch)),
    /** Deletes the project and everything it created (admin; the typed project name confirms). Runs in the background. */
    delete: withRoles('admin').input(z.object({ id: S.Id, confirmName: z.string().min(1).max(200) })).mutation(({ ctx, input }) => ctx.facade.deleteProject(ctx.caller, input.id, input.confirmName)),
    deletion: authed.input(id).query(({ ctx, input }) => ctx.facade.projectDeletion(ctx.caller, input.id)),
    repositories: authed.input(id).query(({ ctx, input }) => ctx.facade.listRepositories(ctx.caller, input.id)),
    addRepository: withRoles('lead', 'admin').input(z.object({ projectId: S.Id, repository: S.AddRepositoryInput })).mutation(({ ctx, input }) => ctx.facade.addRepository(ctx.caller, input.projectId, input.repository)),
  }),
  /** Workspace conversations of the caller (console sync; private to their owner, 0065). */
  chats: t.router({
    list: authed.input(z.object({ limit: z.number().int().min(1).max(200).default(100) }).default({})).query(({ ctx, input }) => ctx.facade.listChats(ctx.caller, input.limit)),
    get: authed.input(z.object({ ids: z.array(ChatId).max(50) })).query(({ ctx, input }) => ctx.facade.getChats(ctx.caller, input.ids)),
    put: authed.input(z.object({
      id: ChatId, title: z.string().max(300), projectId: S.Id.nullable(), createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(), data: z.unknown(),
    })).mutation(({ ctx, input }) => ctx.facade.putChat(ctx.caller, { ...input, data: input.data })),
    remove: authed.input(z.object({ id: ChatId })).mutation(({ ctx, input }) => ctx.facade.removeChat(ctx.caller, input.id)),
  }),
  workItems: t.router({
    list: authed.input(S.ListWorkItemsQuery).query(({ ctx, input }) => ctx.facade.listWorkItems(ctx.caller, input)),
    get: authed.input(id).query(({ ctx, input }) => ctx.facade.workItemDetail(ctx.caller, input.id)),
    create: writer.input(S.CreateWorkItemInput).mutation(({ ctx, input }) => ctx.facade.createWorkItem(ctx.caller, input)),
    /** Backlog placement / priority / dependencies / title + description (product backlog, 0037). */
    update: writer.input(z.object({ id: S.Id, patch: S.UpdateWorkItemInput })).mutation(({ ctx, input }) => ctx.facade.updateWorkItem(ctx.caller, input.id, input.patch)),
    // reason is required (note-required guard); typed optional only so existing callers compile — a missing/blank reason is rejected by zod
    cancel: writer.input(z.object({ id: S.Id, reason: z.string().optional() }).refine((v) => !!v.reason?.trim(), { message: 'a cancellation reason is required', path: ['reason'] })).mutation(({ ctx, input }) => ctx.facade.cancelWorkItem(ctx.caller, input.id, input.reason!)),
    start: writer.input(id).mutation(({ ctx, input }) => ctx.facade.startWorkItem(ctx.caller, input.id)),
    /** Rework (SDLC loop): feedback → re-spec → re-plan → execution for in_progress (changes requested) / rolled_back items. */
    rework: writer.input(z.object({ id: S.Id }).merge(S.ReworkInput)).mutation(({ ctx, input }) => ctx.facade.reworkWorkItem(ctx.caller, input.id, input.feedback)),
    /** Autopilot (console Autonomous mode): the platform decides this work item's Inbox items (inbox/autopilot.ts). */
    setAutopilot: writer.input(z.object({ id: S.Id, enabled: z.boolean() })).mutation(({ ctx, input }) => ctx.facade.setAutopilot(ctx.caller, input.id, input.enabled)),
    questions: authed.input(id).query(({ ctx, input }) => ctx.facade.listQuestions(ctx.caller, input.id)),
    traceability: authed.input(id).query(({ ctx, input }) => ctx.facade.traceability(ctx.caller, input.id)),
    /** QA report (stage 6): tasks, AC coverage, verifier on the integrated result, bug reports, QA sign-off (GQ). */
    qaReport: authed.input(id).query(({ ctx, input }) => ctx.facade.qaReport(ctx.caller, input.id)),
    plan: authed.input(id).query(({ ctx, input }) => ctx.facade.planOfWorkItem(ctx.caller, input.id)),
    draftSpec: writer.input(z.object({ workItemId: S.Id, spec: S.DraftSpecInput })).mutation(({ ctx, input }) => ctx.facade.draftSpec(ctx.caller, input.workItemId, input.spec)),
  }),
  questions: t.router({
    answer: writer.input(z.object({ id: S.Id, optionId: z.string().optional(), answer: z.string().optional() })).mutation(({ ctx, input }) => ctx.facade.answerQuestion(ctx.caller, input.id, S.AnswerInput.parse(input))),
  }),
  specs: t.router({
    version: authed.input(z.object({ specId: S.Id, version: z.number().int().positive() })).query(({ ctx, input }) => ctx.facade.specVersion(ctx.caller, input.specId, input.version)),
    update: writer.input(z.object({ specId: S.Id, version: z.number().int().positive(), body: S.UpdateSpecInput.shape.body })).mutation(({ ctx, input }) => ctx.facade.updateSpecVersion(ctx.caller, input.specId, input.version, { body: input.body })),
    approve: approver.input(z.object({ specId: S.Id, version: z.number().int().positive() })).mutation(({ ctx, input }) => ctx.facade.approveSpec(ctx.caller, input.specId, input.version)),
    amend: approver.input(z.object({ specId: S.Id, amendment: S.AmendmentInput })).mutation(({ ctx, input }) => ctx.facade.amendSpec(ctx.caller, input.specId, input.amendment)),
  }),
  plans: t.router({
    get: authed.input(id).query(({ ctx, input }) => ctx.facade.planView(ctx.caller, input.id)),
    approve: approver.input(z.object({ id: S.Id, profileHash: z.string().optional() })).mutation(({ ctx, input }) => ctx.facade.approvePlan(ctx.caller, input.id, input.profileHash)),
  }),
  tasks: t.router({
    get: authed.input(id).query(({ ctx, input }) => ctx.facade.task(ctx.caller, input.id)),
    events: authed.input(z.object({ id: S.Id, after: z.number().int().nonnegative().optional() })).query(({ ctx, input }) => ctx.facade.taskEvents(ctx.caller, input.id, input.after ?? 0)),
    steer: writer.input(z.object({ id: S.Id, message: z.string().min(1), reason: S.SteerInput.shape.reason })).mutation(({ ctx, input }) => ctx.facade.steer(ctx.caller, input.id, { message: input.message, ...(input.reason ? { reason: input.reason } : {}) })),
    evidenceBundle: authed.input(id).query(({ ctx, input }) => ctx.facade.bundle(ctx.caller, input.id)),
    evaluateGates: writer.input(z.object({ id: S.Id, gates: S.EvaluateGatesInput.shape.gates, waivers: S.EvaluateGatesInput.shape.waivers })).mutation(({ ctx, input }) => ctx.facade.evaluateTaskGates(ctx.caller, input.id, { ...(input.gates ? { gates: input.gates } : {}), ...(input.waivers ? { waivers: input.waivers } : {}) })),
  }),
  inbox: t.router({
    list: authed.input(S.ListInboxQuery).query(({ ctx, input }) => ctx.facade.listInbox(ctx.caller, input)),
    decide: writer.input(z.object({ id: S.Id, decision: S.DecideInput })).mutation(({ ctx, input }) => ctx.facade.decide(ctx.caller, input.id, input.decision)),
  }),
  evidence: t.router({
    get: authed.input(id).query(({ ctx, input }) => ctx.facade.evidence(ctx.caller, input.id)),
  }),
  policies: t.router({
    get: authed.input(z.object({ bundle: z.string().default('msn-default') })).query(({ ctx, input }) => ctx.facade.policyBundle(ctx.caller, input.bundle)),
    putSettings: withRoles('admin').input(z.object({ bundle: z.string().default('msn-default'), settings: S.PutPolicyInput })).mutation(({ ctx, input }) => ctx.facade.putPolicySettings(ctx.caller, input.bundle, input.settings)),
    decisions: authed.input(S.DecisionsQuery).query(({ ctx, input }) => ctx.facade.policyDecisions(ctx.caller, input)),
  }),
  metrics: t.router({
    kpi: authed.input(S.KpiQuery).query(({ ctx, input }) => ctx.facade.kpi(ctx.caller, input)),
  }),
  outbox: t.router({
    deadLetters: withRoles('admin').input(S.DeadLettersQuery).query(({ ctx, input }) => ctx.facade.listDeadLetters(ctx.caller, input)),
    requeue: withRoles('admin').input(z.object({ id: z.number().int().positive() })).mutation(({ ctx, input }) => ctx.facade.requeueDeadLetter(ctx.caller, input.id)),
  }),
  audit: t.router({
    reconstruct: withRoles('lead', 'admin', 'auditor').input(z.object({ executionId: S.Id })).query(({ ctx, input }) => ctx.facade.reconstruct(ctx.caller, input.executionId)),
  }),
  architecture: architectureRouter({ t, authed, withRoles }),
  reviews: reviewsRouter({ t, authed, withRoles }),
  deployments: deploymentsRouter({ t, authed, withRoles }),
  monitoring: monitoringRouter({ t, authed, withRoles }),
  harness: harnessOpsRouter({ t, authed, withRoles }),
  contextModels: contextModelsRouter({ t, authed, withRoles }),
  backlog: backlogRouter({ t, authed, withRoles }),
  traceability: traceabilityRouter({ t, authed, withRoles }),
  versions: versionsRouter({ t, authed, withRoles }),
  deliverables: deliverablesRouter({ t, authed }),
  projectRuns: projectRunsRouter({ t, authed, withRoles }),
  knowledge: knowledgeRouter({ t, authed, withRoles }),
});

export type AppRouter = typeof appRouter;
export const createCaller = t.createCallerFactory(appRouter);
