/**
 * Context & Models BFF (console /context-models): context templates (versioned, tenant overrides of the repo defaults),
 * context manifests (what each build injected / dropped), context preview, model registry + routing changes (production
 * changes go through an Inbox approval), tool registry + MCP server health, usage / cost / latency analytics.
 *
 * Persistence: ctx.templates, ctx.manifests (written by the AI service), llm.routing_changes, llm.usage (written by the
 * Model Gateway) — all under RLS (`Db.withTenant`). Every state change emits a hash-chained event in the same transaction.
 * RBAC: viewers read; lead/admin write templates; member+ preview; admin changes routing; approvers decide in the Inbox.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Caller } from '../api/facade.js';
import { hasRole } from '../auth/authenticator.js';
import { PlatformError } from '../common/errors.js';
import { hashObject, iso, systemClock, type Clock } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import type { EventSink } from '../events/sink.js';
import { principalRef, type InboxService } from '../inbox/inbox.service.js';
import type { ContextInspectionAi, GatewayProviderView, ModelGatewayAdmin, TaskContractJson, ToolCatalog } from './clients.js';
import { type ContextTemplate, diffTemplates, type ProviderView, type SetCredentialInput, validateTemplate } from './model.js';
import { usageReport, type UsageRepo } from './usage.js';

type Row = Record<string, unknown>;
export const ROUTING_ACTION = 'model.routing.change';
export const CREDENTIAL_ACTION = 'model.provider.credential';
const READ_LIMIT = 200;

export interface ContextModelsDeps {
  db: Db; events: EventSink; inbox: InboxService; ai: ContextInspectionAi; gateway: ModelGatewayAdmin; tools: ToolCatalog; usage: UsageRepo;
  defaults: Map<string, ContextTemplate>; clock?: Clock; logger?: { warn(o: object, m: string): void };
  /** prod: provider credential changes wait for an Inbox approval (MSN_ENV=prod). */
  credentialApprovals?: boolean;
}

/** Repo `data/context-templates/*.json` (same files the AI service loads). */
export function loadDefaultTemplates(dataDir?: string): Map<string, ContextTemplate> {
  const dir = dataDir ? resolve(dataDir, 'context-templates') : findDataDir();
  const out = new Map<string, ContextTemplate>();
  if (!dir || !existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const v = validateTemplate(JSON.parse(readFileSync(resolve(dir, f), 'utf8')));
    if (!v.ok) throw new Error(`default context template ${f} is invalid: ${v.errors.join('; ')}`);
    if (`${v.template.template_id}.json` !== f) throw new Error(`default context template ${f}: file name must be <template_id>.json`);
    out.set(v.template.template_id, v.template);
  }
  return out;
}
function findDataDir(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i++) {
    const p = resolve(dir, 'data/context-templates');
    if (existsSync(p)) return p;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const ROLE_PB = (r: string) => `AGENT_ROLE_${r.toUpperCase()}`;
const asJson = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) as T : v as T);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export class ContextModelsService {
  private readonly clock: Clock;
  private stopped = false;
  constructor(private readonly d: ContextModelsDeps) { this.clock = d.clock ?? systemClock; }
  stop() { this.stopped = true; }

  private require(c: Caller, roles: string[], what: string) {
    if (!hasRole(c, roles)) throw new PlatformError('PERMISSION_DENIED', `${what} requires role ${roles.join('|')}`, 'RBAC');
  }
  private emit(tx: SqlExecutor, tenantId: string, eventType: string, actor: string, payload: Record<string, unknown>, extra: { taskId?: string; projectId?: string } = {}) {
    return this.d.events.emit({ eventType, tenantId, actor, payload, ...extra }, { tenantId, tx });
  }

  // ================================================================== templates
  async listTemplates(c: Caller, f: { role?: string } = {}) {
    const rows = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>(
      `SELECT template_id, agent_role, task_type, max(version) AS latest, max(version) FILTER (WHERE status = 'active') AS active, count(*) AS versions,
              max(created_at) AS updated, max(doc->>'title') FILTER (WHERE status = 'active') AS active_title
         FROM ctx.templates GROUP BY template_id, agent_role, task_type`)).rows);
    const byId = new Map(rows.map((r) => [String(r.template_id), r]));
    const ids = [...new Set([...this.d.defaults.keys(), ...byId.keys()])].sort();
    const items = ids.map((id) => {
      const def = this.d.defaults.get(id); const r = byId.get(id);
      const active = r?.active != null ? Number(r.active) : null;
      return {
        templateId: id, agentRole: def?.agent_role ?? String(r?.agent_role), taskType: def?.task_type ?? String(r?.task_type),
        title: (active != null ? String(r?.active_title ?? '') : def?.title) || def?.title || id,
        activeVersion: active ?? def?.version ?? null, activeSource: active != null ? 'tenant' as const : def ? 'default' as const : 'none' as const,
        defaultVersion: def?.version ?? null, latestVersion: Math.max(def?.version ?? 0, r ? Number(r.latest) : 0), tenantVersions: r ? Number(r.versions) : 0,
        updatedAt: r?.updated ? iso(r.updated) : null,
      };
    }).filter((x) => !f.role || x.agentRole === f.role);
    return { items };
  }

  private async versions(tx: SqlExecutor, templateId: string) {
    return (await tx.query<Row>(`SELECT version, status, doc, doc_hash, base_version, change_note, created_by, created_at, activated_by, activated_at
      FROM ctx.templates WHERE template_id = $1 ORDER BY version DESC`, [templateId])).rows;
  }

  async getTemplate(c: Caller, templateId: string, version?: number) {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const rows = await this.versions(tx, templateId);
      const def = this.d.defaults.get(templateId);
      if (!rows.length && !def) throw new PlatformError('NOT_FOUND', `context template ${templateId} not found`);
      const activeRow = rows.find((r) => r.status === 'active');
      const versions = [
        ...rows.map((r) => ({ version: Number(r.version), source: 'tenant' as const, status: String(r.status), docHash: String(r.doc_hash), baseVersion: r.base_version == null ? null : Number(r.base_version),
          changeNote: String(r.change_note ?? ''), createdBy: String(r.created_by), createdAt: iso(r.created_at), activatedBy: r.activated_by ? String(r.activated_by) : null, activatedAt: r.activated_at ? iso(r.activated_at) : null })),
        ...(def ? [{ version: def.version, source: 'default' as const, status: activeRow ? 'available' : 'active', docHash: hashObject(def), baseVersion: null, changeNote: 'repository default (data/context-templates)',
          createdBy: 'repo', createdAt: null as string | null, activatedBy: null, activatedAt: null }] : []),
      ].sort((a, b) => b.version - a.version);
      const active = activeRow ? { version: Number(activeRow.version), source: 'tenant' as const } : def ? { version: def.version, source: 'default' as const } : null;
      const want = version ?? active?.version ?? versions[0]!.version;
      const row = rows.find((r) => Number(r.version) === want);
      const doc = row ? asJson<ContextTemplate>(row.doc) : def && def.version === want ? def : null;
      if (!doc) throw new PlatformError('NOT_FOUND', `context template ${templateId} has no version ${want}`);
      return { templateId, active, defaultVersion: def?.version ?? null, versions, selected: { version: want, source: row ? 'tenant' as const : 'default' as const, status: versions.find((v) => v.version === want)!.status, doc } };
    });
  }

  async createVersion(c: Caller, input: { templateId: string; doc: Record<string, unknown>; baseVersion?: number; changeNote: string; activate: boolean }) {
    this.require(c, ['lead', 'admin'], 'creating a context template version');
    const v = validateTemplate({ ...input.doc, version: 1 });
    if (!v.ok) throw new PlatformError('BAD_INPUT', `invalid context template: ${v.errors.join('; ')}`, 'INVALID_TEMPLATE', v.errors);
    if (v.template.template_id !== input.templateId) throw new PlatformError('BAD_INPUT', `doc.template_id ${v.template.template_id} does not match ${input.templateId}`, 'INVALID_TEMPLATE');
    // cross-check with the Python model (single source of truth); unreachable AI → the zod mirror already validated
    try {
      const r = await this.d.ai.validateTemplate(v.template as unknown as Record<string, unknown>);
      if (!r.ok) throw new PlatformError('BAD_INPUT', `invalid context template: ${r.errors.join('; ')}`, 'INVALID_TEMPLATE', r.errors);
    } catch (e) {
      if (e instanceof PlatformError && e.code === 'BAD_INPUT') throw e;
      this.d.logger?.warn({ err: String(e) }, 'context template cross-validation skipped (AI service unavailable)');
    }
    const actor = principalRef(c.principal);
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('ctx.templates:' || $1))`, [input.templateId]);
      const def = this.d.defaults.get(input.templateId);
      const max = Number((await tx.query<Row>('SELECT coalesce(max(version), 0) AS v FROM ctx.templates WHERE template_id = $1', [input.templateId])).rows[0]?.v ?? 0);
      const version = Math.max(max, def?.version ?? 0) + 1;
      const doc: ContextTemplate = { ...v.template, version };
      const docHash = hashObject(doc);
      const activeRow = (await tx.query<Row>(`SELECT version FROM ctx.templates WHERE template_id = $1 AND status = 'active'`, [input.templateId])).rows[0];
      const base = input.baseVersion ?? (activeRow ? Number(activeRow.version) : def?.version ?? null);
      await tx.query(`INSERT INTO ctx.templates (tenant_id, template_id, version, agent_role, task_type, status, doc, doc_hash, base_version, change_note, created_by)
        VALUES ($1,$2,$3,$4,$5,'draft',$6::jsonb,$7,$8,$9,$10)`, [c.tenantId, input.templateId, version, doc.agent_role, doc.task_type, JSON.stringify(doc), docHash, base, input.changeNote, actor]);
      await this.emit(tx, c.tenantId, 'context.template_version_created', actor, { templateId: input.templateId, version, docHash, baseVersion: base, changeNote: input.changeNote });
      if (input.activate) await this.activateTx(tx, c, input.templateId, version);
      return { templateId: input.templateId, version, docHash, status: input.activate ? 'active' : 'draft' };
    });
  }

  async activate(c: Caller, input: { templateId: string; version: number }) {
    this.require(c, ['lead', 'admin'], 'activating a context template');
    return this.d.db.withTenant(c.tenantId, (tx) => this.activateTx(tx, c, input.templateId, input.version));
  }

  private async activateTx(tx: SqlExecutor, c: Caller, templateId: string, version: number) {
    const actor = principalRef(c.principal);
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('ctx.templates:' || $1))`, [templateId]);
    const def = this.d.defaults.get(templateId);
    const row = (await tx.query<Row>('SELECT status FROM ctx.templates WHERE template_id = $1 AND version = $2', [templateId, version])).rows[0];
    const prev = (await tx.query<Row>(`SELECT version FROM ctx.templates WHERE template_id = $1 AND status = 'active'`, [templateId])).rows[0];
    if (!row && !(def && def.version === version)) throw new PlatformError('NOT_FOUND', `context template ${templateId} has no version ${version}`);
    if (row?.status === 'active') return { templateId, activeVersion: version, source: 'tenant' as const, changed: false };
    if (!row && !prev) return { templateId, activeVersion: version, source: 'default' as const, changed: false };
    await tx.query(`UPDATE ctx.templates SET status = 'retired' WHERE template_id = $1 AND status = 'active'`, [templateId]);
    if (row) await tx.query(`UPDATE ctx.templates SET status = 'active', activated_by = $3, activated_at = now() WHERE template_id = $1 AND version = $2`, [templateId, version, actor]);
    const source = row ? 'tenant' as const : 'default' as const;
    await this.emit(tx, c.tenantId, 'context.template_activated', actor, { templateId, version, source, previousVersion: prev ? Number(prev.version) : (def?.version ?? null) });
    return { templateId, activeVersion: version, source, changed: true };
  }

  async diff(c: Caller, templateId: string, from: number, to: number) {
    const [a, b] = await Promise.all([this.getTemplate(c, templateId, from), this.getTemplate(c, templateId, to)]);
    return { templateId, from, to, changes: diffTemplates(a.selected.doc, b.selected.doc) };
  }

  // ================================================================== manifests + preview
  async listManifests(c: Caller, f: { taskId?: string; runId?: string; kind?: 'build' | 'preview'; limit: number }) {
    const where: string[] = []; const params: unknown[] = [];
    if (f.taskId) { params.push(f.taskId); where.push(`task_id = $${params.length}`); }
    if (f.runId) { params.push(f.runId); where.push(`run_id = $${params.length}`); }
    if (f.kind) { params.push(f.kind); where.push(`kind = $${params.length}`); }
    params.push(Math.min(f.limit, READ_LIMIT));
    const rows = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>(
      `SELECT manifest_id, project_id, task_id, run_id, kind, package_ref, digest, agent_role, task_type, template_id, template_version, template_source, profile,
              token_budget, tokens_used, reserve, included_count, dropped_count, memory_abstained, created_by, created_at
         FROM ctx.manifests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, manifest_id DESC LIMIT $${params.length}`, params)).rows);
    return { items: rows.map((r) => this.manifestSummary(r)) };
  }
  private manifestSummary(r: Row) {
    return {
      manifestId: String(r.manifest_id), projectId: r.project_id ? String(r.project_id) : null, taskId: String(r.task_id), runId: r.run_id ? String(r.run_id) : null,
      kind: String(r.kind) as 'build' | 'preview', packageRef: String(r.package_ref), digest: String(r.digest), agentRole: String(r.agent_role), taskType: String(r.task_type),
      templateId: String(r.template_id), templateVersion: Number(r.template_version), templateSource: String(r.template_source), profile: String(r.profile),
      tokenBudget: Number(r.token_budget), tokensUsed: Number(r.tokens_used), reserve: Number(r.reserve), includedCount: Number(r.included_count), droppedCount: Number(r.dropped_count),
      memoryAbstained: r.memory_abstained == null ? null : Boolean(r.memory_abstained), createdBy: String(r.created_by), createdAt: iso(r.created_at),
    };
  }

  async getManifest(c: Caller, manifestId: string) {
    const r = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>('SELECT * FROM ctx.manifests WHERE manifest_id = $1', [manifestId])).rows[0]);
    if (!r) throw new PlatformError('NOT_FOUND', `context manifest ${manifestId} not found`);
    return {
      ...this.manifestSummary(r), sources: asJson<ManifestSource[]>(r.sources), items: asJson<ManifestItem[]>(r.items), dropped: asJson<ManifestDropped[]>(r.dropped),
      ledger: asJson<Record<string, unknown>[]>(r.ledger), providerErrors: strArr(asJson(r.provider_errors)),
    };
  }

  /** Tasks for the inspection picker: recently built/previewed first, then recent tasks without a manifest yet. */
  async inspectableTasks(c: Caller) {
    return this.d.db.withTenant(c.tenantId, async (tx) => {
      const withM = (await tx.query<Row>(`SELECT m.task_id, max(m.created_at) AS last, count(*) AS n, max(t.title) AS title, max(t.role) AS role, max(t.status) AS status
        FROM ctx.manifests m LEFT JOIN work.tasks t ON t.task_id = m.task_id GROUP BY m.task_id ORDER BY last DESC LIMIT 50`)).rows;
      const recent = (await tx.query<Row>(`SELECT task_id, title, role, status, updated_at FROM work.tasks WHERE node_kind = 'agent' ORDER BY updated_at DESC LIMIT 50`)).rows;
      const seen = new Set(withM.map((r) => String(r.task_id)));
      return {
        items: [
          ...withM.map((r) => ({ taskId: String(r.task_id), title: r.title ? String(r.title) : null, role: r.role ? String(r.role) : null, status: r.status ? String(r.status) : null, manifests: Number(r.n), lastManifestAt: iso(r.last) })),
          ...recent.filter((r) => !seen.has(String(r.task_id))).map((r) => ({ taskId: String(r.task_id), title: String(r.title), role: r.role ? String(r.role) : null, status: String(r.status), manifests: 0, lastManifestAt: null as string | null })),
        ],
      };
    });
  }

  /** TaskContract (proto JSON) for a platform task — what the harness would hand the context engine. */
  async contractFor(c: Caller, taskId: string): Promise<TaskContractJson> {
    const r = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>(
      `SELECT t.task_id, t.work_item_id, t.role, t.title, t.contract, t.contract_hash, t.budget, t.ownership_paths, w.project_id, w.risk_tier
         FROM work.tasks t JOIN work.work_items w ON w.work_item_id = t.work_item_id WHERE t.task_id = $1`, [taskId])).rows[0]);
    if (!r) throw new PlatformError('NOT_FOUND', `task ${taskId} not found`);
    if (!r.role) throw new PlatformError('BAD_INPUT', `task ${taskId} has no agent role (not an agent task)`, 'NOT_AGENT_TASK');
    const wrap = asJson<{ contract?: Record<string, unknown> } | null>(r.contract) ?? {};
    const k = (wrap.contract ?? {}) as Record<string, unknown>;
    const pick = (...keys: string[]) => keys.map((x) => k[x]).find((v) => v !== undefined && v !== null && v !== '');
    const acs = (pick('acceptance', 'acceptanceCriteria') as Array<Record<string, unknown>> | undefined) ?? [];
    const role = String(r.role);
    const budget = asJson<{ tokens?: number } | null>(r.budget);
    return {
      taskId: String(r.task_id), workItemId: String(r.work_item_id), scope: { tenantId: c.tenantId, projectId: String(r.project_id), principal: `agent:${role}`, role: ROLE_PB(role) },
      role: ROLE_PB(role), goal: String(pick('goal') ?? r.title), acceptance: acs.map((a, i) => ({ acId: String(a.ac_id ?? a.acId ?? `AC-${i + 1}`), statement: String(a.statement ?? '') })),
      nonGoals: strArr(pick('non_goals', 'nonGoals')), protectedPaths: strArr(pick('protected_paths', 'protectedPaths')),
      ownershipPaths: strArr(pick('ownership_paths', 'ownershipPaths') ?? r.ownership_paths), forbiddenActions: strArr(pick('forbidden_actions', 'forbiddenActions')),
      riskTier: `RISK_TIER_${String(r.risk_tier ?? 'T1')}`, memoryProfile: String(pick('memory_profile', 'memoryProfile') ?? ''), contextProfile: String(pick('context_profile', 'contextProfile') ?? ''),
      contractHash: r.contract_hash ? String(r.contract_hash) : '', ...(budget?.tokens ? { budget: { tokens: Number(budget.tokens) } } : {}),
    };
  }

  async preview(c: Caller, input: { taskId: string; taskType?: string; draft?: Record<string, unknown>; tokenBudget?: number; persist: boolean }) {
    this.require(c, ['member', 'lead', 'approver', 'admin'], 'previewing context');
    let draft: Record<string, unknown> | undefined;
    if (input.draft) {
      const v = validateTemplate(input.draft);
      if (!v.ok) throw new PlatformError('BAD_INPUT', `invalid draft template: ${v.errors.join('; ')}`, 'INVALID_TEMPLATE', v.errors);
      draft = v.template as unknown as Record<string, unknown>;
    }
    const contract = await this.contractFor(c, input.taskId);
    const touched = contract.ownershipPaths ?? [];
    const out = await this.d.ai.preview({
      contract, persist: input.persist, requestedBy: principalRef(c.principal), touchedPaths: touched,
      ...(input.taskType ? { taskType: input.taskType } : {}), ...(draft ? { draft } : {}), ...(input.tokenBudget ? { tokenBudget: input.tokenBudget } : {}),
    });
    if (input.persist) {
      const m = out.manifest;
      await this.d.db.withTenant(c.tenantId, (tx) => this.emit(tx, c.tenantId, 'context.preview_recorded', principalRef(c.principal),
        { manifestId: m.manifest_id, templateId: m.template_id, templateVersion: m.template_version, templateSource: m.template_source, digest: m.digest }, { taskId: input.taskId, projectId: contract.scope.projectId ?? '' }));
    }
    return { manifest: out.manifest, package: out.package };
  }

  // ================================================================== models: registry + routing changes
  async registry(c: Caller) {
    const [deployments, routing] = await Promise.all([this.d.gateway.deployments(c.tenantId), this.d.gateway.routing(c.tenantId)]);
    return { deployments, routing };
  }

  async listRoutingChanges(c: Caller) {
    const rows = await this.d.db.withTenant(c.tenantId, async (tx) => (await tx.query<Row>(
      `SELECT r.*, i.item_id FROM llm.routing_changes r LEFT JOIN exec.inbox_items i ON i.approval_id = r.approval_id ORDER BY r.created_at DESC LIMIT 100`)).rows);
    return { items: rows.map((r) => this.changeView(r)) };
  }
  private changeView(r: Row) {
    return {
      changeId: String(r.change_id), environment: String(r.environment) as 'production' | 'staging', status: String(r.status), override: asJson<Record<string, unknown>>(r.doc), docHash: String(r.doc_hash),
      baseVersion: Number(r.base_version), summary: String(r.summary), requestedBy: String(r.requested_by), approvalId: r.approval_id ? String(r.approval_id) : null,
      inboxItemId: r.item_id ? String(r.item_id) : null, appliedVersion: r.applied_version == null ? null : Number(r.applied_version), error: r.error ? String(r.error) : null,
      createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    };
  }

  async validateRouting(c: Caller, override: Record<string, unknown>) {
    this.require(c, ['admin'], 'validating a routing change');
    return this.d.gateway.validate(c.tenantId, override);
  }

  async requestRoutingChange(c: Caller, input: { environment: 'production' | 'staging'; override: Record<string, unknown>; summary: string }) {
    this.require(c, ['admin'], 'changing model routing');
    const v = await this.d.gateway.validate(c.tenantId, input.override);
    if (!v.ok) throw new PlatformError('BAD_INPUT', `invalid routing override: ${v.errors.join('; ')}`, 'INVALID_OVERRIDE', v.errors);
    const current = await this.d.gateway.routing(c.tenantId);
    const baseVersion = Number((current.active as { version?: number } | null)?.version ?? 0);
    const actor = principalRef(c.principal);
    const changeId = `rc_${hashObject({ t: c.tenantId, o: input.override, at: this.clock.now().toISOString(), r: Math.random() }).slice(0, 24)}`;
    const docHash = hashObject(input.override);
    const created = await this.d.db.withTenant(c.tenantId, async (tx) => {
      let approvalId: string | null = null; let packageHash: string | null = null;
      if (input.environment === 'production') {
        const tiers = Object.keys((input.override.tiers as Record<string, unknown> | undefined) ?? {});
        const { approval } = await this.d.inbox.requestApproval(c.tenantId, {
          requestedBy: actor, title: `Approve model routing change: ${input.summary}`.slice(0, 300),
          package: {
            action: ROUTING_ACTION, sideEffectClass: 'SE3',
            impact: { summary: input.summary, affectedComponents: ['model-gateway', ...tiers.map((t) => `tier:${t}`)], blastRadius: 'high' },
            risk: { notes: `production routing for tenant ${c.tenantId}; base override version ${baseVersion}${v.warnings.length ? `; warnings: ${v.warnings.join(' | ')}` : ''}` },
            rollbackPlan: `re-apply override version ${baseVersion} (or an empty override) through /context-models`,
            details: { changeId, environment: input.environment, override: input.override, overrideHash: v.hash, baseVersion },
          },
        }, { tenantId: c.tenantId, tx });
        approvalId = approval.approvalId; packageHash = approval.packageHash;
      }
      await tx.query(`INSERT INTO llm.routing_changes (change_id, tenant_id, environment, status, doc, doc_hash, base_version, summary, requested_by, approval_id, package_hash)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)`, [changeId, c.tenantId, input.environment, approvalId ? 'pending_approval' : 'approved', JSON.stringify(input.override), docHash, baseVersion, input.summary, actor, approvalId, packageHash]);
      await this.emit(tx, c.tenantId, 'model.routing_change_requested', actor, { changeId, environment: input.environment, docHash, baseVersion, approvalId, warnings: v.warnings });
      return { changeId, approvalId };
    });
    if (input.environment === 'staging') return this.applyChange(c.tenantId, changeId, actor);
    return this.getChange(c.tenantId, changeId);
  }

  private async getChange(tenantId: string, changeId: string) {
    const r = await this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      'SELECT r.*, i.item_id FROM llm.routing_changes r LEFT JOIN exec.inbox_items i ON i.approval_id = r.approval_id WHERE r.change_id = $1', [changeId])).rows[0]);
    if (!r) throw new PlatformError('NOT_FOUND', `routing change ${changeId} not found`);
    return this.changeView(r);
  }

  /** Manual apply (admin) — also used after an approval and for staging changes. Idempotent. */
  async apply(c: Caller, changeId: string) {
    this.require(c, ['admin'], 'applying a routing change');
    return this.applyChange(c.tenantId, changeId, principalRef(c.principal));
  }

  async applyChange(tenantId: string, changeId: string, actor: string) {
    const ch = await this.getChange(tenantId, changeId);
    if (ch.status === 'applied' || ch.status === 'cancelled' || ch.status === 'rejected' || ch.status === 'failed') return ch;
    if (ch.environment === 'production') {
      const a = ch.approvalId ? await this.d.inbox.getApproval(tenantId, ch.approvalId) : null;
      if (!a) throw new PlatformError('INTERNAL', `routing change ${changeId} has no approval`);
      if (a.decision && a.decision !== 'approved') return this.finish(tenantId, changeId, 'rejected', actor, { error: `approval ${String(a.decision)}` });
      if (a.decision !== 'approved') throw new PlatformError('APPROVAL_REQUIRED', `routing change ${changeId} is waiting for its Inbox approval`, 'AWAITING_APPROVAL');
      const pkgHash = (await this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT package_hash FROM llm.routing_changes WHERE change_id = $1', [changeId])).rows[0]))?.package_hash;
      if (a.packageHash !== pkgHash) throw new PlatformError('BAD_INPUT', 'approval package does not match the change (hash mismatch)', 'PACKAGE_MISMATCH');
    }
    const res = await this.d.gateway.put(tenantId, { override: ch.override, applied_by: actor, expected_version: ch.baseVersion, change_id: changeId, ...(ch.approvalId ? { approval_id: ch.approvalId } : {}) });
    if (res.status === 200) return this.finish(tenantId, changeId, 'applied', actor, { appliedVersion: Number(res.body.version) });
    if (res.status === 409 || res.status === 422) {
      const msg = res.status === 409 ? `stale: routing changed since the request (active version ${String((res.body.error as { current_version?: number })?.current_version ?? '?')})` : `rejected by the gateway: ${JSON.stringify((res.body.error as { errors?: unknown })?.errors ?? res.body)}`;
      return this.finish(tenantId, changeId, 'failed', actor, { error: msg.slice(0, 1000) });
    }
    throw new PlatformError(res.status >= 500 ? 'UPSTREAM_TRANSIENT' : 'UPSTREAM_BROKEN', `model gateway refused the routing change (HTTP ${res.status})`, 'UPSTREAM');
  }

  private async finish(tenantId: string, changeId: string, status: 'applied' | 'failed' | 'rejected' | 'cancelled', actor: string, x: { appliedVersion?: number; error?: string }) {
    await this.d.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query(`UPDATE llm.routing_changes SET status = $2, applied_version = $3, error = $4, updated_at = now() WHERE change_id = $1 AND status IN ('pending_approval','approved')`,
        [changeId, status, x.appliedVersion ?? null, x.error ?? null]);
      if (r.rowCount) await this.emit(tx, tenantId, `model.routing_change_${status}`, actor, { changeId, ...(x.appliedVersion ? { appliedVersion: x.appliedVersion } : {}), ...(x.error ? { error: x.error } : {}) });
    });
    return this.getChange(tenantId, changeId);
  }

  async cancel(c: Caller, changeId: string) {
    this.require(c, ['admin'], 'cancelling a routing change');
    const ch = await this.getChange(c.tenantId, changeId);
    if (ch.status !== 'pending_approval' && ch.status !== 'approved') throw new PlatformError('BAD_INPUT', `routing change ${changeId} is ${ch.status}`, 'INVALID_STATE');
    if (ch.inboxItemId) {
      try { await this.d.inbox.cancel(c.tenantId, ch.inboxItemId, principalRef(c.principal), 'routing change cancelled'); } catch (e) { this.d.logger?.warn({ err: String(e) }, 'inbox item cancel failed'); }
    }
    return this.finish(c.tenantId, changeId, 'cancelled', principalRef(c.principal), {});
  }

  /** In-process hook: `approval.decided` for a routing change / credential change → apply (approved) or drop. Retries until committed. */
  onEvent(e: { eventType: string; tenantId: string; payload: unknown }) {
    if (e.eventType !== 'approval.decided' && e.eventType !== 'approval.expired') return;
    const p = e.payload as { approvalId?: string; action?: string };
    if (!p.approvalId || (p.action !== ROUTING_ACTION && p.action !== CREDENTIAL_ACTION)) return;
    const run = p.action === ROUTING_ACTION ? (t: string, a: string) => this.reconcile(t, a) : (t: string, a: string) => this.reconcileCredential(t, a);
    const attempt = (n: number) => setTimeout(() => {
      if (this.stopped) return;
      run(e.tenantId, p.approvalId!).then((done) => { if (!done && n < 6) attempt(n + 1); })
        .catch((err) => { if (!this.stopped && n < 6) attempt(n + 1); else this.d.logger?.warn({ err: String(err), approvalId: p.approvalId }, 'routing change reconcile failed (apply manually)'); });
    }, 50 * 2 ** n).unref?.();
    attempt(0);
  }
  async reconcile(tenantId: string, approvalId: string): Promise<boolean> {
    const r = await this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>('SELECT change_id FROM llm.routing_changes WHERE approval_id = $1', [approvalId])).rows[0]);
    if (!r) return true;
    const a = await this.d.inbox.getApproval(tenantId, approvalId);
    if (!a?.decision) return false; // decision not committed yet
    await this.applyChange(tenantId, String(r.change_id), `system:approval:${approvalId}`);
    return true;
  }

  // ================================================================== provider credentials (binding contract)
  private async toViews(tenantId: string, vs: GatewayProviderView[]): Promise<ProviderView[]> {
    const approvals = vs.map((v) => v.pending?.approvalId).filter((x): x is string => !!x);
    const items = approvals.length ? await this.d.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT approval_id, item_id FROM exec.inbox_items WHERE approval_id = ANY($1::text[]) AND status = 'open'`, [approvals])).rows) : [];
    const byApproval = new Map(items.map((r) => [String(r.approval_id), String(r.item_id)]));
    return vs.map((v) => {
      const item = v.pending?.approvalId ? byApproval.get(v.pending.approvalId) : undefined;
      return {
        providerId: v.providerId, kind: v.kind, apiBase: v.apiBase ?? null, region: v.region ?? null, enabled: Boolean(v.enabled), hasCredential: Boolean(v.hasCredential),
        credentialUpdatedAt: v.credentialUpdatedAt ?? null, lastTest: v.lastTest ?? null, pendingApproval: item ? { inboxItemId: item } : null,
      };
    });
  }
  private async view(tenantId: string, v: GatewayProviderView): Promise<ProviderView> { return (await this.toViews(tenantId, [v]))[0]!; }

  async listProviders(c: Caller): Promise<ProviderView[]> {
    this.require(c, ['member', 'lead', 'approver', 'admin'], 'listing model providers');
    return this.toViews(c.tenantId, await this.d.gateway.providers(c.tenantId));
  }

  private async requestCredentialApproval(c: Caller, providerId: string, op: 'set' | 'clear', v: GatewayProviderView, settings: Record<string, unknown>): Promise<ProviderView> {
    const actor = principalRef(c.principal);
    const pendingVersion = v.pending?.version;
    if (!pendingVersion) throw new PlatformError('INTERNAL', 'model gateway did not record the pending change');
    const approvalId = await this.d.db.withTenant(c.tenantId, async (tx) => {
      const { approval } = await this.d.inbox.requestApproval(c.tenantId, {
        requestedBy: actor, title: `Approve model provider credential ${op}: ${providerId}`,
        package: {
          action: CREDENTIAL_ACTION, sideEffectClass: 'SE3',
          impact: { summary: `${op === 'set' ? 'Set / rotate' : 'Remove'} the ${settings.kind} credential of provider ${providerId} (production)`, affectedComponents: ['model-gateway', `provider:${providerId}`], blastRadius: 'high' },
          // the secret itself is never part of the package (write-only, encrypted in the gateway)
          details: { providerId, op, pendingVersion, ...settings },
        },
      }, { tenantId: c.tenantId, tx });
      await this.emit(tx, c.tenantId, 'model.provider_credential_change_requested', actor, { providerId, op, pendingVersion, approvalId: approval.approvalId, kind: settings.kind });
      return approval.approvalId;
    });
    return this.view(c.tenantId, await this.d.gateway.providerAction(c.tenantId, providerId, 'approval', { approval_id: approvalId, actor }));
  }

  async setCredential(c: Caller, input: SetCredentialInput): Promise<ProviderView> {
    this.require(c, ['admin'], 'changing model provider credentials');
    const actor = principalRef(c.principal);
    const pending = Boolean(this.d.credentialApprovals);
    const v = await this.d.gateway.putProvider(c.tenantId, input.providerId, {
      kind: input.kind, ...(input.apiBase ? { api_base: input.apiBase } : {}), ...(input.region ? { region: input.region } : {}),
      enabled: input.enabled ?? true, ...(input.secret !== undefined ? { secret: input.secret } : {}), actor, pending,
    });
    const settings = { kind: input.kind, apiBase: input.apiBase ?? null, region: input.region ?? null, enabled: input.enabled ?? true };
    if (pending) return this.requestCredentialApproval(c, input.providerId, 'set', v, settings);
    await this.d.db.withTenant(c.tenantId, (tx) => this.emit(tx, c.tenantId, 'model.provider_credential_set', actor, { providerId: input.providerId, ...settings, hasCredential: v.hasCredential }));
    return this.view(c.tenantId, v);
  }

  async clearCredential(c: Caller, input: { providerId: string }): Promise<ProviderView> {
    this.require(c, ['admin'], 'changing model provider credentials');
    const actor = principalRef(c.principal);
    const pending = Boolean(this.d.credentialApprovals);
    const v = await this.d.gateway.providerAction(c.tenantId, input.providerId, 'clear', { actor, pending });
    if (pending) return this.requestCredentialApproval(c, input.providerId, 'clear', v, { kind: v.kind });
    await this.d.db.withTenant(c.tenantId, (tx) => this.emit(tx, c.tenantId, 'model.provider_credential_cleared', actor, { providerId: input.providerId }));
    return this.view(c.tenantId, v);
  }

  async testProvider(c: Caller, input: { providerId: string }): Promise<ProviderView> {
    this.require(c, ['admin'], 'testing a model provider');
    const actor = principalRef(c.principal);
    const v = await this.d.gateway.providerAction(c.tenantId, input.providerId, 'test', { actor });
    await this.d.db.withTenant(c.tenantId, (tx) => this.emit(tx, c.tenantId, 'model.provider_tested', actor, { providerId: input.providerId, ok: v.lastTest?.ok ?? false, latencyMs: v.lastTest?.latencyMs ?? 0 }));
    return this.view(c.tenantId, v);
  }

  /** Approved → activate exactly the pending version the package names; rejected/expired → discard. */
  async reconcileCredential(tenantId: string, approvalId: string): Promise<boolean> {
    const a = await this.d.inbox.getApproval(tenantId, approvalId);
    if (!a) return true;
    if (!a.decision) return false;
    const det = (a.package.details ?? {}) as { providerId?: string; pendingVersion?: number; op?: string };
    if (!det.providerId || typeof det.pendingVersion !== 'number') return true;
    const actor = `system:approval:${approvalId}`;
    const approved = a.decision === 'approved';
    try {
      if (approved) await this.d.gateway.providerAction(tenantId, det.providerId, 'activate', { version: det.pendingVersion, actor });
      else await this.d.gateway.providerAction(tenantId, det.providerId, 'discard', { actor });
    } catch (e) {
      if (e instanceof PlatformError && (e.code === 'CONFLICT' || e.code === 'BAD_INPUT')) { this.d.logger?.warn({ err: String(e), approvalId }, 'credential change superseded'); return true; }
      throw e;
    }
    await this.d.db.withTenant(tenantId, (tx) => this.emit(tx, tenantId, approved ? 'model.provider_credential_activated' : 'model.provider_credential_discarded', actor,
      { providerId: det.providerId, op: det.op, pendingVersion: det.pendingVersion, approvalId }));
    return true;
  }

  // ================================================================== tools + usage
  async tools(c: Caller) {
    const cat = await this.d.tools.catalog(c.tenantId);
    const servers = new Map<string, { server: string; tools: number; statuses: string[]; checkedAt: string | null; errorCode: string | null }>();
    for (const t of cat.tools) for (const b of t.backends) {
      if (b.kind !== 'mcp') continue;
      const s = servers.get(b.backend) ?? { server: b.backend.replace(/^mcp_/, ''), tools: 0, statuses: [], checkedAt: null, errorCode: null };
      s.tools += 1; s.statuses.push(b.status);
      if (b.checkedAt && (!s.checkedAt || b.checkedAt > s.checkedAt)) { s.checkedAt = b.checkedAt; s.errorCode = b.errorCode; }
      servers.set(b.backend, s);
    }
    const worst = (xs: string[]) => (['unhealthy', 'missing', 'stale', 'unknown', 'healthy'].find((s) => xs.includes(s)) ?? 'unknown');
    return { tools: cat.tools, hiddenToolsets: cat.hiddenToolsets, mcpServers: [...servers.entries()].map(([backend, s]) => ({ backend, server: s.server, tools: s.tools, status: worst(s.statuses), checkedAt: s.checkedAt, errorCode: s.errorCode })) };
  }

  async usage(c: Caller, q: { days: number; projectId?: string }) {
    const since = new Date(this.clock.now().getTime() - q.days * 86_400_000).toISOString();
    const agg = await this.d.usage.aggregates(c.tenantId, since, q.projectId);
    return usageReport(agg, { days: q.days, since, projectId: q.projectId ?? null });
  }
}

export interface ManifestSource { source: string; enabled: boolean; priority: number | null; budget: number; used: number; items: number; dropped: number; required: boolean }
export interface ManifestItem { source: string; slot: string; ref: string; item_id: string; version: string | null; score: number | null; tokens: number; transform: string | null; required: boolean; trust: string; framing: string; content_hash: string; why: string; preview: string; redactions: number }
export interface ManifestDropped { source: string; slot: string; ref: string; reason: string; tokens: number; score: number | null; detail: string | null }
