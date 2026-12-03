/** Projects & repositories onboarding (core.tenants / core.projects / core.repositories, docs/08 §2). */
import type { Db } from '../db/db.js';
import { RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { iso, newId } from '../common/util.js';
import type { EventSink } from '../events/sink.js';

export interface Project { projectId: string; tenantId: string; name: string; policyProfile: string; defaultRiskFloor: RiskTier; status: string; createdAt: string }
export interface Repository { repoId: string; projectId: string; provider: 'github' | 'gitlab' | 'bitbucket' | 'azure' | 'local'; externalRef: string; defaultBranch: string; appInstallationRef: string | null }
type Row = Record<string, unknown>;
const toProject = (r: Row): Project => ({ projectId: String(r.project_id), tenantId: String(r.tenant_id), name: String(r.name), policyProfile: String(r.policy_profile), defaultRiskFloor: r.default_risk_floor as RiskTier, status: String(r.status), createdAt: iso(r.created_at) });

export class ProjectService {
  constructor(private readonly db: Db, private readonly events: EventSink) {}

  create(tenantId: string, input: { name: string; projectId?: string; policyProfile?: string; defaultRiskFloor?: RiskTier }, actor: string): Promise<Project> {
    return this.db.withTenant(tenantId, async (tx) => {
      await tx.query('INSERT INTO core.tenants (tenant_id, name) VALUES ($1, $1) ON CONFLICT (tenant_id) DO NOTHING', [tenantId]);
      const projectId = input.projectId ?? newId('prj');
      const exists = await tx.query('SELECT 1 FROM core.projects WHERE project_id = $1', [projectId]);
      if (exists.rows.length) throw new PlatformError('BUSY', `project ${projectId} already exists`, 'DUPLICATE');
      const r = await tx.query<Row>('INSERT INTO core.projects (project_id, tenant_id, name, policy_profile, default_risk_floor) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [projectId, tenantId, input.name, input.policyProfile ?? 'standard', input.defaultRiskFloor ?? 'T1']);
      await this.events.emit({ eventType: 'project.created', tenantId, projectId, actor, payload: { name: input.name } }, { tenantId, tx });
      return toProject(r.rows[0]!);
    });
  }
  /** Rename / change the policy profile or risk floor (lead / admin). A project being deleted cannot be edited. */
  update(tenantId: string, projectId: string, input: { name?: string; policyProfile?: string; defaultRiskFloor?: RiskTier }, actor: string): Promise<Project> {
    return this.db.withTenant(tenantId, async (tx) => {
      const cur = (await tx.query<Row>('SELECT * FROM core.projects WHERE project_id = $1 FOR UPDATE', [projectId])).rows[0];
      if (!cur) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
      if (cur.status === 'deleting') throw new PlatformError('BUSY', `project ${projectId} is being deleted`, 'PROJECT_DELETING');
      const next = { name: input.name?.trim() || String(cur.name), policy_profile: input.policyProfile ?? String(cur.policy_profile), default_risk_floor: input.defaultRiskFloor ?? String(cur.default_risk_floor) };
      const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== String(cur[k]));
      if (!changed.length) return toProject(cur);
      const r = await tx.query<Row>('UPDATE core.projects SET name = $2, policy_profile = $3, default_risk_floor = $4 WHERE project_id = $1 RETURNING *', [projectId, next.name, next.policy_profile, next.default_risk_floor]);
      await this.events.emit({ eventType: 'project.updated', tenantId, projectId, actor, payload: { changed, name: next.name } }, { tenantId, tx });
      return toProject(r.rows[0]!);
    });
  }
  list(tenantId: string) { return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM core.projects ORDER BY created_at, project_id')).rows.map(toProject)); }
  async get(tenantId: string, projectId: string): Promise<Project | null> {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>('SELECT * FROM core.projects WHERE project_id = $1', [projectId]));
    return r.rows[0] ? toProject(r.rows[0]) : null;
  }
  async require(tenantId: string, projectId: string) { const p = await this.get(tenantId, projectId); if (!p) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`); return p; }

  addRepository(tenantId: string, projectId: string, input: { provider: Repository['provider']; externalRef: string; defaultBranch?: string; appInstallationRef?: string | null }, actor: string): Promise<Repository> {
    return this.db.withTenant(tenantId, async (tx) => {
      if (!(await tx.query('SELECT 1 FROM core.projects WHERE project_id = $1', [projectId])).rows.length) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
      const repoId = newId('repo');
      await tx.query('INSERT INTO core.repositories (repo_id, tenant_id, project_id, provider, external_ref, default_branch, app_installation_ref) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [repoId, tenantId, projectId, input.provider, input.externalRef, input.defaultBranch ?? 'main', input.appInstallationRef ?? null]);
      await this.events.emit({ eventType: 'project.repository_connected', tenantId, projectId, actor, payload: { repoId, provider: input.provider, externalRef: input.externalRef } }, { tenantId, tx });
      return { repoId, projectId, provider: input.provider, externalRef: input.externalRef, defaultBranch: input.defaultBranch ?? 'main', appInstallationRef: input.appInstallationRef ?? null };
    });
  }
  repositories(tenantId: string, projectId: string): Promise<Repository[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM core.repositories WHERE project_id = $1 ORDER BY repo_id', [projectId])).rows.map((r) => ({
      repoId: String(r.repo_id), projectId: String(r.project_id), provider: r.provider as Repository['provider'], externalRef: String(r.external_ref), defaultBranch: String(r.default_branch), appInstallationRef: r.app_installation_ref ? String(r.app_installation_ref) : null,
    })));
  }
}
