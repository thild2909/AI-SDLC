/**
 * Administration UI logic (pure; shared by server and client components, unit-tested in test/admin.test.ts).
 * The platform enforces every rule; these helpers only shape forms, labels and hints.
 */
import type { Tone } from './status';

export const ADMIN_TABS = [
  { id: 'users', label: 'Users', group: 'People', hint: 'Invite people, set roles and manage access.' },
  { id: 'teams', label: 'Teams', group: 'People', hint: 'Group users and give roles to a whole team.' },
  { id: 'roles', label: 'Roles & permissions', group: 'People', hint: 'What each role is allowed to do.' },
  { id: 'sso', label: 'Sign-in & SSO', group: 'Access', hint: 'Password rules and single sign-on.' },
  { id: 'tokens', label: 'API tokens', group: 'Access', hint: 'Tokens for scripts, CI and service accounts.' },
  { id: 'integrations', label: 'Integrations', group: 'System', hint: 'Connect Jira, GitHub and other tools.' },
  { id: 'audit', label: 'Audit log', group: 'System', hint: 'Every admin change, newest first.' },
] as const;
export type AdminTab = (typeof ADMIN_TABS)[number]['id'];
export const parseAdminTab = (v: string | undefined | null): AdminTab => (ADMIN_TABS.some((t) => t.id === v) ? (v as AdminTab) : 'users');

export const ROLE_OPTIONS = ['viewer', 'member', 'lead', 'approver', 'admin', 'auditor'] as const;
export type RoleOption = (typeof ROLE_OPTIONS)[number];

export const userStatusTone = (s: string): Tone => (s === 'active' ? 'ok' : s === 'invited' ? 'warn' : s === 'deactivated' ? 'muted' : 'warn');
export const healthTone = (s: string): Tone => (s === 'healthy' ? 'ok' : s === 'unhealthy' ? 'bad' : 'warn');
export const tokenTone = (s: string): Tone => (s === 'active' ? 'ok' : s === 'revoked' ? 'muted' : 'bad');

/** "role" or "role @ project" label for a binding. */
export const bindingLabel = (b: { role: string; projectId: string | null }) => (b.projectId ? `${b.role} @ ${b.projectId}` : b.role);

/** Absolute invitation link the admin can copy (the token is in the fragment-free query; the page POSTs it). */
export const invitationLink = (origin: string, token: string) => `${origin.replace(/\/+$/, '')}/login/invite?token=${encodeURIComponent(token)}`;

/** Parse a JSON object typed in a textarea. */
export function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'must be a JSON object' };
    return { ok: true, value: v as Record<string, unknown> };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'invalid JSON' }; }
}

/** Comma / whitespace / newline separated list. */
export const parseList = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

export const INTEGRATION_KINDS = ['github_app', 'gitlab', 'github_actions', 'jira', 'slack_webhook', 'mcp_server'] as const;
export type IntegrationKindOption = (typeof INTEGRATION_KINDS)[number];
export const INTEGRATION_INFO: Record<IntegrationKindOption, { label: string; category: string; secretLabel: string | null; configTemplate: Record<string, unknown> }> = {
  github_app: { label: 'GitHub App', category: 'Git provider', secretLabel: 'Private key (PEM)', configTemplate: { appId: '123456', installationId: 7890123, apiBaseUrl: 'https://api.github.com' } },
  gitlab: { label: 'GitLab', category: 'Git provider', secretLabel: 'Access token', configTemplate: { baseUrl: 'https://gitlab.com', projectPath: 'group/project' } },
  github_actions: { label: 'GitHub Actions', category: 'CI', secretLabel: null, configTemplate: { githubAppIntegrationId: 'int_…', repository: 'owner/repo' } },
  jira: { label: 'Jira', category: 'Issue tracker', secretLabel: 'API token', configTemplate: { baseUrl: 'https://your-site.atlassian.net', authKind: 'basic', email: 'bot@example.com' } },
  slack_webhook: { label: 'Slack webhook', category: 'Chat', secretLabel: 'Incoming-webhook URL', configTemplate: { channelLabel: '#engineering' } },
  mcp_server: { label: 'MCP server', category: 'MCP', secretLabel: 'Bearer token (optional)', configTemplate: { serverName: 'docs', url: 'https://mcp.example.com/mcp', trust: 'low' } },
};

/** SSO form → platform input. Throws a readable error for client-side problems. */
export interface SsoFormValues { enabled: boolean; issuer: string; clientId: string; clientSecret: string; clearSecret: boolean; scopes: string; redirectUris: string; claimsMapping: string; maxAgeMin: string; idleMin: string }
export function buildSsoInput(v: SsoFormValues, expectedVersion: number | undefined) {
  const mapping = parseJsonObject(v.claimsMapping);
  if (!mapping.ok) throw new Error(`Claims mapping: ${mapping.error}`);
  const maxAgeSec = Math.round(Number(v.maxAgeMin) * 60); const idleTimeoutSec = Math.round(Number(v.idleMin) * 60);
  if (!Number.isFinite(maxAgeSec) || !Number.isFinite(idleTimeoutSec) || maxAgeSec <= 0 || idleTimeoutSec <= 0) throw new Error('Session limits must be positive numbers of minutes');
  if (idleTimeoutSec > maxAgeSec) throw new Error('Idle timeout cannot exceed the maximum session age');
  return {
    enabled: v.enabled, issuer: v.issuer.trim(), clientId: v.clientId.trim(),
    ...(v.clearSecret ? { clientSecret: null } : v.clientSecret ? { clientSecret: v.clientSecret } : {}),
    scopes: parseList(v.scopes), redirectUris: parseList(v.redirectUris), claimsMapping: mapping.value,
    sessionPolicy: { maxAgeSec, idleTimeoutSec }, ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  };
}

export const DEFAULT_CLAIMS_MAPPING = {
  subjectClaim: 'sub', emailClaim: 'email', nameClaim: 'name', groupsClaim: 'groups', requireEmailVerified: true,
  allowedEmailDomains: [], autoProvision: false, defaultRoles: [], groupMappings: [{ group: 'engineering', team: 'Engineering', roles: [{ role: 'member' }] }],
};

/** Group audit entries per day (newest first) for the audit tab. */
export function groupByDay<T extends { at: string }>(items: readonly T[]): Array<{ day: string; items: T[] }> {
  const out: Array<{ day: string; items: T[] }> = [];
  for (const it of items) {
    const day = it.at.slice(0, 10);
    const last = out.at(-1);
    if (last?.day === day) last.items.push(it); else out.push({ day, items: [it] });
  }
  return out;
}

/** Human label for an audit action (`user_invited` → "User invited"). */
export const actionLabel = (a: string) => a.charAt(0).toUpperCase() + a.slice(1).replace(/_/g, ' ');

/** Same-origin relative path only (open-redirect guard for `next` / `returnTo`). */
export const safeReturnTo = (v: string | null | undefined, fallback = '/') => (v && /^\/(?![/\\])[^\s]*$/.test(v) ? v : fallback);
