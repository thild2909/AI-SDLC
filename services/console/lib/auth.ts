/**
 * Auth + security-header helpers shared by middleware (edge runtime) and server code. Pure, Web APIs only.
 *
 * Modes (`MSN_CONSOLE_AUTH_MODE`):
 *  - `dev`: no login; the server uses `MSN_DEV_TOKEN` (a platform `MSN_AUTH_DEV_TOKENS` token) — refused when MSN_ENV=prod.
 *  - `oidc` (default, placeholder): the `msn_session` httpOnly cookie holds the OIDC access token; the platform verifies it
 *    on every call. The authorization-code + PKCE flow that sets the cookie is not implemented yet (README "Gaps").
 * The bearer token never reaches the browser: client components call `/api/trpc`, which adds it server-side.
 */
export type AuthMode = 'dev' | 'oidc';
export interface SessionInfo { mode: AuthMode; token?: string; subject: string; tenant: string | null; roles: string[] }
export type Env = Record<string, string | undefined>;

export const SESSION_COOKIE = 'msn_session';
export const PUBLIC_PATHS = ['/api/healthz', '/api/readyz', '/login'];
export const isPublicPath = (p: string) => PUBLIC_PATHS.some((x) => p === x || p.startsWith(`${x}/`));

export function authMode(env: Env): AuthMode {
  return env.MSN_CONSOLE_AUTH_MODE === 'dev' ? 'dev' : 'oidc';
}
/** Dev auth is refused in prod regardless of other settings. */
export function authConfigError(env: Env): string | null {
  if (authMode(env) === 'dev' && env.MSN_ENV === 'prod') return 'dev auth mode is not allowed when MSN_ENV=prod';
  return null;
}

export const parseRoles = (s: string | undefined) => (s ?? '').split(/[\s,|]+/).map((r) => r.trim()).filter(Boolean);

/**
 * Decode (NOT verify) a JWT payload to show subject/roles in the UI. The platform verifies the token on every call;
 * the console never authorises anything on this basis alone (it only hides controls).
 */
export function decodeJwtClaims(token: string, tenantClaim = 'msn_tenant', rolesClaim = 'roles'): { sub?: string; tenant?: string; roles: string[]; exp?: number } | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
    const json = JSON.parse(atob(b64)) as Record<string, unknown>;
    const raw = json[rolesClaim] ?? json.groups ?? [];
    const roles = Array.isArray(raw) ? raw.filter((r): r is string => typeof r === 'string') : typeof raw === 'string' ? parseRoles(raw) : [];
    const out: { sub?: string; tenant?: string; roles: string[]; exp?: number } = { roles };
    if (typeof json.sub === 'string') out.sub = json.sub;
    if (typeof json[tenantClaim] === 'string') out.tenant = json[tenantClaim] as string;
    if (typeof json.exp === 'number') out.exp = json.exp;
    return out;
  } catch { return null; }
}

export function sessionFrom(env: Env, cookieValue: string | undefined, nowMs = Date.now()): SessionInfo | null {
  if (authConfigError(env)) return null;
  if (authMode(env) === 'dev') {
    const s: SessionInfo = { mode: 'dev', subject: env.MSN_DEV_SUBJECT ?? 'dev-user', tenant: env.MSN_DEV_TENANT ?? null, roles: parseRoles(env.MSN_DEV_ROLES ?? 'viewer') };
    if (env.MSN_DEV_TOKEN) s.token = env.MSN_DEV_TOKEN;
    return s;
  }
  if (!cookieValue) return null;
  const claims = decodeJwtClaims(cookieValue, env.MSN_OIDC_TENANT_CLAIM, env.MSN_OIDC_ROLES_CLAIM);
  if (claims?.exp !== undefined && claims.exp * 1000 < nowMs) return null;
  return { mode: 'oidc', token: cookieValue, subject: claims?.sub ?? 'unknown', tenant: claims?.tenant ?? null, roles: claims?.roles ?? [] };
}

export const hasRole = (s: Pick<SessionInfo, 'roles'> | null | undefined, ...roles: string[]) => !!s && roles.some((r) => s.roles.includes(r));
export const isAdmin = (s: Pick<SessionInfo, 'roles'> | null | undefined) => hasRole(s, 'admin', 'platform-admin');
/** Mirrors the platform's tRPC role guards (UI hints only; the platform enforces). */
export const canWrite = (s: Pick<SessionInfo, 'roles'> | null | undefined) => hasRole(s, 'member', 'lead', 'approver', 'admin');
export const canApprove = (s: Pick<SessionInfo, 'roles'> | null | undefined) => hasRole(s, 'approver', 'lead', 'admin');
export const canManageProjects = (s: Pick<SessionInfo, 'roles'> | null | undefined) => hasRole(s, 'lead', 'admin');
export const canAudit = (s: Pick<SessionInfo, 'roles'> | null | undefined) => hasRole(s, 'lead', 'admin', 'auditor');

/**
 * Strict CSP with a per-request nonce. `style-src 'unsafe-inline'` is needed for React `style` attributes only.
 * `upgrade-insecure-requests` is added only when served over TLS (staging/prod), so `next start` on plain-HTTP localhost works.
 */
export function buildCsp(nonce: string, dev = false, upgradeInsecure = !dev): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(upgradeInsecure ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/** CSRF guard for the tRPC proxy: mutations must come from the console's own origin. */
export function isSameOrigin(method: string, origin: string | null, secFetchSite: string | null, host: string | null): boolean {
  if (method === 'GET' || method === 'HEAD') return true;
  if (secFetchSite) return secFetchSite === 'same-origin';
  if (!origin || !host) return false;
  try { return new URL(origin).host === host; } catch { return false; }
}
