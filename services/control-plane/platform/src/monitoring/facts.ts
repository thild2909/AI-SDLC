/**
 * Read port onto the deployments / work / review data the monitoring module correlates with (environments, releases,
 * deployments, change sets) plus the environment health write-back. PgDeployFacts reads deploy.* / review.* under RLS.
 */
import type { Db, SqlExecutor } from '../db/db.js';
import { DeployStore } from '../deployments/store.js';
import type { EnvironmentRecord, HealthStatus } from '../deployments/types.js';
import type { RcaChange, RcaDeployment, RcaEnvironment, RcaRelease } from './rca.js';

export interface EnvFacts extends RcaEnvironment {
  projectId: string; healthUrl: string | null; healthStatus: HealthStatus; healthCheckedAt: string | null; archived: boolean;
}

export interface DeployFacts {
  projectExists(tenantId: string, projectId: string): Promise<boolean>;
  environments(tenantId: string, projectId?: string): Promise<EnvFacts[]>;
  environment(tenantId: string, id: string): Promise<EnvFacts | null>;
  /** Release of the project by id or version. */
  releaseByRef(tenantId: string, projectId: string, ref: string): Promise<{ releaseId: string; version: string } | null>;
  release(tenantId: string, id: string): Promise<RcaRelease | null>;
  deploymentsTo(tenantId: string, environmentId: string, since: string): Promise<RcaDeployment[]>;
  changes(tenantId: string, workItemIds: string[]): Promise<RcaChange[]>;
  setHealth(tenantId: string, environmentId: string, status: HealthStatus, detail: Record<string, unknown>, at: string): Promise<void>;
  /** Cross-tenant discovery for the health poller: tenants with live environments that declare a health URL. */
  healthTenants(): Promise<string[]>;
}

/** Tenants with at least one non-archived environment whose target config has an http(s) `healthUrl` (owner role, discovery only). */
export const HEALTH_TENANTS_SQL = `SELECT DISTINCT tenant_id FROM deploy.environments WHERE archived_at IS NULL AND target_config->>'healthUrl' ~ '^https?://'`;

const toFacts = (e: EnvironmentRecord): EnvFacts => ({
  environmentId: e.environmentId, projectId: e.projectId, name: e.name, kind: e.kind, currentReleaseId: e.currentReleaseId, currentDeploymentId: e.currentDeploymentId,
  healthUrl: typeof e.targetConfig.healthUrl === 'string' && /^https?:\/\//.test(e.targetConfig.healthUrl) ? e.targetConfig.healthUrl : null,
  healthStatus: e.healthStatus, healthCheckedAt: e.healthCheckedAt, archived: !!e.archivedAt,
});

export class PgDeployFacts implements DeployFacts {
  private readonly store = new DeployStore();
  constructor(private readonly db: Db) {}
  private tx<T>(tenantId: string, fn: (tx: SqlExecutor) => Promise<T>) { return this.db.withTenant(tenantId, fn); }

  projectExists(tenantId: string, projectId: string) {
    return this.tx(tenantId, async (tx) => (await tx.query('SELECT 1 FROM core.projects WHERE project_id = $1', [projectId])).rows.length === 1);
  }
  environments(tenantId: string, projectId?: string) { return this.tx(tenantId, async (tx) => (await this.store.listEnvs(tx, projectId ? { projectId } : {})).map(toFacts)); }
  environment(tenantId: string, id: string) { return this.tx(tenantId, async (tx) => { const e = await this.store.getEnv(tx, id); return e ? toFacts(e) : null; }); }
  releaseByRef(tenantId: string, projectId: string, ref: string) {
    return this.tx(tenantId, async (tx) => {
      const r = (await tx.query<{ release_id: string; version: string }>('SELECT release_id, version FROM deploy.releases WHERE project_id = $1 AND (release_id = $2 OR version = $2) ORDER BY created_at DESC LIMIT 1', [projectId, ref])).rows[0];
      return r ? { releaseId: r.release_id, version: r.version } : null;
    });
  }
  release(tenantId: string, id: string) {
    return this.tx(tenantId, async (tx) => {
      const r = await this.store.getRelease(tx, id);
      if (!r) return null;
      const items = await this.store.items(tx, id);
      return { releaseId: r.releaseId, version: r.version, title: r.title, status: r.status, items: items.map((i) => ({ workItemId: i.workItemId, title: i.title, riskTier: i.riskTier })) };
    });
  }
  deploymentsTo(tenantId: string, environmentId: string, since: string) {
    return this.tx(tenantId, async (tx) => {
      const all = await this.store.listDeployments(tx, { environmentId });
      return all.filter((d) => (d.finishedAt ?? d.startedAt ?? d.createdAt) >= since).map((d): RcaDeployment => ({
        deploymentId: d.deploymentId, releaseId: d.releaseId, version: d.version, kind: d.kind, status: d.status, createdAt: d.createdAt, startedAt: d.startedAt, finishedAt: d.finishedAt,
        hasRollbackPlan: !!d.rollbackPlan && d.rollbackPlan.strategy !== 'none',
      }));
    });
  }
  changes(tenantId: string, workItemIds: string[]) {
    if (!workItemIds.length) return Promise.resolve([]);
    return this.tx(tenantId, async (tx) => {
      const sets = (await tx.query<Record<string, unknown>>(`SELECT change_set_id, work_item_id, title, head_commit, url, current_revision FROM review.change_sets
          WHERE work_item_id = ANY($1::text[]) AND status <> 'closed' ORDER BY updated_at DESC LIMIT 50`, [workItemIds])).rows;
      const out: RcaChange[] = [];
      for (const s of sets) {
        const files = (await tx.query<{ p: string }>('SELECT COALESCE(new_path, old_path) AS p FROM review.files WHERE change_set_id = $1 AND revision = $2 ORDER BY file_index LIMIT 200', [s.change_set_id, s.current_revision])).rows.map((r) => r.p);
        out.push({ changeSetId: String(s.change_set_id), workItemId: String(s.work_item_id), title: String(s.title), headCommit: s.head_commit ? String(s.head_commit) : null, url: s.url ? String(s.url) : null, files });
      }
      return out;
    });
  }
  setHealth(tenantId: string, environmentId: string, status: HealthStatus, detail: Record<string, unknown>, at: string) {
    return this.tx(tenantId, (tx) => this.store.setEnvHealth(tx, environmentId, status, detail, at));
  }
  healthTenants() { return this.db.system(async (tx) => (await tx.query<{ tenant_id: string }>(HEALTH_TENANTS_SQL)).rows.map((r) => r.tenant_id)); }
}
