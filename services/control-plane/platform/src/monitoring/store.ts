/**
 * Persistence of monitoring.* (migration 0034). PgMonitoringStore runs inside `Db.withTenant` (RLS as aeip_app);
 * InMemoryMonitoringStore backs the unit tests with the same semantics (open-fingerprint uniqueness, bug claim).
 */
import { monotonicFactory } from 'ulid';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { iso, json } from '../common/util.js';
import type { Db, SqlExecutor } from '../db/db.js';
import type { AiRca, IncidentEventRecord, IncidentRecord, IncidentStatus, IngestTokenRecord, Rca, Severity, SignalRecord } from './types.js';

/** Monotonic within the process: incident events written in the same millisecond keep their write order (ORDER BY at, event_id). */
const ulid = monotonicFactory();
export const monitoringId = (prefix: 'inc' | 'sig' | 'iev' | 'mit') => `${prefix}_${ulid().toLowerCase()}`;

export interface IncidentFilter { projectId?: string; environmentId?: string; status?: IncidentStatus; severity?: Severity; active?: boolean }
export interface SignalFilter { projectId?: string; environmentId?: string; incidentId?: string; name?: string; limit: number }

export interface MonitoringStore {
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>): Promise<T>;
  insertSignal(ctx: TxContext, s: SignalRecord): Promise<void>;
  listSignals(ctx: TxContext, f: SignalFilter): Promise<SignalRecord[]>;
  /** Values of the same metric in the same environment observed before `before` (most recent first). */
  metricHistory(ctx: TxContext, q: { projectId: string; environmentId: string | null; name: string; before: string; limit: number }): Promise<number[]>;
  openIncidentByFingerprint(ctx: TxContext, fingerprint: string): Promise<IncidentRecord | null>;
  insertIncident(ctx: TxContext, i: IncidentRecord): Promise<void>;
  /** Optimistic update (revision check); returns false when the row changed concurrently. */
  updateIncident(ctx: TxContext, i: IncidentRecord, expectedRevision: number): Promise<boolean>;
  getIncident(ctx: TxContext, id: string): Promise<IncidentRecord | null>;
  listIncidents(ctx: TxContext, f: IncidentFilter): Promise<IncidentRecord[]>;
  /** Claims the bug work item id (only when none is set). */
  claimBug(ctx: TxContext, incidentId: string, workItemId: string, at: string): Promise<boolean>;
  releaseBug(ctx: TxContext, incidentId: string, workItemId: string, at: string): Promise<void>;
  /** Stores the Monitoring Agent proposal (no revision bump: it never conflicts with lifecycle updates). */
  setAiRca(ctx: TxContext, incidentId: string, ai: AiRca): Promise<void>;
  appendEvent(ctx: TxContext, e: IncidentEventRecord): Promise<void>;
  events(ctx: TxContext, incidentId: string): Promise<IncidentEventRecord[]>;
  insertToken(ctx: TxContext, t: IngestTokenRecord): Promise<void>;
  getToken(ctx: TxContext, id: string): Promise<IngestTokenRecord | null>;
  listTokens(ctx: TxContext, projectId?: string): Promise<IngestTokenRecord[]>;
  revokeToken(ctx: TxContext, id: string, at: string): Promise<boolean>;
  touchToken(ctx: TxContext, id: string, at: string): Promise<void>;
}

type Row = Record<string, unknown>;
const optS = (v: unknown) => (v === null || v === undefined ? null : String(v));
const optIso = (v: unknown) => (v === null || v === undefined ? null : iso(v));
const optN = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const toSignal = (r: Row): SignalRecord => ({
  signalId: String(r.signal_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), environmentId: optS(r.environment_id), releaseId: optS(r.release_id), deploymentId: optS(r.deployment_id),
  source: r.source as SignalRecord['source'], kind: r.kind as SignalRecord['kind'], name: String(r.name), value: optN(r.value), threshold: optN(r.threshold), severity: (r.severity ?? null) as Severity | null,
  message: String(r.message ?? ''), labels: json<Record<string, string>>(r.labels) ?? {}, classification: r.classification as SignalRecord['classification'], fingerprint: String(r.fingerprint),
  resolved: r.resolved === true, anomalous: r.anomalous === true, incidentId: optS(r.incident_id), observedAt: iso(r.observed_at), createdAt: iso(r.created_at),
});
const toIncident = (r: Row): IncidentRecord => ({
  incidentId: String(r.incident_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), environmentId: optS(r.environment_id), releaseId: optS(r.release_id), deploymentId: optS(r.deployment_id),
  fingerprint: String(r.fingerprint), title: String(r.title), status: r.status as IncidentStatus, severity: r.severity as Severity, classification: r.classification as IncidentRecord['classification'],
  source: r.source as IncidentRecord['source'], signalCount: Number(r.signal_count), firstSeenAt: iso(r.first_seen_at), lastSeenAt: iso(r.last_seen_at),
  acknowledgedAt: optIso(r.acknowledged_at), acknowledgedBy: optS(r.acknowledged_by), mitigatedAt: optIso(r.mitigated_at), resolvedAt: optIso(r.resolved_at), resolvedBy: optS(r.resolved_by), resolution: optS(r.resolution),
  rca: r.rca === null || r.rca === undefined ? null : json<Rca>(r.rca), aiRca: r.ai_rca === null || r.ai_rca === undefined ? null : json<AiRca>(r.ai_rca), rollbackSuggested: r.rollback_suggested === true, bugWorkItemId: optS(r.bug_work_item_id), revision: Number(r.revision),
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});
const toEvent = (r: Row): IncidentEventRecord => ({
  eventId: String(r.event_id), tenantId: String(r.tenant_id), incidentId: String(r.incident_id), at: iso(r.at), kind: r.kind as IncidentEventRecord['kind'], actor: String(r.actor),
  summary: String(r.summary), detail: json<Record<string, unknown>>(r.detail) ?? {},
});
const toToken = (r: Row): IngestTokenRecord => ({
  tokenId: String(r.token_id), tenantId: String(r.tenant_id), projectId: String(r.project_id), environmentId: optS(r.environment_id), name: String(r.name), tokenHash: String(r.token_hash),
  tokenPrefix: String(r.token_prefix), createdBy: String(r.created_by), createdAt: iso(r.created_at), lastUsedAt: optIso(r.last_used_at), revokedAt: optIso(r.revoked_at),
});

export class PgMonitoringStore implements MonitoringStore {
  constructor(private readonly db: Db) {}
  private x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgMonitoringStore requires a transaction context'); return ctx.tx; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>): Promise<T> { return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx })); }

  async insertSignal(ctx: TxContext, s: SignalRecord) {
    await this.x(ctx).query(`INSERT INTO monitoring.signals (signal_id, tenant_id, project_id, environment_id, release_id, deployment_id, source, kind, name, value, threshold, severity, message, labels,
        classification, fingerprint, resolved, anomalous, incident_id, observed_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18,$19,$20,$21)`,
    [s.signalId, s.tenantId, s.projectId, s.environmentId, s.releaseId, s.deploymentId, s.source, s.kind, s.name, s.value, s.threshold, s.severity, s.message, JSON.stringify(s.labels),
      s.classification, s.fingerprint, s.resolved, s.anomalous, s.incidentId, s.observedAt, s.createdAt]);
  }
  async listSignals(ctx: TxContext, f: SignalFilter) {
    return (await this.x(ctx).query<Row>(`SELECT * FROM monitoring.signals WHERE ($1::text IS NULL OR project_id = $1) AND ($2::text IS NULL OR environment_id = $2) AND ($3::text IS NULL OR incident_id = $3)
        AND ($4::text IS NULL OR name = $4) ORDER BY observed_at DESC, signal_id DESC LIMIT $5`, [f.projectId ?? null, f.environmentId ?? null, f.incidentId ?? null, f.name ?? null, f.limit])).rows.map(toSignal);
  }
  async metricHistory(ctx: TxContext, q: { projectId: string; environmentId: string | null; name: string; before: string; limit: number }) {
    return (await this.x(ctx).query<{ value: number }>(`SELECT value FROM monitoring.signals WHERE project_id = $1 AND environment_id IS NOT DISTINCT FROM $2 AND name = $3 AND kind = 'metric'
        AND value IS NOT NULL AND observed_at < $4 ORDER BY observed_at DESC LIMIT $5`, [q.projectId, q.environmentId, q.name, q.before, q.limit])).rows.map((r) => Number(r.value));
  }
  async openIncidentByFingerprint(ctx: TxContext, fp: string) {
    const r = (await this.x(ctx).query<Row>(`SELECT * FROM monitoring.incidents WHERE fingerprint = $1 AND status <> 'resolved' FOR UPDATE`, [fp])).rows[0];
    return r ? toIncident(r) : null;
  }
  async insertIncident(ctx: TxContext, i: IncidentRecord) {
    await this.x(ctx).query(`INSERT INTO monitoring.incidents (incident_id, tenant_id, project_id, environment_id, release_id, deployment_id, fingerprint, title, status, severity, classification, source,
        signal_count, first_seen_at, last_seen_at, rca, rollback_suggested, bug_work_item_id, revision, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20,$21)`,
    [i.incidentId, i.tenantId, i.projectId, i.environmentId, i.releaseId, i.deploymentId, i.fingerprint, i.title, i.status, i.severity, i.classification, i.source,
      i.signalCount, i.firstSeenAt, i.lastSeenAt, i.rca ? JSON.stringify(i.rca) : null, i.rollbackSuggested, i.bugWorkItemId, i.revision, i.createdAt, i.updatedAt]);
  }
  async updateIncident(ctx: TxContext, i: IncidentRecord, expectedRevision: number) {
    const r = await this.x(ctx).query(`UPDATE monitoring.incidents SET title=$2, status=$3, severity=$4, classification=$5, signal_count=$6, last_seen_at=$7, acknowledged_at=$8, acknowledged_by=$9,
        mitigated_at=$10, resolved_at=$11, resolved_by=$12, resolution=$13, rca=$14::jsonb, rollback_suggested=$15, release_id=$16, deployment_id=$17, updated_at=$18, revision = revision + 1
      WHERE incident_id=$1 AND revision=$19`,
    [i.incidentId, i.title, i.status, i.severity, i.classification, i.signalCount, i.lastSeenAt, i.acknowledgedAt, i.acknowledgedBy, i.mitigatedAt, i.resolvedAt, i.resolvedBy, i.resolution,
      i.rca ? JSON.stringify(i.rca) : null, i.rollbackSuggested, i.releaseId, i.deploymentId, i.updatedAt, expectedRevision]);
    return (r.rowCount ?? 0) === 1;
  }
  async getIncident(ctx: TxContext, id: string) {
    const r = (await this.x(ctx).query<Row>('SELECT * FROM monitoring.incidents WHERE incident_id = $1', [id])).rows[0];
    return r ? toIncident(r) : null;
  }
  async listIncidents(ctx: TxContext, f: IncidentFilter) {
    return (await this.x(ctx).query<Row>(`SELECT * FROM monitoring.incidents WHERE ($1::text IS NULL OR project_id = $1) AND ($2::text IS NULL OR environment_id = $2) AND ($3::text IS NULL OR status = $3)
        AND ($4::text IS NULL OR severity = $4) AND (NOT $5::boolean OR status <> 'resolved') ORDER BY last_seen_at DESC, incident_id DESC LIMIT 2000`,
    [f.projectId ?? null, f.environmentId ?? null, f.status ?? null, f.severity ?? null, !!f.active])).rows.map(toIncident);
  }
  async claimBug(ctx: TxContext, incidentId: string, workItemId: string, at: string) {
    const r = await this.x(ctx).query('UPDATE monitoring.incidents SET bug_work_item_id = $2, updated_at = $3, revision = revision + 1 WHERE incident_id = $1 AND bug_work_item_id IS NULL', [incidentId, workItemId, at]);
    return (r.rowCount ?? 0) === 1;
  }
  async releaseBug(ctx: TxContext, incidentId: string, workItemId: string, at: string) {
    await this.x(ctx).query('UPDATE monitoring.incidents SET bug_work_item_id = NULL, updated_at = $3, revision = revision + 1 WHERE incident_id = $1 AND bug_work_item_id = $2', [incidentId, workItemId, at]);
  }
  async setAiRca(ctx: TxContext, incidentId: string, ai: AiRca) {
    await this.x(ctx).query('UPDATE monitoring.incidents SET ai_rca = $2::jsonb WHERE incident_id = $1', [incidentId, JSON.stringify(ai)]);
  }
  async appendEvent(ctx: TxContext, e: IncidentEventRecord) {
    await this.x(ctx).query('INSERT INTO monitoring.incident_events (event_id, tenant_id, incident_id, at, kind, actor, summary, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',
      [e.eventId, e.tenantId, e.incidentId, e.at, e.kind, e.actor, e.summary.slice(0, 2000), JSON.stringify(e.detail)]);
  }
  async events(ctx: TxContext, incidentId: string) {
    return (await this.x(ctx).query<Row>('SELECT * FROM monitoring.incident_events WHERE incident_id = $1 ORDER BY at, event_id', [incidentId])).rows.map(toEvent);
  }
  async insertToken(ctx: TxContext, t: IngestTokenRecord) {
    await this.x(ctx).query(`INSERT INTO monitoring.ingest_tokens (token_id, tenant_id, project_id, environment_id, name, token_hash, token_prefix, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [t.tokenId, t.tenantId, t.projectId, t.environmentId, t.name, t.tokenHash, t.tokenPrefix, t.createdBy, t.createdAt]);
  }
  async getToken(ctx: TxContext, id: string) {
    const r = (await this.x(ctx).query<Row>('SELECT * FROM monitoring.ingest_tokens WHERE token_id = $1', [id])).rows[0];
    return r ? toToken(r) : null;
  }
  async listTokens(ctx: TxContext, projectId?: string) {
    return (await this.x(ctx).query<Row>('SELECT * FROM monitoring.ingest_tokens WHERE ($1::text IS NULL OR project_id = $1) ORDER BY created_at DESC', [projectId ?? null])).rows.map(toToken);
  }
  async revokeToken(ctx: TxContext, id: string, at: string) {
    const r = await this.x(ctx).query('UPDATE monitoring.ingest_tokens SET revoked_at = $2 WHERE token_id = $1 AND revoked_at IS NULL', [id, at]);
    return (r.rowCount ?? 0) === 1;
  }
  async touchToken(ctx: TxContext, id: string, at: string) {
    await this.x(ctx).query(`UPDATE monitoring.ingest_tokens SET last_used_at = $2 WHERE token_id = $1 AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - interval '1 minute')`, [id, at]);
  }
}

/** In-memory store for unit tests (tenant-filtered, serialised transactions, snapshot rollback on error). */
export class InMemoryMonitoringStore implements MonitoringStore {
  signals: SignalRecord[] = [];
  incidents = new Map<string, IncidentRecord>();
  incidentEvents: IncidentEventRecord[] = [];
  tokens = new Map<string, IngestTokenRecord>();
  private chain: Promise<unknown> = Promise.resolve();

  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>): Promise<T> {
    const run = async () => {
      const snap = { signals: structuredClone(this.signals), incidents: structuredClone(this.incidents), events: structuredClone(this.incidentEvents), tokens: structuredClone(this.tokens) };
      try { return await fn({ tenantId }); } catch (e) {
        this.signals = snap.signals; this.incidents = snap.incidents; this.incidentEvents = snap.events; this.tokens = snap.tokens;
        throw e;
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
  private mine<T extends { tenantId: string }>(ctx: TxContext, xs: Iterable<T>): T[] { return [...xs].filter((x) => x.tenantId === ctx.tenantId); }

  async insertSignal(ctx: TxContext, s: SignalRecord) { this.signals.push(structuredClone({ ...s, tenantId: ctx.tenantId })); }
  async listSignals(ctx: TxContext, f: SignalFilter) {
    return this.mine(ctx, this.signals).filter((s) => (!f.projectId || s.projectId === f.projectId) && (!f.environmentId || s.environmentId === f.environmentId) && (!f.incidentId || s.incidentId === f.incidentId) && (!f.name || s.name === f.name))
      .sort((a, b) => b.observedAt.localeCompare(a.observedAt) || b.signalId.localeCompare(a.signalId)).slice(0, f.limit).map((s) => structuredClone(s));
  }
  async metricHistory(ctx: TxContext, q: { projectId: string; environmentId: string | null; name: string; before: string; limit: number }) {
    return this.mine(ctx, this.signals).filter((s) => s.projectId === q.projectId && s.environmentId === q.environmentId && s.name === q.name && s.kind === 'metric' && s.value !== null && s.observedAt < q.before)
      .sort((a, b) => b.observedAt.localeCompare(a.observedAt)).slice(0, q.limit).map((s) => s.value!);
  }
  async openIncidentByFingerprint(ctx: TxContext, fp: string) {
    const i = this.mine(ctx, this.incidents.values()).find((x) => x.fingerprint === fp && x.status !== 'resolved');
    return i ? structuredClone(i) : null;
  }
  async insertIncident(ctx: TxContext, i: IncidentRecord) {
    if (i.status !== 'resolved' && this.mine(ctx, this.incidents.values()).some((x) => x.fingerprint === i.fingerprint && x.status !== 'resolved')) throw new PlatformError('BUSY', 'an open incident with this fingerprint exists');
    this.incidents.set(i.incidentId, structuredClone({ ...i, tenantId: ctx.tenantId }));
  }
  async updateIncident(ctx: TxContext, i: IncidentRecord, expectedRevision: number) {
    const cur = this.incidents.get(i.incidentId);
    if (!cur || cur.tenantId !== ctx.tenantId || cur.revision !== expectedRevision) return false;
    this.incidents.set(i.incidentId, structuredClone({ ...cur, ...i, tenantId: cur.tenantId, fingerprint: cur.fingerprint, bugWorkItemId: cur.bugWorkItemId, aiRca: cur.aiRca ?? null, revision: cur.revision + 1 }));
    return true;
  }
  async setAiRca(ctx: TxContext, incidentId: string, ai: AiRca) {
    const cur = this.incidents.get(incidentId);
    if (cur && cur.tenantId === ctx.tenantId) this.incidents.set(incidentId, structuredClone({ ...cur, aiRca: ai }));
  }
  async getIncident(ctx: TxContext, id: string) {
    const i = this.incidents.get(id);
    return i && i.tenantId === ctx.tenantId ? structuredClone(i) : null;
  }
  async listIncidents(ctx: TxContext, f: IncidentFilter) {
    return this.mine(ctx, this.incidents.values()).filter((i) => (!f.projectId || i.projectId === f.projectId) && (!f.environmentId || i.environmentId === f.environmentId) && (!f.status || i.status === f.status)
      && (!f.severity || i.severity === f.severity) && (!f.active || i.status !== 'resolved'))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || b.incidentId.localeCompare(a.incidentId)).map((i) => structuredClone(i));
  }
  async claimBug(ctx: TxContext, incidentId: string, workItemId: string, at: string) {
    const i = this.incidents.get(incidentId);
    if (!i || i.tenantId !== ctx.tenantId || i.bugWorkItemId) return false;
    this.incidents.set(incidentId, { ...i, bugWorkItemId: workItemId, updatedAt: at, revision: i.revision + 1 });
    return true;
  }
  async releaseBug(ctx: TxContext, incidentId: string, workItemId: string, at: string) {
    const i = this.incidents.get(incidentId);
    if (i && i.tenantId === ctx.tenantId && i.bugWorkItemId === workItemId) this.incidents.set(incidentId, { ...i, bugWorkItemId: null, updatedAt: at, revision: i.revision + 1 });
  }
  async appendEvent(ctx: TxContext, e: IncidentEventRecord) { this.incidentEvents.push(structuredClone({ ...e, tenantId: ctx.tenantId })); }
  async events(ctx: TxContext, incidentId: string) {
    return this.mine(ctx, this.incidentEvents).filter((e) => e.incidentId === incidentId).sort((a, b) => a.at.localeCompare(b.at) || a.eventId.localeCompare(b.eventId)).map((e) => structuredClone(e));
  }
  async insertToken(ctx: TxContext, t: IngestTokenRecord) { this.tokens.set(t.tokenId, structuredClone({ ...t, tenantId: ctx.tenantId })); }
  async getToken(ctx: TxContext, id: string) { const t = this.tokens.get(id); return t && t.tenantId === ctx.tenantId ? structuredClone(t) : null; }
  async listTokens(ctx: TxContext, projectId?: string) {
    return this.mine(ctx, this.tokens.values()).filter((t) => !projectId || t.projectId === projectId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((t) => structuredClone(t));
  }
  async revokeToken(ctx: TxContext, id: string, at: string) {
    const t = this.tokens.get(id);
    if (!t || t.tenantId !== ctx.tenantId || t.revokedAt) return false;
    this.tokens.set(id, { ...t, revokedAt: at });
    return true;
  }
  async touchToken(ctx: TxContext, id: string, at: string) { const t = this.tokens.get(id); if (t && t.tenantId === ctx.tenantId) this.tokens.set(id, { ...t, lastUsedAt: at }); }
}
