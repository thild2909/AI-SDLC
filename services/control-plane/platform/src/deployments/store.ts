/** SQL access for deploy.* (always inside `Db.withTenant`, i.e. under RLS as the aeip_app role). */
import { ulid } from 'ulid';
import type { RiskTier } from '../common/contracts.js';
import type { SqlExecutor } from '../db/db.js';
import { iso, json } from '../common/util.js';
import type { JsonSchema } from './json-schema.js';
import type {
  Artifact, CostConfig, CostGuardrail, CostPolicyRecord, DeploymentRecord, DeploymentStatus, EnvironmentRecord, LogLine, Protection, ReleaseItemRecord, ReleaseItemState, ReleaseRecord, ReleaseStatus, RollbackPlan, RollbackRecord,
} from './types.js';

type Row = Record<string, unknown>;
export const deployId = (prefix: 'env' | 'rel' | 'dep' | 'rb') => `${prefix}_${ulid().toLowerCase()}`;
const optIso = (v: unknown) => (v === null || v === undefined ? null : iso(v));
const optS = (v: unknown) => (v === null || v === undefined ? null : String(v));

export const toEnv = (r: Row): EnvironmentRecord => ({
  environmentId: String(r.environment_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), name: String(r.name), kind: r.kind as EnvironmentRecord['kind'],
  position: Number(r.position), description: String(r.description ?? ''), protection: { requiredApprovers: 0, maxTier: 'T4', freezeWindows: [], ...json<Partial<Protection>>(r.protection) },
  driver: String(r.driver), targetConfig: json<Record<string, unknown>>(r.target_config) ?? {}, cost: json<CostConfig>(r.cost) ?? {}, currentReleaseId: optS(r.current_release_id), currentDeploymentId: optS(r.current_deployment_id),
  healthStatus: r.health_status as EnvironmentRecord['healthStatus'], healthDetail: json<Record<string, unknown>>(r.health_detail) ?? {}, healthCheckedAt: optIso(r.health_checked_at),
  revision: Number(r.revision), createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), archivedAt: optIso(r.archived_at),
});
export const toRelease = (r: Row): ReleaseRecord => ({
  releaseId: String(r.release_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), version: String(r.version), title: String(r.title), notes: String(r.notes ?? ''),
  status: r.status as ReleaseStatus, artifacts: json<Artifact[]>(r.artifacts) ?? [], maxTier: r.max_tier as RiskTier, targetEnvironmentId: optS(r.target_environment_id),
  currentDeploymentId: optS(r.current_deployment_id), statusReason: optS(r.status_reason), revision: Number(r.revision), createdBy: String(r.created_by),
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at), releasedAt: optIso(r.released_at),
});
const toItem = (r: Row): ReleaseItemRecord => ({ releaseId: String(r.release_id), workItemId: String(r.work_item_id), title: String(r.title), riskTier: r.risk_tier as RiskTier, state: r.state as ReleaseItemState, updatedAt: iso(r.updated_at) });
export const toDeployment = (r: Row): DeploymentRecord => {
  const plan = json<RollbackPlan | Record<string, never>>(r.rollback_plan);
  return {
    deploymentId: String(r.deployment_id), tenantId: String(r.tenant_id), releaseId: String(r.release_id), environmentId: String(r.environment_id), kind: r.kind as 'deploy' | 'rollback',
    status: r.status as DeploymentStatus, driver: String(r.driver), version: String(r.version), previousReleaseId: optS(r.previous_release_id),
    rollbackPlan: plan && 'strategy' in plan ? (plan as RollbackPlan) : null, approvalId: optS(r.approval_id), inboxItemId: optS(r.inbox_item_id), requiredApprovals: Number(r.required_approvals),
    workflowId: optS(r.workflow_id), runId: optS(r.run_id), requestedBy: String(r.requested_by), error: optS(r.error), verification: json<DeploymentRecord['verification']>(r.verification) ?? {},
    cost: costOf(r.cost),
    createdAt: iso(r.created_at), startedAt: optIso(r.started_at), finishedAt: optIso(r.finished_at), updatedAt: iso(r.updated_at),
  };
};
const costOf = (v: unknown): CostGuardrail | null => {
  const c = json<CostGuardrail | Record<string, never> | null>(v);
  return c && 'snapshot' in c ? (c as CostGuardrail) : null;
};
const toRollback = (r: Row): RollbackRecord => ({
  rollbackId: String(r.rollback_id), tenantId: String(r.tenant_id), releaseId: String(r.release_id), environmentId: String(r.environment_id), deploymentId: String(r.deployment_id),
  rollbackDeploymentId: optS(r.rollback_deployment_id), toReleaseId: optS(r.to_release_id), trigger: r.trigger as RollbackRecord['trigger'], reason: String(r.reason),
  plan: json<RollbackPlan>(r.plan), status: r.status as RollbackRecord['status'], error: optS(r.error), requestedBy: String(r.requested_by), createdAt: iso(r.created_at), finishedAt: optIso(r.finished_at),
});

export class DeployStore {
  // ---------------------------------------------------------------- target schemas (global)
  async schemas(tx: SqlExecutor): Promise<Array<{ driver: string; schemaVersion: number; description: string; jsonSchema: JsonSchema }>> {
    return (await tx.query<Row>('SELECT driver, schema_version, description, json_schema FROM deploy.target_schemas ORDER BY driver')).rows
      .map((r) => ({ driver: String(r.driver), schemaVersion: Number(r.schema_version), description: String(r.description), jsonSchema: json<JsonSchema>(r.json_schema) }));
  }

  // ---------------------------------------------------------------- environments
  async insertEnv(tx: SqlExecutor, e: EnvironmentRecord) {
    await tx.query(`INSERT INTO deploy.environments (environment_id, tenant_id, project_id, name, kind, position, description, protection, driver, target_config, created_by, created_at, updated_at, cost)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12,$12,$13::jsonb)`,
    [e.environmentId, e.tenantId, e.projectId, e.name, e.kind, e.position, e.description, JSON.stringify(e.protection), e.driver, JSON.stringify(e.targetConfig), e.createdBy, e.createdAt, JSON.stringify(e.cost ?? {})]);
  }
  async updateEnv(tx: SqlExecutor, e: EnvironmentRecord, expectedRevision: number): Promise<boolean> {
    const r = await tx.query(`UPDATE deploy.environments SET kind=$2, position=$3, description=$4, protection=$5::jsonb, driver=$6, target_config=$7::jsonb, revision = revision + 1, updated_at=$8, archived_at=$9,
        cost=$11::jsonb
      WHERE environment_id=$1 AND revision=$10`,
    [e.environmentId, e.kind, e.position, e.description, JSON.stringify(e.protection), e.driver, JSON.stringify(e.targetConfig), e.updatedAt, e.archivedAt, expectedRevision, JSON.stringify(e.cost ?? {})]);
    return (r.rowCount ?? 0) === 1;
  }
  async setEnvCurrent(tx: SqlExecutor, environmentId: string, p: { releaseId: string | null; deploymentId: string | null; health: EnvironmentRecord['healthStatus']; detail: Record<string, unknown>; at: string }) {
    await tx.query(`UPDATE deploy.environments SET current_release_id=$2, current_deployment_id=$3, health_status=$4, health_detail=$5::jsonb, health_checked_at=$6, updated_at=$6 WHERE environment_id=$1`,
      [environmentId, p.releaseId, p.deploymentId, p.health, JSON.stringify(p.detail), p.at]);
  }
  async setEnvHealth(tx: SqlExecutor, environmentId: string, health: EnvironmentRecord['healthStatus'], detail: Record<string, unknown>, at: string) {
    await tx.query('UPDATE deploy.environments SET health_status=$2, health_detail=$3::jsonb, health_checked_at=$4 WHERE environment_id=$1', [environmentId, health, JSON.stringify(detail), at]);
  }
  async getEnv(tx: SqlExecutor, id: string): Promise<EnvironmentRecord | null> {
    const r = (await tx.query<Row>('SELECT * FROM deploy.environments WHERE environment_id = $1', [id])).rows[0];
    return r ? toEnv(r) : null;
  }
  async listEnvs(tx: SqlExecutor, q: { projectId?: string; includeArchived?: boolean } = {}): Promise<EnvironmentRecord[]> {
    return (await tx.query<Row>(`SELECT * FROM deploy.environments WHERE ($1::text IS NULL OR project_id = $1) AND ($2::boolean OR archived_at IS NULL) ORDER BY project_id, position, name`,
      [q.projectId ?? null, !!q.includeArchived])).rows.map(toEnv);
  }

  // ---------------------------------------------------------------- releases
  async insertRelease(tx: SqlExecutor, r: ReleaseRecord, items: Omit<ReleaseItemRecord, 'updatedAt'>[]) {
    await tx.query(`INSERT INTO deploy.releases (release_id, tenant_id, project_id, version, title, notes, status, artifacts, max_tier, created_by, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$11)`,
    [r.releaseId, r.tenantId, r.projectId, r.version, r.title, r.notes, r.status, JSON.stringify(r.artifacts), r.maxTier, r.createdBy, r.createdAt]);
    await this.replaceItems(tx, r.tenantId, r.releaseId, items);
  }
  async replaceItems(tx: SqlExecutor, tenantId: string, releaseId: string, items: Omit<ReleaseItemRecord, 'updatedAt'>[]) {
    await tx.query('DELETE FROM deploy.release_items WHERE release_id = $1', [releaseId]);
    for (const it of items) {
      await tx.query('INSERT INTO deploy.release_items (tenant_id, release_id, work_item_id, title, risk_tier, state) VALUES ($1,$2,$3,$4,$5,$6)', [tenantId, releaseId, it.workItemId, it.title, it.riskTier, it.state]);
    }
  }
  async updateReleaseContent(tx: SqlExecutor, r: ReleaseRecord, expectedRevision: number): Promise<boolean> {
    const res = await tx.query(`UPDATE deploy.releases SET title=$2, notes=$3, artifacts=$4::jsonb, max_tier=$5, revision = revision + 1, updated_at=$6 WHERE release_id=$1 AND revision=$7`,
      [r.releaseId, r.title, r.notes, JSON.stringify(r.artifacts), r.maxTier, r.updatedAt, expectedRevision]);
    return (res.rowCount ?? 0) === 1;
  }
  async setReleaseStatus(tx: SqlExecutor, releaseId: string, from: ReleaseStatus, p: { to: ReleaseStatus; reason: string | null; at: string; targetEnvironmentId?: string; currentDeploymentId?: string; releasedAt?: string }): Promise<boolean> {
    const res = await tx.query(`UPDATE deploy.releases SET status=$3, status_reason=$4, updated_at=$5, revision = revision + 1,
        target_environment_id = COALESCE($6, target_environment_id), current_deployment_id = COALESCE($7, current_deployment_id), released_at = COALESCE($8, released_at)
      WHERE release_id=$1 AND status=$2`, [releaseId, from, p.to, p.reason, p.at, p.targetEnvironmentId ?? null, p.currentDeploymentId ?? null, p.releasedAt ?? null]);
    return (res.rowCount ?? 0) === 1;
  }
  async getRelease(tx: SqlExecutor, id: string, forUpdate = false): Promise<ReleaseRecord | null> {
    const r = (await tx.query<Row>(`SELECT * FROM deploy.releases WHERE release_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])).rows[0];
    return r ? toRelease(r) : null;
  }
  async listReleases(tx: SqlExecutor, q: { projectId?: string; status?: string }): Promise<ReleaseRecord[]> {
    return (await tx.query<Row>('SELECT * FROM deploy.releases WHERE ($1::text IS NULL OR project_id = $1) AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC, release_id DESC',
      [q.projectId ?? null, q.status ?? null])).rows.map(toRelease);
  }
  async items(tx: SqlExecutor, releaseId: string): Promise<ReleaseItemRecord[]> {
    return (await tx.query<Row>('SELECT * FROM deploy.release_items WHERE release_id = $1 ORDER BY work_item_id', [releaseId])).rows.map(toItem);
  }
  async setItemsState(tx: SqlExecutor, releaseId: string, state: ReleaseItemState, at: string) {
    await tx.query('UPDATE deploy.release_items SET state=$2, updated_at=$3 WHERE release_id=$1', [releaseId, state, at]);
  }
  async releasesOfWorkItems(tx: SqlExecutor, ids: string[]): Promise<Array<{ workItemId: string; releaseId: string; version: string; status: ReleaseStatus }>> {
    if (!ids.length) return [];
    return (await tx.query<Row>(`SELECT i.work_item_id, r.release_id, r.version, r.status FROM deploy.release_items i JOIN deploy.releases r ON r.release_id = i.release_id WHERE i.work_item_id = ANY($1::text[]) ORDER BY r.created_at`, [ids])).rows
      .map((r) => ({ workItemId: String(r.work_item_id), releaseId: String(r.release_id), version: String(r.version), status: r.status as ReleaseStatus }));
  }

  // ---------------------------------------------------------------- deployments
  async insertDeployment(tx: SqlExecutor, d: DeploymentRecord) {
    await tx.query(`INSERT INTO deploy.deployments (deployment_id, tenant_id, release_id, environment_id, kind, status, driver, version, previous_release_id, rollback_plan, required_approvals, requested_by, created_at, started_at, updated_at, cost)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$13,$15::jsonb)`,
    [d.deploymentId, d.tenantId, d.releaseId, d.environmentId, d.kind, d.status, d.driver, d.version, d.previousReleaseId, JSON.stringify(d.rollbackPlan ?? {}), d.requiredApprovals, d.requestedBy, d.createdAt, d.startedAt, JSON.stringify(d.cost ?? {})]);
  }
  async patchDeployment(tx: SqlExecutor, id: string, p: Partial<Pick<DeploymentRecord, 'status' | 'error' | 'startedAt' | 'finishedAt' | 'workflowId' | 'runId' | 'approvalId' | 'inboxItemId' | 'requiredApprovals' | 'previousReleaseId' | 'rollbackPlan' | 'verification' | 'driver' | 'cost'>>, at: string) {
    const cols: Record<string, unknown> = {
      status: p.status, error: p.error, started_at: p.startedAt, finished_at: p.finishedAt, workflow_id: p.workflowId, run_id: p.runId, approval_id: p.approvalId, inbox_item_id: p.inboxItemId,
      required_approvals: p.requiredApprovals, previous_release_id: p.previousReleaseId, driver: p.driver,
      rollback_plan: p.rollbackPlan === undefined ? undefined : JSON.stringify(p.rollbackPlan ?? {}), verification: p.verification === undefined ? undefined : JSON.stringify(p.verification),
      cost: p.cost === undefined ? undefined : JSON.stringify(p.cost ?? {}),
    };
    const sets: string[] = []; const vals: unknown[] = [id];
    for (const [k, v] of Object.entries(cols)) {
      if (v === undefined) continue;
      vals.push(v);
      sets.push(`${k} = $${vals.length}${k === 'rollback_plan' || k === 'verification' || k === 'cost' ? '::jsonb' : ''}`);
    }
    vals.push(at);
    await tx.query(`UPDATE deploy.deployments SET ${[...sets, `updated_at = $${vals.length}`].join(', ')} WHERE deployment_id = $1`, vals);
  }
  async getDeployment(tx: SqlExecutor, id: string, forUpdate = false): Promise<DeploymentRecord | null> {
    const r = (await tx.query<Row>(`SELECT * FROM deploy.deployments WHERE deployment_id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])).rows[0];
    return r ? toDeployment(r) : null;
  }
  async deploymentByApproval(tx: SqlExecutor, approvalId: string): Promise<DeploymentRecord | null> {
    const r = (await tx.query<Row>('SELECT * FROM deploy.deployments WHERE approval_id = $1', [approvalId])).rows[0];
    return r ? toDeployment(r) : null;
  }
  async listDeployments(tx: SqlExecutor, q: { projectId?: string; releaseId?: string; environmentId?: string }): Promise<DeploymentRecord[]> {
    return (await tx.query<Row>(`SELECT d.* FROM deploy.deployments d JOIN deploy.releases r ON r.release_id = d.release_id
        WHERE ($1::text IS NULL OR r.project_id = $1) AND ($2::text IS NULL OR d.release_id = $2) AND ($3::text IS NULL OR d.environment_id = $3)
        ORDER BY d.created_at DESC, d.deployment_id DESC`, [q.projectId ?? null, q.releaseId ?? null, q.environmentId ?? null])).rows.map(toDeployment);
  }

  // ---------------------------------------------------------------- cost policies (per project)
  async getCostPolicy(tx: SqlExecutor, projectId: string): Promise<CostPolicyRecord | null> {
    const r = (await tx.query<Row>('SELECT * FROM deploy.cost_policies WHERE project_id = $1', [projectId])).rows[0];
    return r ? {
      projectId: String(r.project_id), autoApproveMonthlyDelta: Number(r.auto_approve_monthly_delta), currency: String(r.currency), revision: Number(r.revision),
      updatedBy: optS(r.updated_by), updatedAt: optIso(r.updated_at), isDefault: false,
    } : null;
  }
  /** Insert or update (optimistic: expectedRevision 0 = must not exist yet; omitted = last writer wins). False on a revision conflict. */
  async putCostPolicy(tx: SqlExecutor, tenantId: string, p: { projectId: string; autoApproveMonthlyDelta: number; currency: string; updatedBy: string; at: string; expectedRevision?: number }): Promise<boolean> {
    if (p.expectedRevision === 0) {
      const r = await tx.query(`INSERT INTO deploy.cost_policies (tenant_id, project_id, auto_approve_monthly_delta, currency, revision, updated_by, updated_at) VALUES ($1,$2,$3,$4,1,$5,$6)
        ON CONFLICT (tenant_id, project_id) DO NOTHING`, [tenantId, p.projectId, p.autoApproveMonthlyDelta, p.currency, p.updatedBy, p.at]);
      return (r.rowCount ?? 0) === 1;
    }
    const r = await tx.query(`INSERT INTO deploy.cost_policies (tenant_id, project_id, auto_approve_monthly_delta, currency, revision, updated_by, updated_at) VALUES ($1,$2,$3,$4,1,$5,$6)
      ON CONFLICT (tenant_id, project_id) DO UPDATE SET auto_approve_monthly_delta = EXCLUDED.auto_approve_monthly_delta, currency = EXCLUDED.currency,
        revision = deploy.cost_policies.revision + 1, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
      WHERE $7::int IS NULL OR deploy.cost_policies.revision = $7`, [tenantId, p.projectId, p.autoApproveMonthlyDelta, p.currency, p.updatedBy, p.at, p.expectedRevision ?? null]);
    return (r.rowCount ?? 0) === 1;
  }

  // ---------------------------------------------------------------- logs (append-only)
  async appendLogs(tx: SqlExecutor, tenantId: string, deploymentId: string, lines: LogLine[]): Promise<number> {
    let n = 0;
    for (const l of lines) {
      const r = await tx.query('INSERT INTO deploy.deployment_logs (tenant_id, deployment_id, seq, at, stream, line) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (deployment_id, seq) DO NOTHING',
        [tenantId, deploymentId, l.seq, l.at, l.stream, l.line]);
      n += r.rowCount ?? 0;
    }
    return n;
  }
  async logs(tx: SqlExecutor, deploymentId: string, after: number, limit: number): Promise<LogLine[]> {
    return (await tx.query<Row>('SELECT seq, at, stream, line FROM deploy.deployment_logs WHERE deployment_id = $1 AND seq > $2 ORDER BY seq LIMIT $3', [deploymentId, after, limit])).rows
      .map((r) => ({ seq: Number(r.seq), at: iso(r.at), stream: r.stream as LogLine['stream'], line: String(r.line) }));
  }
  async nextLogSeq(tx: SqlExecutor, deploymentId: string): Promise<number> {
    const r = (await tx.query<{ m: string | null }>('SELECT max(seq) AS m FROM deploy.deployment_logs WHERE deployment_id = $1', [deploymentId])).rows[0];
    return r?.m === null || r?.m === undefined ? 0 : Number(r.m) + 1;
  }

  // ---------------------------------------------------------------- rollbacks
  async insertRollback(tx: SqlExecutor, r: RollbackRecord) {
    await tx.query(`INSERT INTO deploy.rollbacks (rollback_id, tenant_id, release_id, environment_id, deployment_id, rollback_deployment_id, to_release_id, trigger, reason, plan, status, requested_by, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13)`,
    [r.rollbackId, r.tenantId, r.releaseId, r.environmentId, r.deploymentId, r.rollbackDeploymentId, r.toReleaseId, r.trigger, r.reason, JSON.stringify(r.plan), r.status, r.requestedBy, r.createdAt]);
  }
  async finishRollback(tx: SqlExecutor, id: string, status: 'succeeded' | 'failed', error: string | null, at: string): Promise<boolean> {
    const r = await tx.query(`UPDATE deploy.rollbacks SET status=$2, error=$3, finished_at=$4 WHERE rollback_id=$1 AND status='running'`, [id, status, error, at]);
    return (r.rowCount ?? 0) === 1;
  }
  async getRollback(tx: SqlExecutor, id: string): Promise<RollbackRecord | null> {
    const r = (await tx.query<Row>('SELECT * FROM deploy.rollbacks WHERE rollback_id = $1', [id])).rows[0];
    return r ? toRollback(r) : null;
  }
  async rollbackOfDeployment(tx: SqlExecutor, deploymentId: string): Promise<RollbackRecord | null> {
    const r = (await tx.query<Row>('SELECT * FROM deploy.rollbacks WHERE deployment_id = $1', [deploymentId])).rows[0];
    return r ? toRollback(r) : null;
  }
  async listRollbacks(tx: SqlExecutor, q: { releaseId?: string; environmentId?: string }): Promise<RollbackRecord[]> {
    return (await tx.query<Row>('SELECT * FROM deploy.rollbacks WHERE ($1::text IS NULL OR release_id = $1) AND ($2::text IS NULL OR environment_id = $2) ORDER BY created_at DESC',
      [q.releaseId ?? null, q.environmentId ?? null])).rows.map(toRollback);
  }
}
