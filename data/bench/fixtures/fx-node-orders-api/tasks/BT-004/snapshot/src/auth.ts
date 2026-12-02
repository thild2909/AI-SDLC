import { header, type Request } from './http.ts';

/** "Auth plugin": every /v1 request must carry x-tenant-id; returns the tenant or null (→ 401). */
export function requireTenant(req: Request): string | null {
  const t = header(req, 'x-tenant-id');
  return t && /^[\w-]{1,64}$/.test(t) ? t : null;
}
