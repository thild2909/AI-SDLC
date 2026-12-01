/** Claims mapping (pure): validated ID-token claims + tenant ClaimsMapping → identity, teams and roles. */
import { PlatformError } from '../common/errors.js';
import type { Role } from './permissions.js';
import type { ClaimsMapping } from './schemas.js';

export interface MappedIdentity {
  subject: string; email: string | null; emailVerified: boolean; displayName: string; groups: string[];
  teams: string[]; roles: Array<{ role: Role; projectId?: string | undefined }>;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** Dotted paths are supported for nested claims (e.g. `realm_access.roles` in Keycloak). */
export function claimAt(claims: Record<string, unknown>, path: string): unknown {
  if (path in claims) return claims[path];
  let cur: unknown = claims;
  for (const p of path.split('.')) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[p] : undefined;
  return cur;
}

export function mapClaims(claims: Record<string, unknown>, m: ClaimsMapping): MappedIdentity {
  const subject = str(claimAt(claims, m.subjectClaim));
  if (!subject) throw new PlatformError('NEED_LOGIN', `ID token has no ${m.subjectClaim} claim`);
  const email = str(claimAt(claims, m.emailClaim))?.toLowerCase() ?? null;
  const ev = claimAt(claims, 'email_verified');
  const emailVerified = ev === true || ev === 'true';
  if (m.requireEmailVerified && email && !emailVerified) throw new PlatformError('NEED_LOGIN', 'e-mail address is not verified by the identity provider');
  if (m.allowedEmailDomains.length) {
    const domain = email?.split('@')[1];
    if (!domain || !m.allowedEmailDomains.includes(domain)) throw new PlatformError('PERMISSION_DENIED', `e-mail domain ${domain ?? '(none)'} is not allowed for this tenant`);
  }
  const rawGroups = claimAt(claims, m.groupsClaim);
  const groups = Array.isArray(rawGroups) ? rawGroups.filter((g): g is string => typeof g === 'string') : typeof rawGroups === 'string' ? rawGroups.split(/[\s,]+/).filter(Boolean) : [];
  const teams = new Set<string>();
  const roles = new Map<string, { role: Role; projectId?: string | undefined }>();
  const add = (r: { role: Role; projectId?: string | undefined }) => roles.set(`${r.role}@${r.projectId ?? '*'}`, r);
  m.defaultRoles.forEach(add);
  for (const gm of m.groupMappings) {
    if (!groups.includes(gm.group)) continue;
    if (gm.team) teams.add(gm.team);
    gm.roles.forEach(add);
  }
  return { subject, email, emailVerified, displayName: str(claimAt(claims, m.nameClaim)) ?? email ?? subject, groups, teams: [...teams], roles: [...roles.values()] };
}
