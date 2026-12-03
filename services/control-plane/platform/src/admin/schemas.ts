/**
 * Typed schemas (zod) for admin data stored as JSON: SSO claims mapping, session policy, integration configs; and
 * the admin API inputs. Every JSON column is parsed with these schemas on write AND on read.
 */
import { z } from 'zod';
import { ROLES } from './permissions.js';

export const RoleSchema = z.enum(ROLES);
const Name = z.string().trim().min(1).max(120);
const ProjectId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const HttpsUrl = z.string().url().max(2000).refine((u) => /^https:\/\//i.test(u) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(u), 'must be https (http only for localhost)');

// ------------------------------------------------------------------ SSO
export const RoleGrantSchema = z.object({ role: RoleSchema, projectId: ProjectId.optional() }).strict();

export const ClaimsMappingSchema = z.object({
  subjectClaim: z.string().min(1).default('sub'),
  emailClaim: z.string().min(1).default('email'),
  nameClaim: z.string().min(1).default('name'),
  groupsClaim: z.string().min(1).default('groups'),
  /** Refuse logins whose `email_verified` claim is not true. */
  requireEmailVerified: z.boolean().default(true),
  /** If non-empty, only these e-mail domains may sign in. */
  allowedEmailDomains: z.array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i).transform((s) => s.toLowerCase())).max(50).default([]),
  /** Create a user on first SSO login (otherwise only invited/existing users may sign in). */
  autoProvision: z.boolean().default(false),
  /** Roles bound (source = sso) to every SSO user, tenant-wide unless projectId is set. */
  defaultRoles: z.array(RoleGrantSchema).max(20).default([]),
  /** IdP group → team membership and/or roles (source = sso; re-synced on every login). */
  groupMappings: z.array(z.object({ group: z.string().min(1).max(256), team: Name.optional(), roles: z.array(RoleGrantSchema).max(20).default([]) }).strict()).max(200).default([]),
}).strict();
export type ClaimsMapping = z.infer<typeof ClaimsMappingSchema>;

export const SessionPolicySchema = z.object({
  maxAgeSec: z.number().int().min(300).max(30 * 86_400).default(12 * 3600),
  idleTimeoutSec: z.number().int().min(60).max(30 * 86_400).default(3600),
}).strict().refine((p) => p.idleTimeoutSec <= p.maxAgeSec, { message: 'idleTimeoutSec must be ≤ maxAgeSec', path: ['idleTimeoutSec'] });
export type SessionPolicy = z.infer<typeof SessionPolicySchema>;

export const PutSsoConfigInput = z.object({
  enabled: z.boolean(),
  issuer: HttpsUrl,
  clientId: z.string().min(1).max(256),
  /** Write-only. Omit to keep the stored secret; `null` removes it (public client, PKCE only). */
  clientSecret: z.string().min(1).max(4096).nullable().optional(),
  scopes: z.array(z.string().regex(/^[\x21-\x7e]{1,64}$/)).max(20).default(['openid', 'email', 'profile']).refine((s) => s.includes('openid'), 'scopes must include openid'),
  redirectUris: z.array(HttpsUrl).min(1).max(10),
  claimsMapping: ClaimsMappingSchema,
  sessionPolicy: SessionPolicySchema,
  expectedVersion: z.number().int().min(0).optional(),
}).strict();

// ------------------------------------------------------------------ integrations
export const INTEGRATION_KINDS = ['github_app', 'gitlab', 'github_actions', 'jira', 'slack_webhook', 'mcp_server'] as const;
export type IntegrationKind = (typeof INTEGRATION_KINDS)[number];

const Repo = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'owner/repo');
export const IntegrationConfigSchemas = {
  github_app: z.object({ appId: z.string().regex(/^\d{1,12}$/), installationId: z.number().int().positive().optional(), apiBaseUrl: HttpsUrl.default('https://api.github.com'), owner: z.string().max(100).optional() }).strict(),
  gitlab: z.object({ baseUrl: HttpsUrl.default('https://gitlab.com'), projectPath: z.string().max(300).optional() }).strict(),
  github_actions: z.object({ githubAppIntegrationId: z.string().regex(/^int_[0-9a-z]{26}$/), repository: Repo, defaultWorkflow: z.string().max(200).optional() }).strict(),
  jira: z.object({ baseUrl: HttpsUrl, authKind: z.enum(['basic', 'bearer']).default('basic'), email: z.string().email().optional() }).strict()
    .refine((c) => c.authKind !== 'basic' || !!c.email, { message: 'email is required for basic auth', path: ['email'] }),
  slack_webhook: z.object({ channelLabel: z.string().max(80).optional() }).strict(),
  /** HTTP (Streamable HTTP) MCP servers only: a tenant can never make the gateway spawn a local process. */
  mcp_server: z.object({ serverName: z.string().regex(/^[a-z0-9_]{1,40}$/), url: HttpsUrl, trust: z.enum(['high', 'medium', 'low']).default('low'), toolAllowlist: z.array(z.string().max(120)).max(200).optional(), timeoutMs: z.number().int().min(100).max(120_000).optional(),
    // header that carries the secret: `authorization` (default, sent as `Bearer <secret>`) or a vendor header sent raw (e.g. X-Figma-Token)
    authHeader: z.string().regex(/^(authorization|x-[a-z0-9-]{1,60})$/i).optional() }).strict(),
} as const satisfies Record<IntegrationKind, z.ZodTypeAny>;

/** What the write-only secret is for each kind (and whether one is required to enable the integration). */
export const INTEGRATION_SECRETS: Record<IntegrationKind, { required: boolean; label: string | null }> = {
  github_app: { required: true, label: 'GitHub App private key (PEM)' },
  gitlab: { required: true, label: 'GitLab access token' },
  github_actions: { required: false, label: null },
  jira: { required: true, label: 'Jira API token' },
  slack_webhook: { required: true, label: 'Slack incoming-webhook URL' },
  mcp_server: { required: false, label: 'Bearer token (optional)' },
};

export function parseIntegrationConfig(kind: IntegrationKind, config: unknown) {
  return IntegrationConfigSchemas[kind].parse(config ?? {}) as Record<string, unknown>;
}

export function validateSecret(kind: IntegrationKind, secret: string) {
  if (kind === 'github_app' && !/-----BEGIN (RSA )?PRIVATE KEY-----/.test(secret)) throw new z.ZodError([{ code: 'custom', path: ['secret'], message: 'expected a PEM private key' }]);
  if (kind === 'slack_webhook' && !/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/.test(secret)) throw new z.ZodError([{ code: 'custom', path: ['secret'], message: 'expected https://hooks.slack.com/services/…' }]);
  if (kind === 'github_actions') throw new z.ZodError([{ code: 'custom', path: ['secret'], message: 'github_actions uses the linked GitHub App credentials' }]);
}

export const CreateIntegrationInput = z.object({
  kind: z.enum(INTEGRATION_KINDS), name: Name, config: z.record(z.unknown()).default({}),
  /** Write-only secret material (never stored in plaintext, never returned). */
  secret: z.string().min(1).max(16_384).optional(),
}).strict();
export const UpdateIntegrationInput = z.object({
  id: z.string(), name: Name.optional(), config: z.record(z.unknown()).optional(),
  secret: z.string().min(1).max(16_384).nullable().optional(), expectedVersion: z.number().int().min(1).optional(),
}).strict();

// ------------------------------------------------------------------ users / teams / roles / tokens
export const InviteUserInput = z.object({
  email: z.string().trim().toLowerCase().pipe(z.string().email().max(320)),
  displayName: Name,
  roles: z.array(RoleGrantSchema).max(20).default([]),
  teamIds: z.array(z.string()).max(50).default([]),
}).strict();
export const ProfileInput = z.object({
  displayName: Name.optional(),
  title: z.string().max(120).optional(),
  timezone: z.string().max(64).optional(),
}).strict();
export const CreateTeamInput = z.object({ name: Name, description: z.string().max(1000).default('') }).strict();
export const BindingInput = z.object({ subjectKind: z.enum(['user', 'team']), subjectId: z.string().min(1), role: RoleSchema, projectId: ProjectId.optional() }).strict();
export const CreateApiTokenInput = z.object({
  name: Name,
  /** Owner: an existing user/service account id; or create a service account with this name. */
  ownerUserId: z.string().optional(),
  serviceAccountName: Name.optional(),
  scopes: z.array(RoleSchema).min(1).max(6),
  expiresInDays: z.number().int().min(1).max(366).nullable().default(90),
}).strict().refine((x) => !!x.ownerUserId !== !!x.serviceAccountName, 'give exactly one of ownerUserId / serviceAccountName');
export const AuditQuery = z.object({ limit: z.number().int().min(1).max(500).default(100), before: z.string().optional(), targetKind: z.string().max(40).optional() }).strict();

// ------------------------------------------------------------------ password sign-in (password.service.ts)
/** Passwords are length-checked against the tenant policy server-side; this only bounds the input. */
export const PasswordValue = z.string().min(1).max(256);
export const PutAuthPolicyInput = z.object({
  passwordLogin: z.boolean(),
  minPasswordLength: z.number().int().min(8).max(128).default(12),
  lockoutThreshold: z.number().int().min(3).max(50).default(5),
  lockoutSec: z.number().int().min(60).max(86_400).default(900),
  expectedVersion: z.number().int().min(0).optional(),
}).strict();
export const ActivityQuery = z.object({ days: z.number().int().min(7).max(371).default(365), tz: z.string().max(64).optional() }).strict();
export const ChangePasswordInput = z.object({ currentPassword: PasswordValue.optional(), newPassword: PasswordValue }).strict();
