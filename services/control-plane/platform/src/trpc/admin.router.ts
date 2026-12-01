/**
 * tRPC `admin` sub-router (console /admin). Same credentials as the rest of the console API (tenant from the verified
 * credential). Role guards mirror the server permission table (src/admin/permissions.ts); AdminFacade re-checks them.
 * The AdminFacade instance is bound by AdminModule at startup (bindAdminFacade) to avoid a module cycle with router.ts.
 */
import { initTRPC, TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { z } from 'zod';
import { hasRole, type AuthContext } from '../auth/authenticator.js';
import { HTTP_STATUS, toPlatformError } from '../common/errors.js';
import type { AdminFacade } from '../admin/admin.facade.js';
import { rolesFor } from '../admin/permissions.js';
import * as A from '../admin/schemas.js';
import type { TrpcContext } from './router.js';

let bound: AdminFacade | undefined;
export function bindAdminFacade(f: AdminFacade) { bound = f; }
const facade = () => { if (!bound) throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'admin module not initialised' }); return bound; };

const TRPC_CODE: Record<number, TRPCError['code']> = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 422: 'UNPROCESSABLE_CONTENT', 428: 'PRECONDITION_FAILED', 429: 'TOO_MANY_REQUESTS', 502: 'BAD_GATEWAY', 503: 'SERVICE_UNAVAILABLE', 504: 'TIMEOUT' };
const toTrpc = (e: unknown) => {
  if (e instanceof TRPCError) return e;
  const pe = toPlatformError(e);
  return new TRPCError({ code: TRPC_CODE[HTTP_STATUS[pe.code]] ?? 'INTERNAL_SERVER_ERROR', message: pe.code === 'INTERNAL' ? 'internal error' : pe.message, cause: pe });
};

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter: ({ shape, error }) => ({ ...shape, data: { ...shape.data, msnCode: toPlatformError(error.cause ?? error).code } }),
});

const authed = t.procedure.use(async ({ ctx, next, type }) => {
  if (!ctx.auth) throw toTrpc(ctx.authError ?? new TRPCError({ code: 'UNAUTHORIZED', message: 'missing bearer token' }));
  if (ctx.auth.kind !== 'user') throw new TRPCError({ code: 'FORBIDDEN', message: 'service credentials cannot use the console API' });
  if (ctx.draining && type === 'mutation') throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'server is draining' });
  const r = await next({ ctx: { ...ctx, user: ctx.auth as AuthContext } });
  if (!r.ok && r.error.code === 'INTERNAL_SERVER_ERROR' && r.error.cause && !(r.error.cause instanceof TRPCError)) throw toTrpc(r.error.cause);
  return r;
});
const perm = (id: string) => authed.use(({ ctx, next }) => {
  const roles = rolesFor(id);
  if (!hasRole({ roles: ctx.user.roles }, roles)) throw new TRPCError({ code: 'FORBIDDEN', message: `requires role ${roles.join('|')}` });
  return next();
});

const id = z.object({ id: z.string().min(1).max(200) });
const users = perm('admin.users.manage');
const teams = perm('admin.teams.manage');
const roles = perm('admin.roles.manage');
const sso = perm('admin.sso.manage');
const integrations = perm('admin.integrations.manage');
const tokens = perm('admin.tokens.manage');

export const adminRouter = t.router({
  me: authed.query(({ ctx }) => facade().me(ctx.user)),
  updateMyProfile: authed.input(A.ProfileInput).mutation(({ ctx, input }) => facade().updateMyProfile(ctx.user, input)),
  logout: authed.mutation(({ ctx }) => facade().logout(ctx.user)),
  /** Self-service ("My account"): profile + password status, own sessions, password change. */
  mySecurity: authed.query(({ ctx }) => facade().mySecurity(ctx.user)),
  myActivity: authed.input(A.ActivityQuery.default({ days: 365 })).query(({ ctx, input }) => facade().myActivity(ctx.user, input)),
  mySessions: authed.query(({ ctx }) => facade().mySessions(ctx.user)),
  revokeMySession: authed.input(z.object({ sessionId: z.string().min(1).max(200) })).mutation(({ ctx, input }) => facade().revokeMySession(ctx.user, input.sessionId)),
  revokeMyOtherSessions: authed.mutation(({ ctx }) => facade().revokeMyOtherSessions(ctx.user)),
  changeMyPassword: authed.input(A.ChangePasswordInput).mutation(({ ctx, input }) => facade().changeMyPassword(ctx.user, input)),
  /** Generated from the server permission table — the console renders it, never hardcodes it. */
  permissions: authed.query(() => facade().permissions()),
  users: t.router({
    list: users.query(({ ctx }) => facade().listUsers(ctx.user)),
    get: users.input(id).query(({ ctx, input }) => facade().getUser(ctx.user, input.id)),
    invite: users.input(A.InviteUserInput).mutation(({ ctx, input }) => facade().invite(ctx.user, input)),
    resendInvitation: users.input(id).mutation(({ ctx, input }) => facade().resendInvitation(ctx.user, input.id)),
    deactivate: users.input(z.object({ id: z.string(), reason: z.string().max(300).optional() })).mutation(({ ctx, input }) => facade().deactivate(ctx.user, input.id, input.reason)),
    reactivate: users.input(id).mutation(({ ctx, input }) => facade().reactivate(ctx.user, input.id)),
    updateProfile: users.input(z.object({ id: z.string(), profile: A.ProfileInput })).mutation(({ ctx, input }) => facade().updateProfile(ctx.user, input.id, input.profile)),
    revokeSession: users.input(z.object({ sessionId: z.string() })).mutation(({ ctx, input }) => facade().revokeSession(ctx.user, input.sessionId)),
    /** Single-use password reset link token (shown once); the admin never sees or sets the password. */
    resetPassword: users.input(id).mutation(({ ctx, input }) => facade().issuePasswordReset(ctx.user, input.id)),
  }),
  teams: t.router({
    list: teams.query(({ ctx }) => facade().listTeams(ctx.user)),
    create: teams.input(A.CreateTeamInput).mutation(({ ctx, input }) => facade().createTeam(ctx.user, input)),
    delete: teams.input(id).mutation(({ ctx, input }) => facade().deleteTeam(ctx.user, input.id)),
    addMember: teams.input(z.object({ teamId: z.string(), userId: z.string() })).mutation(({ ctx, input }) => facade().addMember(ctx.user, input.teamId, input.userId)),
    removeMember: teams.input(z.object({ teamId: z.string(), userId: z.string() })).mutation(({ ctx, input }) => facade().removeMember(ctx.user, input.teamId, input.userId)),
  }),
  roles: t.router({
    grant: roles.input(A.BindingInput).mutation(({ ctx, input }) => facade().grant(ctx.user, input)),
    revoke: roles.input(z.object({ bindingId: z.string() })).mutation(({ ctx, input }) => facade().revoke(ctx.user, input.bindingId)),
  }),
  sso: t.router({
    get: sso.query(({ ctx }) => facade().ssoConfig(ctx.user)),
    put: sso.input(A.PutSsoConfigInput).mutation(({ ctx, input }) => facade().putSso(ctx.user, input)),
    startTest: sso.input(z.object({ redirectUri: z.string().url() })).mutation(({ ctx, input }) => facade().ssoTest(ctx.user, input.redirectUri)),
    authPolicy: sso.query(({ ctx }) => facade().authPolicy(ctx.user)),
    putAuthPolicy: sso.input(A.PutAuthPolicyInput).mutation(({ ctx, input }) => facade().putAuthPolicy(ctx.user, input)),
  }),
  integrations: t.router({
    /** Read-only connector directory for any signed-in member (console Plugins). */
    directory: authed.query(({ ctx }) => facade().integrationDirectory(ctx.user)),
    list: integrations.query(({ ctx }) => facade().listIntegrations(ctx.user)),
    create: integrations.input(A.CreateIntegrationInput).mutation(({ ctx, input }) => facade().createIntegration(ctx.user, input)),
    update: integrations.input(A.UpdateIntegrationInput).mutation(({ ctx, input }) => facade().updateIntegration(ctx.user, input)),
    setEnabled: integrations.input(z.object({ id: z.string(), enabled: z.boolean() })).mutation(({ ctx, input }) => facade().setIntegrationEnabled(ctx.user, input.id, input.enabled)),
    delete: integrations.input(id).mutation(({ ctx, input }) => facade().deleteIntegration(ctx.user, input.id)),
    test: integrations.input(id).mutation(({ ctx, input }) => facade().testIntegration(ctx.user, input.id)),
  }),
  tokens: t.router({
    list: tokens.query(({ ctx }) => facade().listTokens(ctx.user)),
    create: tokens.input(A.CreateApiTokenInput).mutation(({ ctx, input }) => facade().createToken(ctx.user, input)),
    revoke: tokens.input(id).mutation(({ ctx, input }) => facade().revokeToken(ctx.user, input.id)),
  }),
  audit: perm('admin.audit.read').input(A.AuditQuery).query(({ ctx, input }) => facade().audit(ctx.user, input)),
});
