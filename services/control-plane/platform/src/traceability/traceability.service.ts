/**
 * Traceability (docs/modules/traceability.md):
 *  - TraceabilityProjector — per tenant, reads the hash-chained event log after its cursor, persists typed spec
 *    requirements (spec approval packages) and sends one Knowledge Graph batch per event (projection.ts). At-least-once
 *    and idempotent: a batch is an identity upsert keyed by the projected records, the cursor (seq + event id) only
 *    advances past an event once it was applied; a transport failure stops the tenant's run and is retried on the
 *    next tick; a batch the graph rejects (BAD_INPUT …) is logged on the cursor and skipped so one record never blocks
 *    the stream. Without a knowledge service (tests / empty address) requirements are still persisted.
 *  - TraceabilityService — the end-to-end chain of a project / epic / feature / story (knowledge Traceability RPC)
 *    enriched with platform-only facts: monitoring signals per release (gap `release_without_monitoring_signal`),
 *    the persisted typed requirements and the projection freshness.
 */
import type pino from 'pino';
import { PlatformError } from '../common/errors.js';
import type { PgEventStore } from '../events/event-store.js';
import type { KnowledgeGraphPort } from './knowledge.client.js';
import { isProjected, projectEvent, type TraceFacts } from './projection.js';
import type { CursorStore, SpecRequirementsStore, StoredSpecRequirement } from './store.js';

export type EventReader = Pick<PgEventStore, 'query'>;
export interface ProjectorDeps {
  events: EventReader; facts: TraceFacts; requirements: SpecRequirementsStore; cursors: CursorStore;
  knowledge?: KnowledgeGraphPort | undefined; batchSize?: number; log?: Pick<pino.Logger, 'warn' | 'info'>;
}
export interface TenantRun { tenantId: string; events: number; projected: number; skipped: number; requirements: number; lastSeq: number; stopped?: string }

export class TraceabilityProjector {
  constructor(private readonly d: ProjectorDeps) {}

  async projectTenant(tenantId: string): Promise<TenantRun> {
    const cur = await this.d.cursors.get(tenantId);
    const events = await this.d.events.query(tenantId, { afterSeq: cur.lastSeq, limit: this.d.batchSize ?? 200 });
    const run: TenantRun = { tenantId, events: events.length, projected: 0, skipped: 0, requirements: 0, lastSeq: cur.lastSeq };
    let lastEventId: string | null = null;
    let lastError: string | null = cur.lastError;
    for (const e of events) {
      if (isProjected(e.eventType)) {
        try {
          const out = await projectEvent(tenantId, e, this.d.facts);
          if (out.requirements && out.requirements.items.length) run.requirements += await this.d.requirements.upsert(tenantId, out.requirements);
          if (out.batch && this.d.knowledge) {
            const r = await this.d.knowledge.record(tenantId, out.batch);
            if (r.ok) run.projected++;
            else {
              run.skipped++;
              lastError = `${e.eventType} ${e.eventId}: ${r.code} ${r.message}`.slice(0, 2000);
              this.d.log?.warn({ tenantId, eventId: e.eventId, eventType: e.eventType, code: r.code, err: r.message }, 'traceability batch rejected by the knowledge graph (skipped)');
            }
          }
        } catch (err) {
          run.stopped = `${e.eventType} ${e.eventId}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 2000);
          break; // transport / database failure: keep the cursor before this event, retry next tick
        }
      }
      run.lastSeq = e.seq;
      lastEventId = e.eventId;
    }
    if (run.lastSeq > cur.lastSeq || run.stopped) {
      await this.d.cursors.save(tenantId, { lastSeq: run.lastSeq, lastEventId, projectedDelta: run.projected, lastError: run.stopped ?? lastError });
    }
    return run;
  }

  /** One sweep over tenants whose event log is ahead of the cursor; one failing tenant never stops the others. */
  async sweep(): Promise<{ tenants: number; failed: string[]; runs: TenantRun[] }> {
    const tenants = await this.d.cursors.pendingTenants();
    const failed: string[] = [];
    const runs: TenantRun[] = [];
    for (const t of tenants) {
      try {
        const r = await this.projectTenant(t);
        runs.push(r);
        if (r.stopped) failed.push(t);
      } catch (e) {
        failed.push(t);
        this.d.log?.warn({ tenantId: t, err: e instanceof Error ? e.message : String(e) }, 'traceability projection failed for tenant');
      }
    }
    return { tenants: tenants.length, failed, runs };
  }
}

export interface ReleaseSignals { releaseSignals(tenantId: string, releaseIds: string[]): Promise<Map<string, number>> }
export interface TraceabilityDeps {
  facts: TraceFacts & ReleaseSignals; requirements: SpecRequirementsStore; cursors: CursorStore; knowledge?: KnowledgeGraphPort | undefined;
}

interface ChainRelease { releaseId?: string; state?: string; status?: string; incidents?: unknown[]; monitoringSignals?: number }
interface ChainItem { workItemId?: string; releases?: ChainRelease[]; gaps?: Array<Record<string, unknown>> }
interface ChainGap { code: string; severity: string; message: string; nodeKind: string; ref: string; workItemId?: string }

export class TraceabilityService {
  constructor(private readonly d: TraceabilityDeps) {}

  /** `id` is a project id or a work item id (any backlog level). */
  async trace(tenantId: string, id: string): Promise<Record<string, unknown>> {
    const wi = await this.d.facts.workItem(tenantId, id);
    const project = wi ? null : await this.d.facts.project(tenantId, id);
    if (!wi && !project) throw new PlatformError('NOT_FOUND', `no project or work item ${id}`, 'NOT_FOUND');
    const kind = wi ? 'work_item' as const : 'project' as const;
    const cursor = await this.d.cursors.get(tenantId);
    const projection = { lastSeq: cursor.lastSeq, updatedAt: cursor.updatedAt, lastError: cursor.lastError, projected: cursor.projected };
    const base = {
      root: { kind, ref: id, title: wi?.title ?? project?.name ?? '', level: wi?.level ?? null },
      projectId: wi?.projectId ?? project?.projectId ?? null,
      requirements: wi ? await this.d.requirements.list(tenantId, id) : [] as StoredSpecRequirement[],
      projection,
    };
    // degraded answers (no graph yet / knowledge service down) still carry the platform facts and say why
    const degraded = (code: string, severity: string, message: string) => {
      const gap: ChainGap = { code, severity, message, nodeKind: kind, ref: id };
      return { ...base, items: [], gaps: [gap], summary: { workItems: 0, gaps: 1, gapsBySeverity: { error: 0, warning: 0, info: 0, [severity]: 1 } }, degraded: code };
    };
    if (!this.d.knowledge) return degraded('knowledge_unavailable', 'error', 'the knowledge service is not configured (MSN_INTELLIGENCE_AI_ADDR)');
    let chain: Record<string, unknown>;
    try {
      chain = await this.d.knowledge.trace(tenantId, kind, `${kind}:${id}`);
    } catch (e) {
      if ((e as { code?: unknown }).code === 5) return degraded('not_projected', 'info', 'nothing has been projected into the knowledge graph for this item yet');
      return degraded('knowledge_unavailable', 'error', `knowledge service unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.enrichReleases(tenantId, chain);
    return { ...chain, ...base, root: { ...(chain.root as object ?? {}), ...base.root } };
  }

  /** Platform-only gap: a deployed release with neither a monitoring signal nor an incident has no production feedback. */
  private async enrichReleases(tenantId: string, chain: Record<string, unknown>) {
    const items = (chain.items ?? []) as ChainItem[];
    const ids = [...new Set(items.flatMap((i) => (i.releases ?? []).map((r) => r.releaseId).filter((x): x is string => !!x)))];
    const signals = await this.d.facts.releaseSignals(tenantId, ids);
    const gaps = (chain.gaps ?? []) as ChainGap[];
    const flagged = new Set<string>();
    for (const it of items) for (const r of it.releases ?? []) {
      const n = signals.get(r.releaseId ?? '') ?? 0;
      r.monitoringSignals = n;
      if (r.state === 'deployed' && n === 0 && !(r.incidents ?? []).length) {
        const g: ChainGap = { code: 'release_without_monitoring_signal', severity: 'warning', message: `release ${r.releaseId} is deployed but no monitoring signal was received`, nodeKind: 'release', ref: r.releaseId ?? '', ...(it.workItemId ? { workItemId: it.workItemId } : {}) };
        (it.gaps ??= []).push(g as unknown as Record<string, unknown>);
        if (!flagged.has(g.ref)) { gaps.push(g); flagged.add(g.ref); }
      }
    }
    chain.gaps = gaps;
    const summary = (chain.summary ?? {}) as Record<string, unknown>;
    summary.gaps = gaps.length;
    const bySev: Record<string, number> = { error: 0, warning: 0, info: 0 };
    for (const g of gaps) bySev[g.severity] = (bySev[g.severity] ?? 0) + 1;
    summary.gapsBySeverity = bySev;
    chain.summary = summary;
  }

  requirements(tenantId: string, workItemId: string, allVersions = false) {
    return this.d.requirements.list(tenantId, workItemId, { allVersions });
  }
}
