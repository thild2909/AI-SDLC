/**
 * Integration registry per tenant (admin.integrations): git providers (GitHub App, GitLab), CI (GitHub Actions),
 * issue trackers (Jira), chat (Slack webhook) and MCP servers. Config is JSON validated per kind (schemas.ts); the
 * secret is WRITE-ONLY: sealed into admin.secrets (envelope encryption) and referenced by id; views expose only
 * `hasSecret`. Enable/disable, create/update/delete and connection tests are events + audit entries. The tool-gateway
 * reads enabled integrations from this registry (decrypting with the shared KEK) and probes them on "test connection".
 */
import type { z } from 'zod';
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError, toPlatformError } from '../common/errors.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';
import { adminId, lockTenantAdmin, recordChange, type AdminActor } from './audit.js';
import { canGrant } from './permissions.js';
import { INTEGRATION_SECRETS, parseIntegrationConfig, validateSecret, type CreateIntegrationInput, type IntegrationKind, type UpdateIntegrationInput } from './schemas.js';
import type { SecretVault } from './secrets.js';
import type { IntegrationGatewayClient } from './toolgateway.client.js';

type Row = Record<string, unknown>;

export interface IntegrationView {
  integrationId: string; kind: IntegrationKind; name: string; enabled: boolean; config: Record<string, unknown>;
  hasSecret: boolean; secretLabel: string | null; secretRequired: boolean; version: number;
  health: { status: 'unknown' | 'healthy' | 'unhealthy'; detail: string | null; latencyMs: number | null; checkedAt: string | null };
  createdBy: string; createdAt: string; updatedAt: string;
}
const toView = (r: Row): IntegrationView => {
  const kind = r.kind as IntegrationKind;
  return {
    integrationId: String(r.integration_id), kind, name: String(r.name), enabled: !!r.enabled, config: (r.config as Record<string, unknown>) ?? {},
    hasSecret: !!r.secret_ref, secretLabel: INTEGRATION_SECRETS[kind].label, secretRequired: INTEGRATION_SECRETS[kind].required, version: Number(r.version),
    health: { status: r.health_status as IntegrationView['health']['status'], detail: r.health_detail ? String(r.health_detail) : null, latencyMs: r.health_latency_ms === null || r.health_latency_ms === undefined ? null : Number(r.health_latency_ms), checkedAt: r.health_checked_at ? iso(r.health_checked_at) : null },
    createdBy: String(r.created_by), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
};

export interface IntegrationsDeps { db: Db; events: EventSink; vault: SecretVault; gateway: IntegrationGatewayClient; warn?: (msg: string, meta?: Record<string, unknown>) => void }

export class IntegrationsService {
  constructor(private readonly d: IntegrationsDeps) {}

  private requireAdmin(a: AdminActor) { if (!canGrant(a.roles, 'admin')) throw new PlatformError('PERMISSION_DENIED', 'requires role admin', 'RBAC'); }
  private async mutate<T>(a: AdminActor, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    this.requireAdmin(a);
    const out = await this.d.db.withTenant(a.tenantId, async (tx) => { await lockTenantAdmin(tx, a.tenantId); return fn(tx); });
    // best effort: the gateway also expires its cache on a short TTL
    this.d.gateway.invalidate(a.tenantId).catch((e) => this.d.warn?.('tool-gateway registry invalidation failed', { err: (e as Error).message }));
    return out;
  }
  private async load(tx: SqlExecutor, id: string): Promise<Row> {
    const r = (await tx.query<Row>('SELECT * FROM admin.integrations WHERE integration_id = $1', [id])).rows[0];
    if (!r) throw new PlatformError('NOT_FOUND', `integration ${id} not found`);
    return r;
  }

  list(tenantId: string): Promise<IntegrationView[]> {
    return this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM admin.integrations ORDER BY kind, lower(name)')).rows.map(toView));
  }
  async get(tenantId: string, id: string): Promise<IntegrationView> { return toView(await this.d.db.withTenant(tenantId, (tx) => this.load(tx, id))); }

  async create(a: AdminActor, input: z.infer<typeof CreateIntegrationInput>): Promise<IntegrationView> {
    const config = parseIntegrationConfig(input.kind, input.config);
    if (input.secret !== undefined) validateSecret(input.kind, input.secret);
    const id = adminId('int');
    await this.mutate(a, async (tx) => {
      if ((await tx.query('SELECT 1 FROM admin.integrations WHERE lower(name) = lower($1)', [input.name])).rows.length) throw new PlatformError('BUSY', `an integration named ${input.name} already exists`, 'DUPLICATE');
      await this.checkLinks(tx, input.kind, config);
      const ref = input.secret !== undefined ? await this.d.vault.put(tx, a.tenantId, `integration:${input.kind}`, input.secret, a.actor) : null;
      await tx.query(`INSERT INTO admin.integrations (integration_id, tenant_id, kind, name, enabled, config, secret_ref, created_by) VALUES ($1,$2,$3,$4,false,$5,$6,$7)`, [id, a.tenantId, input.kind, input.name, JSON.stringify(config), ref, a.actor]);
      await recordChange(tx, this.d.events, a, { action: 'integration_created', targetKind: 'integration', targetId: id, detail: { kind: input.kind, name: input.name, config, hasSecret: !!ref } });
    });
    return this.get(a.tenantId, id);
  }

  private async checkLinks(tx: SqlExecutor, kind: IntegrationKind, config: Record<string, unknown>) {
    if (kind !== 'github_actions') return;
    const g = (await tx.query<Row>('SELECT kind FROM admin.integrations WHERE integration_id = $1', [config.githubAppIntegrationId])).rows[0];
    if (!g || g.kind !== 'github_app') throw new PlatformError('BAD_INPUT', 'githubAppIntegrationId must reference a GitHub App integration of this tenant');
  }

  async update(a: AdminActor, input: z.infer<typeof UpdateIntegrationInput>): Promise<IntegrationView> {
    await this.mutate(a, async (tx) => {
      const cur = await this.load(tx, input.id);
      const kind = cur.kind as IntegrationKind;
      if (input.expectedVersion !== undefined && Number(cur.version) !== input.expectedVersion) throw new PlatformError('CONFLICT', `integration changed (version ${String(cur.version)}); reload and retry`, 'STALE_VERSION');
      const config = input.config !== undefined ? parseIntegrationConfig(kind, input.config) : (cur.config as Record<string, unknown>);
      await this.checkLinks(tx, kind, config);
      let ref = cur.secret_ref ? String(cur.secret_ref) : null;
      if (input.secret !== undefined) {
        if (input.secret !== null) validateSecret(kind, input.secret);
        if (input.secret === null && cur.enabled && INTEGRATION_SECRETS[kind].required) throw new PlatformError('CONFLICT', 'disable the integration before removing its required secret');
        await tx.query('UPDATE admin.integrations SET secret_ref = NULL WHERE integration_id = $1', [input.id]);
        await this.d.vault.remove(tx, ref);
        ref = input.secret === null ? null : await this.d.vault.put(tx, a.tenantId, `integration:${kind}`, input.secret, a.actor);
      }
      const secretChanged = input.secret !== undefined;
      await tx.query(`UPDATE admin.integrations SET name = $2, config = $3, secret_ref = $4, version = version + 1, updated_at = now(),
        health_status = CASE WHEN $5 THEN 'unknown' ELSE health_status END, health_detail = CASE WHEN $5 THEN NULL ELSE health_detail END WHERE integration_id = $1`,
      [input.id, input.name ?? cur.name, JSON.stringify(config), ref, secretChanged || input.config !== undefined]);
      await recordChange(tx, this.d.events, a, { action: 'integration_updated', targetKind: 'integration', targetId: input.id, detail: { kind, fields: Object.keys(input).filter((k) => k !== 'id' && k !== 'secret' && k !== 'expectedVersion'), secretChanged, secretRemoved: input.secret === null } });
    });
    return this.get(a.tenantId, input.id);
  }

  async setEnabled(a: AdminActor, id: string, enabled: boolean): Promise<IntegrationView> {
    await this.mutate(a, async (tx) => {
      const cur = await this.load(tx, id);
      const kind = cur.kind as IntegrationKind;
      if (!!cur.enabled === enabled) return;
      if (enabled && INTEGRATION_SECRETS[kind].required && !cur.secret_ref) throw new PlatformError('CONFLICT', `${kind} needs its secret (${INTEGRATION_SECRETS[kind].label}) before it can be enabled`, 'MISSING_SECRET');
      if (enabled && kind === 'github_actions') {
        const g = (await tx.query<Row>('SELECT enabled FROM admin.integrations WHERE integration_id = $1', [(cur.config as Record<string, unknown>).githubAppIntegrationId])).rows[0];
        if (!g?.enabled) throw new PlatformError('CONFLICT', 'enable the linked GitHub App integration first');
      }
      if (!enabled && kind === 'github_app') {
        const deps = await tx.query<Row>(`SELECT name FROM admin.integrations WHERE kind = 'github_actions' AND enabled AND config->>'githubAppIntegrationId' = $1`, [id]);
        if (deps.rows.length) throw new PlatformError('CONFLICT', `disable the dependent GitHub Actions integration(s) first: ${deps.rows.map((r) => r.name).join(', ')}`);
      }
      await tx.query('UPDATE admin.integrations SET enabled = $2, version = version + 1, updated_at = now() WHERE integration_id = $1', [id, enabled]);
      await recordChange(tx, this.d.events, a, { action: enabled ? 'integration_enabled' : 'integration_disabled', targetKind: 'integration', targetId: id, detail: { kind, name: cur.name } });
    });
    return this.get(a.tenantId, id);
  }

  async remove(a: AdminActor, id: string) {
    await this.mutate(a, async (tx) => {
      const cur = await this.load(tx, id);
      if (cur.enabled) throw new PlatformError('CONFLICT', 'disable the integration before deleting it');
      if (cur.kind === 'github_app') {
        const deps = await tx.query(`SELECT 1 FROM admin.integrations WHERE kind = 'github_actions' AND config->>'githubAppIntegrationId' = $1`, [id]);
        if (deps.rows.length) throw new PlatformError('CONFLICT', 'delete the GitHub Actions integrations that use this GitHub App first');
      }
      await tx.query('DELETE FROM admin.integrations WHERE integration_id = $1', [id]);
      await this.d.vault.remove(tx, cur.secret_ref ? String(cur.secret_ref) : null);
      await recordChange(tx, this.d.events, a, { action: 'integration_deleted', targetKind: 'integration', targetId: id, detail: { kind: cur.kind, name: cur.name } });
    });
  }

  /** Live probe through the tool-gateway's connectors; records health on the registry row (+ event + audit). */
  async testConnection(a: AdminActor, id: string): Promise<IntegrationView & { lastTest: { ok: boolean; detail: string; probe: string; latencyMs: number; code: string | null } }> {
    this.requireAdmin(a);
    await this.get(a.tenantId, id); // 404 before calling out
    let res;
    try { res = await this.d.gateway.testConnection(a.tenantId, id, a.actor); } catch (e) {
      const pe = toPlatformError(e);
      res = { ok: false, detail: `tool-gateway unavailable: ${pe.message}`.slice(0, 500), latencyMs: 0, checkedAt: new Date().toISOString(), probe: 'tool-gateway', itemCount: 0, code: 'UPSTREAM_TRANSIENT' };
    }
    await this.d.db.withTenant(a.tenantId, async (tx) => {
      await tx.query(`UPDATE admin.integrations SET health_status = $2, health_detail = $3, health_latency_ms = $4, health_checked_at = $5 WHERE integration_id = $1`,
        [id, res.ok ? 'healthy' : 'unhealthy', res.detail.slice(0, 1000), res.latencyMs, res.checkedAt]);
      await recordChange(tx, this.d.events, a, { action: 'integration_tested', targetKind: 'integration', targetId: id, detail: { ok: res.ok, probe: res.probe, latencyMs: res.latencyMs, code: res.code, detail: res.detail.slice(0, 300) } });
    });
    return { ...(await this.get(a.tenantId, id)), lastTest: { ok: res.ok, detail: res.detail, probe: res.probe, latencyMs: res.latencyMs, code: res.code } };
  }
}
