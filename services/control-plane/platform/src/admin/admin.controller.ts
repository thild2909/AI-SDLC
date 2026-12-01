/**
 * REST: /v1/admin/** (tenant administration, RBAC from the permission table) and /v1/auth/** (console sign-in flows).
 * The /v1/auth sign-in endpoints are public (no bearer yet) and are meant to be called by the console server:
 * the OIDC state is additionally bound to the browser by the console (httpOnly cookie) before /callback is called.
 */
import { Body, Controller, createParamDecorator, Delete, Get, Headers, HttpCode, Inject, Param, Patch, Post, Put, Query, type ExecutionContext } from '@nestjs/common';
import { z } from 'zod';
import type { AuthContext } from '../auth/authenticator.js';
import { PlatformError } from '../common/errors.js';
import { noRoute, parse, Public, Roles, splitAction, type HttpReq } from '../api/http.js';
import { AdminFacade } from './admin.facade.js';
import { rolesFor } from './permissions.js';
import * as A from './schemas.js';

export const AuthCtx = createParamDecorator((_d: unknown, ctx: ExecutionContext): AuthContext => {
  const a = ctx.switchToHttp().getRequest<HttpReq>().auth;
  if (!a) throw new PlatformError('NEED_LOGIN', 'unauthenticated');
  return a;
});

const Tenant = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const StartInput = z.object({ tenant: Tenant, redirectUri: z.string().url(), returnTo: z.string().max(500).optional(), invitationToken: z.string().max(400).optional() }).strict();
const CallbackInput = z.object({ state: z.string().min(10).max(400), code: z.string().max(4000).optional(), error: z.string().max(200).optional(), errorDescription: z.string().max(1000).optional() }).strict();
const TokenInput = z.object({ token: z.string().min(10).max(400) }).strict();

@Controller('v1/auth')
export class AuthController {
  constructor(@Inject(AdminFacade) private readonly f: AdminFacade) {}
  @Get('sso/info') @Public() info(@Query('tenant') tenant: string) { return this.f.ssoInfo(parse(Tenant, tenant)); }
  @Post('sso/start') @Public() @HttpCode(200) start(@Body() b: unknown) { const i = parse(StartInput, b); return this.f.ssoStart(i.tenant, { redirectUri: i.redirectUri, returnTo: i.returnTo, invitationToken: i.invitationToken }); }
  @Post('sso/callback') @Public() @HttpCode(200) callback(@Body() b: unknown, @Headers('user-agent') ua?: string) { return this.f.ssoCallback({ ...parse(CallbackInput, b), userAgent: ua }); }
  @Post('invitations/info') @Public() @HttpCode(200) invitation(@Body() b: unknown) { return this.f.invitationInfo(parse(TokenInput, b).token); }
  @Post('invitations/accept') @Public() @HttpCode(200) accept(@Body() b: unknown, @Headers('user-agent') ua?: string) { return this.f.acceptInvitation(parse(TokenInput, b).token, ua); }
  @Get('me') me(@AuthCtx() a: AuthContext) { return this.f.me(a); }
  @Post('logout') @HttpCode(200) logout(@AuthCtx() a: AuthContext) { return this.f.logout(a); }
}

@Controller('v1/admin')
export class AdminController {
  constructor(@Inject(AdminFacade) private readonly f: AdminFacade) {}
  @Get('permissions') permissions() { return this.f.permissions(); }

  @Get('users') @Roles(...rolesFor('admin.users.manage')) users(@AuthCtx() a: AuthContext) { return this.f.listUsers(a); }
  @Post('users') @HttpCode(201) @Roles(...rolesFor('admin.users.manage')) invite(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.invite(a, parse(A.InviteUserInput, b)); }
  @Get('users/:id') @Roles(...rolesFor('admin.users.manage')) user(@AuthCtx() a: AuthContext, @Param('id') id: string) { return this.f.getUser(a, id); }
  @Patch('users/:id/profile') @Roles(...rolesFor('admin.users.manage')) profile(@AuthCtx() a: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.f.updateProfile(a, id, parse(A.ProfileInput, b)); }
  @Post('users/:id') @HttpCode(200) @Roles(...rolesFor('admin.users.manage')) userAction(@AuthCtx() a: AuthContext, @Param('id') raw: string, @Body() b: unknown) {
    const { id, action } = splitAction(raw);
    if (action === 'deactivate') return this.f.deactivate(a, id, parse(z.object({ reason: z.string().max(300).optional() }), b).reason);
    if (action === 'reactivate') return this.f.reactivate(a, id);
    if (action === 'resendInvitation') return this.f.resendInvitation(a, id);
    return noRoute('POST', `/v1/admin/users/${raw}`);
  }
  @Delete('sessions/:id') @Roles(...rolesFor('admin.users.manage')) revokeSession(@AuthCtx() a: AuthContext, @Param('id') id: string) { return this.f.revokeSession(a, id); }

  @Get('teams') @Roles(...rolesFor('admin.teams.manage')) teams(@AuthCtx() a: AuthContext) { return this.f.listTeams(a); }
  @Post('teams') @HttpCode(201) @Roles(...rolesFor('admin.teams.manage')) createTeam(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.createTeam(a, parse(A.CreateTeamInput, b)); }
  @Delete('teams/:id') @Roles(...rolesFor('admin.teams.manage')) deleteTeam(@AuthCtx() a: AuthContext, @Param('id') id: string) { return this.f.deleteTeam(a, id); }
  @Post('teams/:id/members') @HttpCode(201) @Roles(...rolesFor('admin.teams.manage')) addMember(@AuthCtx() a: AuthContext, @Param('id') id: string, @Body() b: unknown) { return this.f.addMember(a, id, parse(z.object({ userId: z.string() }), b).userId); }
  @Delete('teams/:id/members/:userId') @Roles(...rolesFor('admin.teams.manage')) removeMember(@AuthCtx() a: AuthContext, @Param('id') id: string, @Param('userId') userId: string) { return this.f.removeMember(a, id, userId); }

  @Post('role-bindings') @HttpCode(201) @Roles(...rolesFor('admin.roles.manage')) grant(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.grant(a, parse(A.BindingInput, b)); }
  @Delete('role-bindings/:id') @Roles(...rolesFor('admin.roles.manage')) revoke(@AuthCtx() a: AuthContext, @Param('id') id: string) { return this.f.revoke(a, id); }

  @Get('sso') @Roles(...rolesFor('admin.sso.manage')) sso(@AuthCtx() a: AuthContext) { return this.f.ssoConfig(a); }
  @Put('sso') @Roles(...rolesFor('admin.sso.manage')) putSso(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.putSso(a, parse(A.PutSsoConfigInput, b)); }
  @Post('sso/test') @HttpCode(200) @Roles(...rolesFor('admin.sso.manage')) ssoTest(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.ssoTest(a, parse(z.object({ redirectUri: z.string().url() }), b).redirectUri); }

  @Get('integrations') @Roles(...rolesFor('admin.integrations.manage')) integrations(@AuthCtx() a: AuthContext) { return this.f.listIntegrations(a); }
  @Post('integrations') @HttpCode(201) @Roles(...rolesFor('admin.integrations.manage')) createIntegration(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.createIntegration(a, parse(A.CreateIntegrationInput, b)); }
  @Patch('integrations/:id') @Roles(...rolesFor('admin.integrations.manage')) updateIntegration(@AuthCtx() a: AuthContext, @Param('id') id: string, @Body() b: unknown) {
    return this.f.updateIntegration(a, parse(A.UpdateIntegrationInput, { ...(b as object), id }));
  }
  @Post('integrations/:id') @HttpCode(200) @Roles(...rolesFor('admin.integrations.manage')) integrationAction(@AuthCtx() a: AuthContext, @Param('id') raw: string) {
    const { id, action } = splitAction(raw);
    if (action === 'enable' || action === 'disable') return this.f.setIntegrationEnabled(a, id, action === 'enable');
    if (action === 'test') return this.f.testIntegration(a, id);
    return noRoute('POST', `/v1/admin/integrations/${raw}`);
  }
  @Delete('integrations/:id') @Roles(...rolesFor('admin.integrations.manage')) deleteIntegration(@AuthCtx() a: AuthContext, @Param('id') id: string) { return this.f.deleteIntegration(a, id); }

  @Get('api-tokens') @Roles(...rolesFor('admin.tokens.manage')) tokens(@AuthCtx() a: AuthContext) { return this.f.listTokens(a); }
  @Post('api-tokens') @HttpCode(201) @Roles(...rolesFor('admin.tokens.manage')) createToken(@AuthCtx() a: AuthContext, @Body() b: unknown) { return this.f.createToken(a, parse(A.CreateApiTokenInput, b)); }
  @Delete('api-tokens/:id') @Roles(...rolesFor('admin.tokens.manage')) revokeToken(@AuthCtx() a: AuthContext, @Param('id') id: string) { return this.f.revokeToken(a, id); }

  @Get('audit') @Roles(...rolesFor('admin.audit.read')) audit(@AuthCtx() a: AuthContext, @Query() q: Record<string, string>) {
    return this.f.audit(a, parse(A.AuditQuery, { ...(q.limit ? { limit: Number(q.limit) } : {}), ...(q.before ? { before: q.before } : {}), ...(q.targetKind ? { targetKind: q.targetKind } : {}) }));
  }
}

export const ADMIN_CONTROLLERS = [AuthController, AdminController];
