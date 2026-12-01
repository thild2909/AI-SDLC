/**
 * Health Monitor (Agent Reach AR4): health is EVIDENCE {backend, fingerprint, itemCount, ok, at}, not a boolean.
 * - empty result = unhealthy; evidence expires after the freshness window; evidence for another fingerprint is stale;
 * - regression (pass → fail) raises an alert (stored + callback);
 * - doctor() = OFFLINE configuration checks (never calls a backend); check() = LIVE probe via backend.liveTest().
 */
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import type { Db } from '../db/pg.js';
import { systemClock, type Clock } from './clock.js';
import { classifyError, GatewayError, RETRYABLE_CODES, type ErrorCode } from './errors.js';
import type { ToolBackend, ToolSpec } from './types.js';

export interface HealthEvidence {
  evidenceId: string;
  tenantId: string;
  backend: string;
  fingerprint: string;
  itemCount: number;
  ok: boolean;
  source: 'live_check' | 'passive';
  errorCode?: ErrorCode;
  detail?: string;
  at: string;
}
export interface HealthRegression { alertId: string; backend: string; previous: HealthEvidence; current: HealthEvidence }

export interface HealthStore {
  record(e: HealthEvidence): Promise<void>;
  latest(tenantId: string, backend: string): Promise<HealthEvidence | undefined>;
  history(tenantId: string, backend: string, limit?: number): Promise<HealthEvidence[]>;
  recordAlert(r: HealthRegression): Promise<void>;
  alerts(tenantId: string, backend?: string): Promise<{ alertId: string; backend: string; at: string; errorCode?: string }[]>;
}

export class InMemoryHealthStore implements HealthStore {
  readonly rows: HealthEvidence[] = [];
  readonly alertRows: HealthRegression[] = [];
  async record(e: HealthEvidence) { this.rows.push({ ...e }); }
  async latest(tenantId: string, backend: string) {
    let best: HealthEvidence | undefined;
    for (const r of this.rows) if (r.tenantId === tenantId && r.backend === backend && (!best || r.at >= best.at)) best = r;
    return best ? { ...best } : undefined;
  }
  async history(tenantId: string, backend: string, limit = 50) {
    return this.rows.filter((r) => r.tenantId === tenantId && r.backend === backend).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  }
  async recordAlert(r: HealthRegression) { this.alertRows.push(r); }
  async alerts(tenantId: string, backend?: string) {
    return this.alertRows.filter((a) => a.current.tenantId === tenantId && (!backend || a.backend === backend))
      .map((a) => ({ alertId: a.alertId, backend: a.backend, at: a.current.at, ...(a.current.errorCode ? { errorCode: a.current.errorCode } : {}) }));
  }
}

interface HealthRow { evidence_id: string; tenant_id: string; backend: string; fingerprint: string; item_count: number; ok: boolean; source: string; error_code: string | null; detail: string | null; at: Date | string }
const fromRow = (r: HealthRow): HealthEvidence => {
  const e: HealthEvidence = {
    evidenceId: r.evidence_id, tenantId: r.tenant_id, backend: r.backend, fingerprint: r.fingerprint, itemCount: Number(r.item_count), ok: r.ok,
    source: r.source as HealthEvidence['source'], at: new Date(r.at).toISOString(),
  };
  if (r.error_code) e.errorCode = r.error_code as ErrorCode;
  if (r.detail) e.detail = r.detail;
  return e;
};

export class PgHealthStore implements HealthStore {
  constructor(private readonly db: Db) {}
  async record(e: HealthEvidence) {
    await this.db.withTenant(e.tenantId, (tx) => tx.query(
      `INSERT INTO tools.backend_health (evidence_id, tenant_id, backend, fingerprint, item_count, ok, source, error_code, detail, at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [e.evidenceId, e.tenantId, e.backend, e.fingerprint, e.itemCount, e.ok, e.source, e.errorCode ?? null, e.detail?.slice(0, 2000) ?? null, e.at],
    ));
  }
  async latest(tenantId: string, backend: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<HealthRow>(
      'SELECT * FROM tools.backend_health WHERE backend = $1 ORDER BY at DESC, evidence_id DESC LIMIT 1', [backend]));
    return r.rows[0] ? fromRow(r.rows[0]) : undefined;
  }
  async history(tenantId: string, backend: string, limit = 50) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<HealthRow>(
      'SELECT * FROM tools.backend_health WHERE backend = $1 ORDER BY at DESC, evidence_id DESC LIMIT $2', [backend, limit]));
    return r.rows.map(fromRow);
  }
  async recordAlert(a: HealthRegression) {
    await this.db.withTenant(a.current.tenantId, (tx) => tx.query(
      `INSERT INTO tools.health_alerts (alert_id, tenant_id, backend, previous_evidence_id, current_evidence_id, error_code, detail, at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [a.alertId, a.current.tenantId, a.backend, a.previous.evidenceId, a.current.evidenceId, a.current.errorCode ?? null, a.current.detail?.slice(0, 2000) ?? null, a.current.at],
    ));
  }
  async alerts(tenantId: string, backend?: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ alert_id: string; backend: string; at: Date; error_code: string | null }>(
      `SELECT alert_id, backend, at, error_code FROM tools.health_alerts ${backend ? 'WHERE backend = $1' : ''} ORDER BY at DESC LIMIT 100`, backend ? [backend] : []));
    return r.rows.map((x) => ({ alertId: x.alert_id, backend: x.backend, at: new Date(x.at).toISOString(), ...(x.error_code ? { errorCode: x.error_code } : {}) }));
  }
}

export type HealthStatus = 'healthy' | 'unhealthy' | 'stale' | 'unknown';
export interface DoctorIssue { severity: 'error' | 'warning'; toolId?: string; backend?: string; message: string }
export interface DoctorReport { ok: boolean; issues: DoctorIssue[] }

export interface HealthMonitorOptions {
  store?: HealthStore;
  clock?: Clock;
  /** Tenant under which platform-wide backend health is stored (RLS). */
  tenantId?: string;
  /** Freshness window (docs/03 §12.1 health.freshness_s = 3600). */
  freshnessMs?: number;
  liveTestTimeoutMs?: number;
  newId?: () => string;
  onRegression?: (r: HealthRegression) => void;
}

export const fingerprintOf = (b: ToolBackend): string => b.fingerprint?.() ?? 'unversioned';
export const fingerprintHash = (...parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

export class HealthMonitor {
  readonly store: HealthStore;
  readonly tenantId: string;
  private readonly clock: Clock;
  private readonly freshnessMs: number;
  private readonly liveTestTimeoutMs: number;
  private readonly newId: () => string;
  private readonly onRegression: ((r: HealthRegression) => void) | undefined;
  /** status() is on the hot path of every call: cache the latest evidence briefly. */
  private cache = new Map<string, { at: number; e: HealthEvidence | undefined }>();

  constructor(opts: HealthMonitorOptions = {}) {
    this.store = opts.store ?? new InMemoryHealthStore();
    this.clock = opts.clock ?? systemClock;
    this.tenantId = opts.tenantId ?? 'platform';
    this.freshnessMs = opts.freshnessMs ?? 3_600_000;
    this.liveTestTimeoutMs = opts.liveTestTimeoutMs ?? 20_000;
    this.newId = opts.newId ?? (() => `hev_${ulid().toLowerCase()}`);
    this.onRegression = opts.onRegression;
  }

  /** Record evidence and detect pass → fail regressions. */
  async record(input: Omit<HealthEvidence, 'evidenceId' | 'tenantId' | 'at'> & { at?: string }): Promise<{ evidence: HealthEvidence; regression?: HealthRegression }> {
    const previous = await this.store.latest(this.tenantId, input.backend);
    const evidence: HealthEvidence = {
      ...input, ok: input.ok && input.itemCount > 0, // an empty result is never healthy
      evidenceId: this.newId(), tenantId: this.tenantId, at: input.at ?? this.clock.now().toISOString(),
    };
    await this.store.record(evidence);
    this.cache.delete(input.backend);
    if (previous?.ok && !evidence.ok) {
      const regression: HealthRegression = { alertId: `alr_${ulid().toLowerCase()}`, backend: input.backend, previous, current: evidence };
      await this.store.recordAlert(regression);
      this.onRegression?.(regression);
      return { evidence, regression };
    }
    return { evidence };
  }

  /** Live probe via backend.liveTest(). */
  async check(backend: ToolBackend): Promise<{ evidence?: HealthEvidence; regression?: HealthRegression; skipped?: string }> {
    if (!backend.liveTest) return { skipped: 'backend has no live_test' };
    const fingerprint = fingerprintOf(backend);
    let itemCount = 0;
    let errorCode: ErrorCode | undefined;
    let detail: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const items = await Promise.race([
        backend.liveTest(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new GatewayError('TIMEOUT', `live test exceeded ${this.liveTestTimeoutMs}ms`)), this.liveTestTimeoutMs); }),
      ]);
      itemCount = Array.isArray(items) ? items.length : 0;
      if (!itemCount) detail = 'live test returned no items';
    } catch (e) {
      const c = classifyError(e);
      errorCode = c.code;
      detail = c.message;
    } finally {
      clearTimeout(timer);
    }
    return this.record({
      backend: backend.id, fingerprint, itemCount, ok: !errorCode && itemCount > 0, source: 'live_check',
      ...(errorCode ? { errorCode } : {}), ...(detail ? { detail } : {}),
    });
  }

  async status(backendId: string, fingerprint: string, freshnessMs = this.freshnessMs): Promise<HealthStatus> {
    const nowMs = this.clock.now().getTime();
    let c = this.cache.get(backendId);
    if (!c || nowMs - c.at > 5_000) {
      c = { at: nowMs, e: await this.store.latest(this.tenantId, backendId) };
      this.cache.set(backendId, c);
    }
    const e = c.e;
    if (!e) return 'unknown';
    if (e.fingerprint !== fingerprint) return 'stale';
    if (nowMs - new Date(e.at).getTime() > freshnessMs) return 'stale';
    return e.ok ? 'healthy' : 'unhealthy';
  }

  /** Offline configuration checks — never calls a backend. */
  async doctor(tools: readonly ToolSpec[], backends: ReadonlyMap<string, ToolBackend>): Promise<DoctorReport> {
    const issues: DoctorIssue[] = [];
    const used = new Set<string>();
    for (const t of tools) {
      const primary = t.backends[0]!;
      for (const b of t.backends) {
        used.add(b.id);
        const impl = backends.get(b.id);
        if (!impl) { issues.push({ severity: 'error', toolId: t.toolId, backend: b.id, message: 'backend is not registered' }); continue; }
        if (b.posture < primary.posture) issues.push({ severity: 'warning', toolId: t.toolId, backend: b.id, message: `posture ${b.posture} < primary ${primary.posture}: never used as fallback` });
        if (b.trust === 'low' && !t.effects.includes('carries_target_content')) issues.push({ severity: 'warning', toolId: t.toolId, backend: b.id, message: 'low-trust backend: output will be tagged untrusted' });
      }
      for (const c of t.retry.on) if (!RETRYABLE_CODES.has(c)) issues.push({ severity: 'error', toolId: t.toolId, message: `retry on non-retryable ${c}` });
    }
    for (const [id, impl] of backends) {
      if (!impl.liveTest) issues.push({ severity: 'warning', backend: id, message: 'no live_test: health cannot be proven' });
      if (!impl.fingerprint) issues.push({ severity: 'warning', backend: id, message: 'no fingerprint: pauses/evidence cannot be invalidated on change' });
      if (!used.has(id)) issues.push({ severity: 'warning', backend: id, message: 'backend not referenced by any tool' });
      const st = await this.status(id, fingerprintOf(impl));
      if (st === 'unknown' || st === 'stale') issues.push({ severity: 'warning', backend: id, message: `health evidence ${st}; run check()` });
      if (st === 'unhealthy') issues.push({ severity: 'error', backend: id, message: 'latest health evidence is failing' });
    }
    return { ok: !issues.some((i) => i.severity === 'error'), issues };
  }
}
