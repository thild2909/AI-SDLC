/**
 * Review readiness: the change review of a task's harness `workspace_diff` records the G2/G4/GD evidence (secret_scan,
 * sast, sca, docs_links, api_docs_sync) ASYNCHRONOUSLY after the diff is recorded (reviews.module.ts ReviewsHooks).
 * The orchestrator evaluates the task gates right after the harness reports completion, so without a rendezvous the
 * gates came back "missing evidence", the task went to needs_fix, the repair produced a new diff and the same race —
 * every writer task at T2+ looped to its repair limit.
 *
 * ReviewsHooks registers the in-flight deterministic analysis per task here; EvaluateGates (grpc/server.ts) waits for
 * it (bounded, below the orchestrator's 30 s activity timeout) before evaluating. In-process only: on a multi-replica
 * deployment the gRPC call may land on another replica, which then simply does not wait (previous behaviour).
 */
export class ReviewReadiness {
  private readonly inflight = new Map<string, Promise<void>>();

  /** Registers an in-flight analysis for the task; settles (never rejects) when `p` settles. */
  track(tenantId: string, taskId: string, p: Promise<unknown>): void {
    const key = `${tenantId}|${taskId}`;
    const settled: Promise<void> = p.then(() => undefined, () => undefined).finally(() => { if (this.inflight.get(key) === settled) this.inflight.delete(key); });
    this.inflight.set(key, settled);
  }

  pending(tenantId: string, taskId: string): boolean { return this.inflight.has(`${tenantId}|${taskId}`); }

  /** Waits until the task's in-flight analysis settled or `timeoutMs` elapsed. true = nothing (more) in flight. */
  async awaitTask(tenantId: string, taskId: string, timeoutMs: number): Promise<boolean> {
    const p = this.inflight.get(`${tenantId}|${taskId}`);
    if (!p) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs)); });
    try { return await Promise.race([p.then(() => true as const), timeout]); } finally { clearTimeout(timer); }
  }
}

/** Process-wide registry (ReviewsHooks writes, the gRPC EvaluateGates handler reads). */
export const reviewReadiness = new ReviewReadiness();
