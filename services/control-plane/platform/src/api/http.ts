/** HTTP plumbing for Nest/Fastify: auth guard (RBAC), caller decorator, problem+json filter, drain state, zod parsing. */
import {
  type ArgumentsHost, Catch, createParamDecorator, type CanActivate, type ExceptionFilter, type ExecutionContext, HttpException, Inject, Injectable, SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ZodTypeAny, z } from 'zod';
import { Authenticator, hasRole, type AuthContext } from '../auth/authenticator.js';
import { PlatformError, toProblem } from '../common/errors.js';
import type { ErrorCode } from '../common/contracts.js';
import type { Caller } from './facade.js';

export const IS_PUBLIC = 'msn:public';
export const ROLES = 'msn:roles';
export const ALLOW_SERVICE = 'msn:allowService';
/** No authentication (health, metrics). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** RBAC: at least one of the roles (admin ⊃ lead ⊃ member; platform-admin ⊃ all). */
export const Roles = (...roles: string[]) => SetMetadata(ROLES, roles);
/** Allow the service token (CI / internal) in addition to users. */
export const AllowService = () => SetMetadata(ALLOW_SERVICE, true);

export interface HttpReq { headers: Record<string, string | string[] | undefined>; method: string; url: string; auth?: AuthContext; id?: string }

@Injectable()
export class DrainState { draining = false; inflight = 0; }

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(Authenticator) private readonly auth: Authenticator, @Inject(Reflector) private readonly reflector: Reflector, @Inject(DrainState) private readonly drain: DrainState) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const req = ctx.switchToHttp().getRequest<HttpReq>();
    if (this.drain.draining && req.method !== 'GET') throw new PlatformError('UPSTREAM_TRANSIENT', 'server is draining; retry on another instance');
    const h = (k: string) => { const v = req.headers[k]; return Array.isArray(v) ? v[0] : v; };
    const a = await this.auth.authenticate(h('authorization'), h('x-msn-tenant'));
    if (a.kind === 'service' && !this.reflector.getAllAndOverride<boolean>(ALLOW_SERVICE, targets)) throw new PlatformError('PERMISSION_DENIED', `service credentials cannot call ${req.method} ${req.url.split('?')[0]}`);
    const roles = this.reflector.getAllAndOverride<string[]>(ROLES, targets) ?? [];
    if (a.kind === 'user' && !hasRole(a, roles)) throw new PlatformError('PERMISSION_DENIED', `requires role ${roles.join('|')}`, 'RBAC');
    req.auth = a;
    return true;
  }
}

export const CallerCtx = createParamDecorator((_d: unknown, ctx: ExecutionContext): Caller => {
  const a = ctx.switchToHttp().getRequest<HttpReq>().auth;
  if (!a) throw new PlatformError('NEED_LOGIN', 'unauthenticated');
  return { tenantId: a.tenantId, principal: a.principal, roles: a.roles };
});

const HTTP_TO_CODE: Record<number, ErrorCode> = { 400: 'BAD_INPUT', 401: 'NEED_LOGIN', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 405: 'BAD_INPUT', 409: 'BUSY', 413: 'BAD_INPUT', 415: 'BAD_INPUT', 429: 'RATE_LIMITED' };

@Catch()
export class ProblemFilter implements ExceptionFilter {
  catch(e: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const req = http.getRequest<HttpReq>();
    const reply = http.getResponse<{ status(n: number): { header(k: string, v: string): { send(b: unknown): void } } }>();
    let err: unknown = e;
    if (e instanceof HttpException) err = new PlatformError(HTTP_TO_CODE[e.getStatus()] ?? (e.getStatus() >= 500 ? 'INTERNAL' : 'BAD_INPUT'), e.message);
    else if ((e as { statusCode?: number; code?: string })?.statusCode && typeof (e as { code?: string }).code === 'string' && (e as { code: string }).code.startsWith('FST_')) {
      err = new PlatformError(HTTP_TO_CODE[(e as { statusCode: number }).statusCode] ?? 'BAD_INPUT', (e as Error).message);
    }
    const p = toProblem(err, req.url.split('?')[0], String(req.id ?? ''));
    reply.status(p.status).header('content-type', 'application/problem+json').send(p);
  }
}

export function parse<T extends ZodTypeAny>(schema: T, v: unknown): z.infer<T> { return schema.parse(v ?? {}); }

/** `wi_123:cancel` → { id: 'wi_123', action: 'cancel' } (custom methods per AIP-136 / docs/08 §9). */
export function splitAction(raw: string): { id: string; action: string } {
  const i = raw.lastIndexOf(':');
  return i <= 0 ? { id: raw, action: '' } : { id: raw.slice(0, i), action: raw.slice(i + 1) };
}
export function noRoute(method: string, path: string): never { throw new PlatformError('NOT_FOUND', `no route ${method} ${path}`); }
