/**
 * Auth + security-header helpers shared by middleware (edge runtime) and server code. Pure, Web APIs only.
 *
 * Modes (`MSN_CONSOLE_AUTH_MODE`):
 *  - `dev`: no login; the server uses `MSN_DEV_TOKEN` (a platform `MSN_AUTH_DEV_TOKENS` token) — refused when MSN_ENV=prod.
 *  - `oidc` (default): the `msn_session` httpOnly cookie holds a platform session token (`msnses.…`, set by the SSO
 *    authorization-code + PKCE flow in app/api/auth/*), an OIDC access token (JWT) or, in local/dev only, a dev token.
 *    The platform verifies it on every call (server-side session store: max age, idle timeout, revocation).
 * The bearer token never reaches the browser: client components call `/api/trpc`, which adds it server-side.
 */
import { can, rolesSatisfy, type Principal } from './permissions';

export type AuthMode = 'dev' | 'oidc';
export interface SessionInfo {
  mode: AuthMode; token?: string; subject: string; tenant: string | null; roles: string[];
  /** Stable principal id (platform subject); `subject` may be a display name. */ principalId?: string;
  /** Roles bound on individual projects (platform role bindings with a projectId), resolved via /v1/auth/me. */
  projectRoles?: Record<string, string[]>;
}
export type Env = Record<string, string | undefined>;

export const SESSION_COOKIE = 'msn_session';
export const PUBLIC_PATHS = ['/api/healthz', '/api/readyz', '/login', '/api/auth'];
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

/** Short-lived httpOnly cookie binding the OIDC `state` to this browser (checked on /api/auth/callback). */
export const OIDC_STATE_COOKIE = 'msn_oidc_state';
/** Opaque platform credentials (console sessions `msnses.…`, API tokens) — not JWTs, resolved via the platform. */
export const isOpaqueCredential = (t: string | undefined) => !!t && /^msn(ses|pat)\.[A-Za-z0-9_-]+\.[a-z]{2,5}_[0-9a-z]{26}\.[A-Za-z0-9_-]{40,64}$/.test(t);
/**
 * Dev-token sign-in on the login page (paste an MSN_AUTH_DEV_TOKENS token): only when MSN_ENV is local/dev/test,
 * or unset outside a production build. Never in staging/prod.
 */
export function devLoginAllowed(env: Env): boolean {
  if (env.MSN_ENV) return ['local', 'dev', 'test'].includes(env.MSN_ENV);
  return env.NODE_ENV !== 'production';
}

type WithRoles = Principal | null | undefined;
/** Any of `roles`, with the platform's implication rules (admin ⊃ lead ⊃ member, admin ⊃ approver, platform-admin ⊃ all). */
export const hasRole = (s: WithRoles, ...roles: string[]) => !!s && rolesSatisfy(s.roles, roles);
export const isAdmin = (s: WithRoles) => hasRole(s, 'admin');
/** Mirror the platform's guards via lib/permissions (UI hints only; the platform enforces). `projectId` adds project roles. */
export const canWrite = (s: WithRoles, projectId?: string | null) => can(s, 'work.write', projectId);
export const canApprove = (s: WithRoles, projectId?: string | null) => can(s, 'specs.approve', projectId);
export const canManageProjects = (s: WithRoles, projectId?: string | null) => can(s, 'projects.manage', projectId);
export const canDeleteProjects = (s: WithRoles, projectId?: string | null) => can(s, 'projects.delete', projectId);
export const canAudit = (s: WithRoles) => can(s, 'audit.reconstruct');

/**
 * Strict CSP with a per-request nonce. `style-src 'unsafe-inline'` is needed for React `style` attributes only.
 * `upgrade-insecure-requests` is added only when served over TLS (staging/prod), so `next start` on plain-HTTP localhost works.
 */
/** `frame-src` source for live previews (`<id>.<MSN_PREVIEW_DOMAIN>`, each its own origin); null when unset or malformed. */
export function previewFrameSource(domain: string | undefined): string | null {
  const d = (domain ?? '').trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) ? `https://*.${d}` : null;
}

export function buildCsp(nonce: string, dev = false, upgradeInsecure = !dev, previewDomain?: string): string {
  const preview = previewFrameSource(previewDomain);
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    // plugin logos: GitHub avatars (github.com/<owner>.png redirects to avatars.githubusercontent.com) and vendor site icons
    "img-src 'self' data: blob: https://github.com https://avatars.githubusercontent.com https://www.google.com https://*.gstatic.com",
    "font-src 'self'",
    `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
    // the code browser frames live previews, which run on their own origin
    `frame-src 'self'${preview ? ` ${preview}` : ''}`,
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
