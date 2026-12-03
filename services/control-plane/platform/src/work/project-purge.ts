/**
 * Project deletion (console Projects → Delete, admin only): removes everything the project created, then the project.
 *
 *   1. mark the project `deleting` (no new work; the console shows progress)
 *   2. stop: cancel the project runs and the work item lifecycles (Temporal), cancel live harness sessions
 *   3. wait until nothing of the project runs any more (sessions, project runs, deployments in flight)
 *   4. undeploy: remove the app from every deployment target (docker container + volumes, k8s / ECS scale to zero …)
 *   5. previews: stop every live preview of the project's change sets (containers + source dirs)
 *   6. harness: sandboxes, task workspaces (clones, generated code) and integration repositories
 *   7. AI memory: MemoryService.Forget(project, erasure, hard)
 *   8. database: core.purge_project (every row in every module; GitHub branches / PRs its agents opened are expired so
 *      the tool-gateway GC deletes / closes them)
 *   9. blob store: attachments, knowledge files and evidence nothing else of the tenant references
 *  10. `project.purged` audit event (the tenant audit chain is kept on purpose)
 *
 * Every step is idempotent: a failed or interrupted deletion is resumed (retry from the console, or at platform start
 * for projects left `deleting`). Chats are stored in the user's browser; the console removes the project's chats there.
 */
import type { Db, SqlExecutor } from '../db/db.js';
import type { EventSink } from '../events/sink.js';
import type { BlobStore } from '../evidence/blob.js';
import type { Principal } from '../common/tx.js';
import { PlatformError } from '../common/errors.js';
import { principalRef } from '../inbox/inbox.service.js';

export type PurgeStepKey = 'stop' | 'drain' | 'undeploy' | 'previews' | 'harness' | 'memory' | 'database' | 'blobs' | 'audit';
export const PURGE_STEPS: { key: PurgeStepKey; label: string }[] = [
  { key: 'stop', label: 'Stop running work' },
  { key: 'drain', label: 'Wait for agents to stop' },
  { key: 'undeploy', label: 'Remove deployments' },
  { key: 'previews', label: 'Stop live previews' },
  { key: 'harness', label: 'Delete source code, sandboxes and workspaces' },
  { key: 'memory', label: 'Erase AI memory' },
  { key: 'database', label: 'Delete project data' },
  { key: 'blobs', label: 'Delete stored files' },
  { key: 'audit', label: 'Record the deletion' },
];

export interface PurgeStepView { key: PurgeStepKey; label: string; state: 'pending' | 'running' | 'done' | 'skipped' | 'failed'; detail: string | null }
export interface PurgeView {
  projectId: string; name: string; status: 'running' | 'done' | 'failed'; startedAt: string; finishedAt: string | null;
  steps: PurgeStepView[]; warnings: string[]; error: string | null;
}

export interface PurgeSnapshot { workItems: { id: string; status: string; workflowId: string | null; runId: string | null }[]; taskIds: string[]; changeSetIds: string[]; runs: { id: string; status: string; workflowId: string | null; runId: string | null }[] }

/** Ports (each optional: an unconfigured service is skipped with a warning, never silently). */
export interface PurgeDeps {
  db: Db;
  events: EventSink;
  signal?: (ref: { tenantId: string; workflowId: string; runId: string }, name: 'cancel', payload: Record<string, unknown>, actor: string) => Promise<void>;
  harnessSessions?: {
    list(tenantId: string, cursor?: string): Promise<{ items: { sessionId: string; workItemId: string; projectId: string; taskId: string; state: string }[]; nextCursor?: string | null | undefined }>;
    cancel(ref: { tenantId: string; sessionId: string }, cause: string, actor: string): Promise<void>;
  };
  harnessFiles?: { purge(tenantId: string, taskIds: string[], workItemIds: string[]): Promise<{ containers: number; workspaces: number; integrations: number; errors?: string[] }> };
  previews?: { purge(tenantId: string, changeSetIds: string[]): Promise<{ previews: number; containers: number }> };
  deployments?: {
    footprint(tenantId: string, projectId: string): Promise<{ inFlight: number; live: { name: string; undeployable: boolean }[] }>;
    undeploy(tenantId: string, by: Principal, projectId: string, reason: string): Promise<{ started: string[]; manual: string[] }>;
  };
  memory?: { forgetProject(tenantId: string, projectId: string): Promise<{ affected: number }> };
  blobs?: BlobStore;
  logger?: { info(msg: string, d?: Record<string, unknown>): void; warn(msg: string, d?: Record<string, unknown>): void };
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for work / deployments to settle (default 5 min each) and the poll interval (default 3 s). */
  drainTimeoutMs?: number;
  pollMs?: number;
}

const TERMINAL_SESSION = new Set(['ready', 'refused', 'failed', 'cancelled', 'completed', 'done']);
const ACTIVE_RUN = new Set(['starting', 'running', 'waiting_user']);
const TERMINAL_WI = new Set(['done', 'rejected', 'cancelled']);
const ACTOR = 'system:project-purge';

export class ProjectPurgeService {
  private readonly jobs = new Map<string, PurgeView>();
  private readonly running = new Map<string, Promise<void>>();
  constructor(private readonly d: PurgeDeps) {}

  private now() { return (this.d.now ?? (() => new Date()))().toISOString(); }
  private sleep(ms: number) { return (this.d.sleep ?? ((n) => new Promise<void>((r) => setTimeout(r, n))))(ms); }
  private key(t: string, p: string) { return `${t}\u0000${p}`; }

  /** Progress of a deletion started by this process (null: none — or the platform restarted and it resumes at boot). */
  status(tenantId: string, projectId: string): PurgeView | null {
    const v = this.jobs.get(this.key(tenantId, projectId));
    return v ? structuredClone(v) : null;
  }

  /**
   * Starts (or resumes) the deletion in the background. `confirmName` must equal the project name (typed by the admin).
   * Returns the initial progress view.
   */
  async start(tenantId: string, by: Principal, projectId: string, confirmName: string | null): Promise<PurgeView> {
    const k = this.key(tenantId, projectId);
    const cur = this.jobs.get(k);
    if (cur?.status === 'running') return structuredClone(cur);
    const row = await this.d.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query<{ name: string; status: string }>('SELECT name, status FROM core.projects WHERE project_id = $1 FOR UPDATE', [projectId]);
      const p = r.rows[0];
      if (!p) return null;
      if (confirmName !== null && confirmName.trim() !== p.name.trim()) throw new PlatformError('BAD_INPUT', 'the confirmation does not match the project name', 'CONFIRMATION_MISMATCH');
      if (p.status !== 'deleting') {
        await tx.query("UPDATE core.projects SET status = 'deleting' WHERE project_id = $1", [projectId]);
        await this.d.events.emit({ eventType: 'project.deletion_started', tenantId, projectId, actor: principalRef(by), payload: { name: p.name } }, { tenantId, tx });
      }
      return p;
    });
    if (!row) {
      if (cur) return structuredClone(cur); // already gone (finished job still in memory)
      throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
    }
    const view: PurgeView = {
      projectId, name: row.name, status: 'running', startedAt: this.now(), finishedAt: null, warnings: [], error: null,
      steps: PURGE_STEPS.map((s) => ({ ...s, state: 'pending', detail: null })),
    };
    this.jobs.set(k, view);
    const p = this.run(tenantId, by, projectId, view).finally(() => this.running.delete(k));
    this.running.set(k, p);
    return structuredClone(view);
  }

  /** Resumes deletions left `deleting` by a previous process (platform start). */
  async resumeAll(): Promise<number> {
    const rows = await this.d.db.system(async (tx) => (await tx.query<{ tenant_id: string; project_id: string }>("SELECT tenant_id, project_id FROM core.projects WHERE status = 'deleting'")).rows);
    for (const r of rows) {
      await this.start(r.tenant_id, { id: ACTOR, kind: 'service', roles: ['admin'] }, r.project_id, null)
        .catch((e: unknown) => this.d.logger?.warn('project deletion resume failed', { tenantId: r.tenant_id, projectId: r.project_id, error: msg(e) }));
    }
    return rows.length;
  }

  /** Tests: wait for the background run. */
  async settled(tenantId: string, projectId: string) { await this.running.get(this.key(tenantId, projectId)); }

  private async run(tenantId: string, by: Principal, projectId: string, v: PurgeView) {
    const step = async (key: PurgeStepKey, fn: () => Promise<string | null | undefined>) => {
      const s = v.steps.find((x) => x.key === key)!;
      s.state = 'running';
      try { s.detail = (await fn()) ?? null; s.state = 'done'; } catch (e) { s.state = 'failed'; s.detail = msg(e); throw e; }
    };
    const skip = (key: PurgeStepKey, why: string) => { const s = v.steps.find((x) => x.key === key)!; s.state = 'skipped'; s.detail = why; v.warnings.push(`${s.label}: ${why}`); };
    try {
      const snap = await this.snapshot(tenantId, projectId);
      await step('stop', () => this.stop(tenantId, snap));
      await step('drain', () => this.drain(tenantId, projectId, snap, v));
      if (this.d.deployments) await step('undeploy', () => this.undeploy(tenantId, by, projectId, v)); else skip('undeploy', 'deployments are not configured on this platform');
      if (this.d.previews) await step('previews', async () => { const r = await this.d.previews!.purge(tenantId, snap.changeSetIds); return `${r.previews} preview(s), ${r.containers} container(s)`; });
      else skip('previews', 'the preview runner is not configured');
      if (this.d.harnessFiles) {
        await step('harness', async () => {
          const r = await this.d.harnessFiles!.purge(tenantId, snap.taskIds, snap.workItems.map((w) => w.id));
          for (const e of r.errors ?? []) v.warnings.push(`harness: ${e}`);
          return `${r.workspaces} workspace(s), ${r.integrations} repositor${r.integrations === 1 ? 'y' : 'ies'}, ${r.containers} sandbox(es)`;
        });
      } else skip('harness', 'the harness runner HTTP endpoint is not configured');
      if (this.d.memory) await step('memory', async () => `${(await this.d.memory!.forgetProject(tenantId, projectId)).affected} memory item(s)`);
      else skip('memory', 'the AI memory service is not configured (memory rows are still deleted with the project data)');
      let blobs: string[] = [];
      await step('database', async () => {
        const r = await this.d.db.withTenant(tenantId, (tx) => purgeRows(tx, tenantId, projectId));
        blobs = r.orphanBlobs;
        const total = Object.values(r.counts).reduce((a, b) => a + (Number(b) || 0), 0);
        return `${total} row(s)`;
      });
      if (this.d.blobs) {
        await step('blobs', async () => {
          let n = 0;
          for (const sha of blobs) {
            try { await this.d.blobs!.delete(tenantId, sha); n++; } catch (e) { v.warnings.push(`blob ${sha.slice(0, 12)}: ${msg(e)}`); }
          }
          return `${n} file(s)`;
        });
      } else skip('blobs', 'no blob store');
      await step('audit', async () => {
        await this.d.db.withTenant(tenantId, (tx) => this.d.events.emit({
          eventType: 'project.purged', tenantId, projectId, actor: principalRef(by),
          payload: { name: v.name, steps: v.steps.map((s) => ({ key: s.key, state: s.state, detail: s.detail })), warnings: v.warnings },
        }, { tenantId, tx }));
        return null;
      });
      v.status = 'done';
      this.d.logger?.info('project deleted', { tenantId, projectId, warnings: v.warnings.length });
    } catch (e) {
      v.status = 'failed'; v.error = msg(e);
      this.d.logger?.warn('project deletion failed (retry resumes it)', { tenantId, projectId, error: v.error });
    } finally {
      v.finishedAt = this.now();
    }
  }

  private async snapshot(tenantId: string, projectId: string): Promise<PurgeSnapshot> {
    return this.d.db.withTenant(tenantId, async (tx) => {
      const wi = (await tx.query<{ id: string; status: string; workflow_id: string | null; run_id: string | null }>(
        `SELECT w.work_item_id AS id, w.status, o.workflow_id, o.run_id FROM work.work_items w
           LEFT JOIN work.orchestrations o ON o.tenant_id = w.tenant_id AND o.work_item_id = w.work_item_id
          WHERE w.project_id = $1`, [projectId])).rows;
      const ids = wi.map((w) => w.id);
      const tasks = ids.length ? (await tx.query<{ id: string }>(
        `SELECT task_id AS id FROM work.tasks WHERE work_item_id = ANY($1::text[])
           OR workflow_id IN (SELECT workflow_id FROM work.workflows WHERE work_item_id = ANY($1::text[]))`, [ids])).rows.map((r) => r.id) : [];
      const cs = (await tx.query<{ id: string }>('SELECT change_set_id AS id FROM review.change_sets WHERE project_id = $1', [projectId])).rows.map((r) => r.id);
      const runs = (await tx.query<{ id: string; status: string; workflow_id: string | null; workflow_run_id: string | null }>(
        'SELECT run_id AS id, status, workflow_id, workflow_run_id FROM work.project_runs WHERE project_id = $1', [projectId])).rows;
      return {
        workItems: wi.map((w) => ({ id: w.id, status: w.status, workflowId: w.workflow_id, runId: w.run_id })),
        taskIds: tasks, changeSetIds: cs, runs: runs.map((r) => ({ id: r.id, status: r.status, workflowId: r.workflow_id, runId: r.workflow_run_id })),
      };
    });
  }

  private async stop(tenantId: string, snap: PurgeSnapshot) {
    let signalled = 0; let failed = 0;
    if (this.d.signal) {
      const refs = [
        ...snap.runs.filter((r) => ACTIVE_RUN.has(r.status) && r.workflowId).map((r) => ({ workflowId: r.workflowId!, runId: r.runId ?? '' })),
        ...snap.workItems.filter((w) => !TERMINAL_WI.has(w.status) && w.workflowId).map((w) => ({ workflowId: w.workflowId!, runId: w.runId ?? '' })),
      ];
      for (const r of refs) {
        // a closed workflow rejects the signal: nothing to stop there
        try { await this.d.signal({ tenantId, ...r }, 'cancel', { reason: 'project deleted' }, ACTOR); signalled++; } catch { failed++; }
      }
    }
    const sessions = await this.liveSessions(tenantId, snap);
    for (const s of sessions) await this.d.harnessSessions!.cancel({ tenantId, sessionId: s }, 'project deleted', ACTOR).catch(() => undefined);
    return `${signalled} workflow(s) cancelled${failed ? ` (${failed} already closed)` : ''}, ${sessions.length} agent session(s) stopped`;
  }

  private async liveSessions(tenantId: string, snap: PurgeSnapshot): Promise<string[]> {
    if (!this.d.harnessSessions) return [];
    const wis = new Set(snap.workItems.map((w) => w.id)); const tasks = new Set(snap.taskIds);
    const out: string[] = []; let cursor: string | undefined; let pages = 0;
    do {
      const page = await this.d.harnessSessions.list(tenantId, cursor);
      for (const s of page.items) {
        if ((wis.has(s.workItemId) || tasks.has(s.taskId)) && !TERMINAL_SESSION.has(s.state.toLowerCase())) out.push(s.sessionId);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor && ++pages < 200);
    return out;
  }

  private async drain(tenantId: string, projectId: string, snap: PurgeSnapshot, v: PurgeView) {
    const deadline = Date.now() + (this.d.drainTimeoutMs ?? 300_000);
    for (;;) {
      const sessions = await this.liveSessions(tenantId, snap).catch(() => [] as string[]);
      const runs = await this.d.db.withTenant(tenantId, async (tx) => Number((await tx.query<{ n: string }>(
        "SELECT count(*) AS n FROM work.project_runs WHERE project_id = $1 AND status IN ('starting','running','waiting_user')", [projectId])).rows[0]?.n ?? 0));
      const deploys = this.d.deployments ? (await this.d.deployments.footprint(tenantId, projectId)).inFlight : 0;
      if (!sessions.length && !runs && !deploys) break;
      if (Date.now() > deadline) {
        v.warnings.push(`still running after the wait: ${sessions.length} agent session(s), ${runs} project run(s), ${deploys} deployment(s) — deleted anyway`);
        break;
      }
      for (const s of sessions) await this.d.harnessSessions!.cancel({ tenantId, sessionId: s }, 'project deleted', ACTOR).catch(() => undefined);
      await this.sleep(this.d.pollMs ?? 3000);
    }
    // the lifecycles' terminal activities (memory consolidation, evidence) run right after the cancel
    await this.sleep(Math.min(this.d.pollMs ?? 3000, 5000));
    return null;
  }

  private async undeploy(tenantId: string, by: Principal, projectId: string, v: PurgeView) {
    const dep = this.d.deployments!;
    const first = await dep.undeploy(tenantId, by, projectId, 'project deleted');
    for (const m of first.manual) v.warnings.push(`deployment on ${m} has no undeploy command: remove it from that target by hand`);
    const deadline = Date.now() + (this.d.drainTimeoutMs ?? 300_000);
    for (;;) {
      const f = await dep.footprint(tenantId, projectId);
      const waiting = f.live.filter((l) => l.undeployable);
      if (!waiting.length && !f.inFlight) break;
      if (Date.now() > deadline) { v.warnings.push(`undeploy did not finish on: ${waiting.map((l) => l.name).join(', ') || 'in-flight deployments'}`); break; }
      await this.sleep(this.d.pollMs ?? 3000);
    }
    return first.started.length ? `removed from ${first.started.join(', ')}` : 'nothing deployed';
  }
}

/** core.purge_project (migration 0063): one transaction, the caller's tenant (`withTenant` sets app.tenant_id). */
export async function purgeRows(tx: SqlExecutor, tenantId: string, projectId: string): Promise<{ counts: Record<string, number>; orphanBlobs: string[] }> {
  const r = await tx.query<{ r: { counts?: Record<string, number>; orphanBlobs?: string[] } }>('SELECT core.purge_project($1, $2) AS r', [tenantId, projectId]);
  const out = r.rows[0]?.r ?? {};
  return { counts: out.counts ?? {}, orphanBlobs: out.orphanBlobs ?? [] };
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
