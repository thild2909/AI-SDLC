/**
 * Server-only calls to the platform's sign-in API (/v1/auth/*) used by the login pages and app/api/auth route
 * handlers. Tokens never reach the browser except as the httpOnly session cookie.
 */
import { readEnv } from './env';

export interface WhoAmI {
  tenantId: string; subject: string; userId: string | null; email: string | null; displayName: string; roles: string[];
  /** Roles bound per project (`{ projectId: roles[] }`); absent on older platforms. */ projectRoles?: Record<string, string[]>;
  credential: string | null; sessionExpiresAt: string | null; isAdmin: boolean;
}
export interface PlatformProblem { status: number; detail: string; code?: string; reason?: string; errors?: unknown }

export class PlatformAuthError extends Error {
  constructor(readonly problem: PlatformProblem) { super(problem.detail); }
}

async function call<T>(path: string, init: { method?: string; body?: unknown; token?: string; userAgent?: string } = {}): Promise<T> {
  const env = readEnv();
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.userAgent) headers['user-agent'] = init.userAgent.slice(0, 300);
  let res: Response;
  try {
    res = await fetch(`${env.MSN_PLATFORM_URL}${path}`, { method: init.method ?? 'GET', headers, cache: 'no-store', signal: AbortSignal.timeout(env.MSN_UPSTREAM_TIMEOUT_MS), ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) });
  } catch {
    throw new PlatformAuthError({ status: 503, detail: 'The platform API could not be reached.' });
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new PlatformAuthError({ status: res.status, detail: typeof json.detail === 'string' ? json.detail : `HTTP ${res.status}`, ...(typeof json.code === 'string' ? { code: json.code } : {}), ...(typeof json.reason === 'string' ? { reason: json.reason } : {}), ...(json.errors !== undefined ? { errors: json.errors } : {}) });
  return json as T;
}

export async function platformWhoAmI(token: string): Promise<WhoAmI | null> {
  try { return await call<WhoAmI>('/v1/auth/me', { token }); } catch (e) {
    if (e instanceof PlatformAuthError && (e.problem.status === 401 || e.problem.status === 403)) return null;
    throw e;
  }
}
export const ssoInfo = (tenant: string) => call<{ tenantId: string; ssoEnabled: boolean; provider: string | null; passwordLogin?: boolean }>(`/v1/auth/sso/info?tenant=${encodeURIComponent(tenant)}`);
export const ssoStart = (body: { tenant: string; redirectUri: string; returnTo?: string; invitationToken?: string }) =>
  call<{ authorizationUrl: string; state: string; expiresAt: string }>('/v1/auth/sso/start', { method: 'POST', body });
export type CallbackResult =
  | { purpose: 'login'; tenantId: string; sessionToken: string; sessionId: string; expiresAt: string; returnTo: string | null; userId: string }
  | { purpose: 'test'; tenantId: string; ok: boolean; detail: Record<string, unknown> };
export const ssoCallback = (body: { state: string; code?: string; error?: string; errorDescription?: string }, userAgent?: string) =>
  call<CallbackResult>('/v1/auth/sso/callback', { method: 'POST', body, ...(userAgent ? { userAgent } : {}) });
export const invitationInfo = (token: string) => call<{ tenantId: string; email: string | null; ssoEnabled: boolean; provider: string | null; passwordLogin: boolean; minPasswordLength: number }>('/v1/auth/invitations/info', { method: 'POST', body: { token } });
export interface SessionGrant { tenantId: string; userId: string; sessionToken: string; expiresAt: string }
export const acceptInvitation = (token: string, userAgent?: string, password?: string) =>
  call<SessionGrant>('/v1/auth/invitations/accept', { method: 'POST', body: { token, ...(password ? { password } : {}) }, ...(userAgent ? { userAgent } : {}) });
/**
 * Password sign-in (tenant policy permitting). Without `tenant` the platform finds the organization from the e-mail;
 * 409 ORG_CHOICE_REQUIRED (`errors.organizations`) when the password matches in several. Other failures: generic 401; 429.
 */
export const passwordLogin = (body: { tenant?: string; email: string; password: string }, userAgent?: string) =>
  call<SessionGrant>('/v1/auth/password/login', { method: 'POST', body, ...(userAgent ? { userAgent } : {}) });
export const passwordResetInfo = (token: string) => call<{ tenantId: string; email: string | null; minPasswordLength: number }>('/v1/auth/password/reset/info', { method: 'POST', body: { token } });
export const completePasswordReset = (token: string, password: string, userAgent?: string) =>
  call<SessionGrant>('/v1/auth/password/reset', { method: 'POST', body: { token, password }, ...(userAgent ? { userAgent } : {}) });
export const platformLogout = (token: string) => call<{ revoked: boolean }>('/v1/auth/logout', { method: 'POST', token });

/** Public base URL of the console: MSN_CONSOLE_URL, else the request origin. */
export function consoleOrigin(reqUrl: string): string {
  const env = readEnv();
  return env.MSN_CONSOLE_URL ?? new URL(reqUrl).origin;
}
export const callbackUri = (reqUrl: string) => `${consoleOrigin(reqUrl)}/api/auth/callback`;

/** Cookie attributes for the session / state cookies (Secure whenever the console is served over https). */
export function cookieBase(reqUrl: string) {
  const secure = consoleOrigin(reqUrl).startsWith('https://');
  return { httpOnly: true, sameSite: 'lax' as const, secure, path: '/' };
}
export function sessionMaxAge(expiresAt: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!expiresAt) return undefined;
  const s = Math.floor((new Date(expiresAt).getTime() - nowMs) / 1000);
  return s > 0 ? s : 0;
}
