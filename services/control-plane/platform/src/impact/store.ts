/**
 * PostgreSQL facts for impact analysis and the design → code view (read-only, under RLS): work items with their task
 * ownership paths, project repositories, component → code links (arch.component_links, 0017), the work item's result
 * diff files (`workspace_diff` evidence params.changed_files), design artifacts (`harness_completion` evidence of
 * design tasks) and merged pull requests (`work_item.result_merged` events).
 */
import type { Db, SqlExecutor } from '../db/db.js';
import { iso, json, optStr } from '../common/util.js';

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);

export interface WorkItemImpactFact { workItemId: string; projectId: string; title: string; riskTier: string; ownershipPaths: string[] }
export interface RepoFact { provider: string; externalRef: string }
export interface ComponentLinkFact { componentKey: string; repo: string; paths: string[]; owners: string[] }
export interface DesignFact { evidenceId: string; taskId: string; role: string | null; title: string; ownershipPaths: string[]; summary: string; createdAt: string }
export interface MergedChangeFact { repo: string; sha: string; number: number | null; url: string; mergedAt: string }

export interface ImpactFacts {
  workItems(tenantId: string, ids: readonly string[], tx?: SqlExecutor): Promise<WorkItemImpactFact[]>;
  repositories(tenantId: string, projectId: string, tx?: SqlExecutor): Promise<RepoFact[]>;
  componentLinks(tenantId: string, projectId: string, tx?: SqlExecutor): Promise<ComponentLinkFact[]>;
  /** Files of the work item's latest result diff (empty when none was recorded). */
  changedFiles(tenantId: string, workItemId: string, tx?: SqlExecutor): Promise<string[]>;
  designs(tenantId: string, workItemId: string, tx?: SqlExecutor): Promise<DesignFact[]>;
  mergedChanges(tenantId: string, workItemId: string, tx?: SqlExecutor): Promise<MergedChangeFact[]>;
}

export const DESIGN_SCHEMA_RE = /"output_schema"\s*:\s*"((?:design-note|ui-spec|data-model)@\d+)"/;

export class PgImpactFacts implements ImpactFacts {
  constructor(private readonly db: Db) {}
  private run<T>(tenantId: string, tx: SqlExecutor | undefined, fn: (q: SqlExecutor) => Promise<T>): Promise<T> {
    return tx ? fn(tx) : this.db.withTenant(tenantId, fn);
  }

  workItems(tenantId: string, ids: readonly string[], tx?: SqlExecutor) {
    if (!ids.length) return Promise.resolve([]);
    return this.run(tenantId, tx, async (q) => (await q.query<Row>(`SELECT w.work_item_id, w.project_id, w.title, w.risk_tier,
        COALESCE((SELECT array_agg(DISTINCT p) FROM work.tasks t, unnest(t.ownership_paths) p WHERE t.work_item_id = w.work_item_id), '{}') AS paths
      FROM work.work_items w WHERE w.work_item_id = ANY($1::text[]) ORDER BY w.work_item_id`, [[...ids]])).rows.map((r) => ({
      workItemId: s(r.work_item_id), projectId: s(r.project_id), title: s(r.title), riskTier: s(r.risk_tier), ownershipPaths: arr(r.paths).sort(),
    })));
  }

  repositories(tenantId: string, projectId: string, tx?: SqlExecutor) {
    return this.run(tenantId, tx, async (q) => (await q.query<Row>('SELECT provider, external_ref FROM core.repositories WHERE project_id = $1 ORDER BY repo_id', [projectId]))
      .rows.map((r) => ({ provider: s(r.provider), externalRef: s(r.external_ref) })));
  }

  componentLinks(tenantId: string, projectId: string, tx?: SqlExecutor) {
    return this.run(tenantId, tx, async (q) => (await q.query<Row>('SELECT component_key, repo, paths, owners FROM arch.component_links WHERE project_id = $1 ORDER BY component_key, repo', [projectId]))
      .rows.map((r) => ({ componentKey: s(r.component_key), repo: s(r.repo), paths: arr(r.paths), owners: arr(r.owners) })));
  }

  changedFiles(tenantId: string, workItemId: string, tx?: SqlExecutor) {
    return this.run(tenantId, tx, async (q) => {
      const r = (await q.query<Row>(`SELECT params FROM evidence.evidence WHERE subject_kind = 'work_item' AND subject_id = $1 AND method = 'workspace_diff'
        ORDER BY created_at DESC, evidence_version DESC LIMIT 1`, [workItemId])).rows[0];
      return r ? arr((json<Record<string, unknown>>(r.params) ?? {}).changed_files) : [];
    });
  }

  designs(tenantId: string, workItemId: string, tx?: SqlExecutor) {
    return this.run(tenantId, tx, async (q) => (await q.query<Row>(`SELECT e.evidence_id, e.summary, e.created_at, t.task_id, t.role, t.title, t.ownership_paths
        FROM evidence.evidence e JOIN work.tasks t ON t.task_id = e.subject_id
       WHERE e.subject_kind = 'task' AND e.method = 'harness_completion' AND t.work_item_id = $1 ORDER BY e.created_at, e.evidence_id`, [workItemId])).rows
      .filter((r) => DESIGN_SCHEMA_RE.test(s(r.summary)))
      .map((r) => ({ evidenceId: s(r.evidence_id), taskId: s(r.task_id), role: optStr(r.role) ?? null, title: s(r.title), ownershipPaths: arr(r.ownership_paths), summary: s(r.summary), createdAt: iso(r.created_at) })));
  }

  mergedChanges(tenantId: string, workItemId: string, tx?: SqlExecutor) {
    return this.run(tenantId, tx, async (q) => {
      const rows = (await q.query<Row>(`SELECT payload, occurred_at FROM events.event_log WHERE work_item_id = $1 AND event_type = 'work_item.result_merged' ORDER BY seq`, [workItemId])).rows;
      const out = new Map<string, MergedChangeFact>();
      for (const r of rows) {
        const p = (json<Record<string, unknown>>(r.payload) ?? {}) as Record<string, unknown>;
        const repo = s(p.repo); const sha = s(p.sha);
        if (!repo || !sha) continue;
        out.set(`${repo}@${sha}`, { repo, sha, number: typeof p.number === 'number' ? p.number : null, url: s(p.url), mergedAt: s(p.mergedAt) || iso(r.occurred_at) });
      }
      return [...out.values()];
    });
  }
}
