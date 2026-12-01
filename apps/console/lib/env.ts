/** Typed server configuration from env (zod). Server-only: never import from client components. */
import { z } from 'zod';

const Url = z.string().url().transform((u) => u.replace(/\/+$/, ''));

export const ConsoleEnv = z.object({
  MSN_ENV: z.enum(['local', 'dev', 'test', 'staging', 'prod']).default('local'),
  MSN_PLATFORM_URL: Url.default('http://localhost:8080'),
  MSN_AI_URL: Url.optional(),
  MSN_CONSOLE_AUTH_MODE: z.enum(['dev', 'oidc']).default('oidc'),
  MSN_DEV_TOKEN: z.string().optional(),
  MSN_DEV_SUBJECT: z.string().optional(),
  MSN_DEV_TENANT: z.string().optional(),
  MSN_DEV_ROLES: z.string().optional(),
  MSN_OIDC_ISSUER: z.string().optional(),
  MSN_OIDC_TENANT_CLAIM: z.string().default('msn_tenant'),
  MSN_OIDC_ROLES_CLAIM: z.string().default('roles'),
  /** Public origin of the console (OIDC redirect URI base); default: the request origin. */
  MSN_CONSOLE_URL: Url.optional(),
  /** Tenant pre-filled on the sign-in page. */
  MSN_CONSOLE_TENANT: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).optional(),
  MSN_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
}).superRefine((e, ctx) => {
  if (e.MSN_CONSOLE_AUTH_MODE === 'dev' && e.MSN_ENV === 'prod') ctx.addIssue({ code: 'custom', path: ['MSN_CONSOLE_AUTH_MODE'], message: 'dev auth mode is refused when MSN_ENV=prod' });
});
export type ConsoleEnv = z.infer<typeof ConsoleEnv>;

export function readEnv(env: Record<string, string | undefined> = process.env): ConsoleEnv {
  // empty strings count as unset
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  return withLocalDefaults(ConsoleEnv.parse(clean));
}
/**
 * Local / dev stack defaults (tools/devstack.py ports): the AI service HTTP API listens on :8090. Without this an unset
 * MSN_AI_URL silently disabled /memory and /agents. staging / prod must set it explicitly (no default there).
 */
export const LOCAL_AI_URL = 'http://localhost:8090';
function withLocalDefaults(e: ConsoleEnv): ConsoleEnv {
  if (!e.MSN_AI_URL && (e.MSN_ENV === 'local' || e.MSN_ENV === 'dev')) return { ...e, MSN_AI_URL: LOCAL_AI_URL };
  return e;
}

export function envError(env: Record<string, string | undefined> = process.env): string | null {
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const r = ConsoleEnv.safeParse(clean);
  return r.success ? null : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}
