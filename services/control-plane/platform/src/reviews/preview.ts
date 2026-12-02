/**
 * Preview / staging URL of a change (ReviewRequest.preview_url): when known, the Code Review Agent runs its DAST probe
 * suite against it and reports a `dast` check (G4 watched method). Unknown ⇒ no dast check (never a pass).
 *
 * Source: the project's non-production deployment environments (deploy.environments, under RLS). An environment's
 * `target_config` may name `previewUrlTemplate` (per work item, `{work_item_id}` / `{workItemId}` substituted) or a
 * fixed `previewUrl` / `url` / `baseUrl`. Staging wins over development / custom; production is never probed.
 */
import type { Db } from '../db/db.js';

export interface PreviewTarget { projectId: string; workItemId: string | null }
export type PreviewUrlResolver = (tenantId: string, target: PreviewTarget) => Promise<string | null>;

export interface PreviewEnvironment { kind: string; position: number; targetConfig: Record<string, unknown> }

const KIND_RANK: Record<string, number> = { staging: 0, development: 1, custom: 2 };

/** Only absolute http(s) URLs are handed to the DAST probe. */
export function safeHttpUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch { return null; }
}

/** Picks the preview URL of a change from its project's environments (pure; see module doc). */
export function pickPreviewUrl(envs: readonly PreviewEnvironment[], workItemId: string | null): string | null {
  const candidates = envs.filter((e) => e.kind in KIND_RANK).sort((a, b) => KIND_RANK[a.kind]! - KIND_RANK[b.kind]! || a.position - b.position);
  for (const e of candidates) {
    const tc = e.targetConfig ?? {};
    const tpl = typeof tc.previewUrlTemplate === 'string' ? tc.previewUrlTemplate : '';
    if (tpl && workItemId) {
      const u = safeHttpUrl(tpl.replaceAll('{work_item_id}', encodeURIComponent(workItemId)).replaceAll('{workItemId}', encodeURIComponent(workItemId)));
      if (u) return u;
    }
    for (const k of ['previewUrl', 'url', 'baseUrl'] as const) {
      const u = safeHttpUrl(tc[k]);
      if (u) return u;
    }
  }
  return null;
}

/** Resolver over deploy.environments (tenant-scoped, RLS); any failure ⇒ null (no dast check). */
export function dbPreviewUrlResolver(db: Db): PreviewUrlResolver {
  return async (tenantId, t) => {
    try {
      const rows = await db.withTenant(tenantId, async (tx) => (await tx.query<{ kind: string; position: number; target_config: Record<string, unknown> | null }>(
        `SELECT kind, position, target_config FROM deploy.environments WHERE project_id = $1 AND archived_at IS NULL AND kind <> 'production'`, [t.projectId])).rows);
      return pickPreviewUrl(rows.map((r) => ({ kind: r.kind, position: Number(r.position), targetConfig: r.target_config ?? {} })), t.workItemId);
    } catch { return null; }
  };
}
