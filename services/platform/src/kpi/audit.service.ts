/** Execution reconstruction (docs/03 §15.1): events (+ chain check), agent runs, policy decisions, tool calls, checkpoints. */
import type { Db } from '../db/db.js';
import { iso } from '../common/util.js';
import { rowToEvent, type PgEventStore } from '../events/event-store.js';

type Row = Record<string, unknown>;
export class AuditService {
  constructor(private readonly db: Db, private readonly events: PgEventStore) {}

  /** `id` may be an execution (agent session) id, an agent run id or a task id. */
  async reconstruct(tenantId: string, id: string) {
    const chain = await this.events.verifyChain(tenantId);
    return this.db.withTenant(tenantId, async (tx) => {
      const events = (await tx.query<Row>(`SELECT * FROM events.event_log WHERE execution_id = $1 OR task_id = $1 ORDER BY seq LIMIT 5000`, [id])).rows.map(rowToEvent);
      const runs = (await tx.query<Row>('SELECT * FROM exec.agent_runs WHERE agent_run_id = $1 OR task_id = $1 ORDER BY started_at', [id])).rows;
      const taskIds = [...new Set([...runs.map((r) => String(r.task_id)), ...events.map((e) => e.taskId).filter((x): x is string => !!x)])];
      const runIds = runs.map((r) => String(r.agent_run_id));
      const sessions = [id, ...runIds, ...taskIds.map((t) => `task:${t}`)];
      const decisions = (await tx.query<Row>('SELECT * FROM policy.decisions WHERE session_id = ANY($1::text[]) ORDER BY created_at LIMIT 5000', [sessions])).rows;
      const tools = runIds.length ? (await tx.query<Row>('SELECT * FROM exec.tool_invocations WHERE agent_run_id = ANY($1::text[]) ORDER BY created_at', [runIds])).rows : [];
      const checkpoints = taskIds.length ? (await tx.query<Row>('SELECT checkpoint_id, kind, sequence, created_at FROM exec.checkpoints WHERE task_id = ANY($1::text[]) ORDER BY sequence', [taskIds])).rows : [];
      return {
        executionId: id, taskId: taskIds[0] ?? null, workItemId: events.find((e) => e.workItemId)?.workItemId ?? null,
        chain: { valid: chain.ok, checked: chain.checked, brokenAt: chain.brokenAtSeq !== undefined ? String(chain.brokenAtSeq) : null, reason: chain.reason ?? null },
        events,
        agentRuns: runs.map((r) => ({ agentRunId: String(r.agent_run_id), adapter: String(r.adapter), model: String(r.model), status: String(r.status), startedAt: iso(r.started_at), endedAt: r.ended_at ? iso(r.ended_at) : null, usd: Number(r.usd), sandboxAttestation: String(r.sandbox_attestation), contractHash: String(r.contract_hash), contextDigest: r.context_digest ? String(r.context_digest) : null, harnessVersion: String(r.harness_version), adapterVersion: String(r.adapter_version) })),
        policyDecisions: decisions.map((d) => ({ decisionId: String(d.decision_id), phase: String(d.phase), verdict: String(d.verdict), decidedBy: String(d.decided_by), resource: String(d.resource), reason: d.reason ? String(d.reason) : null, createdAt: iso(d.created_at), decidingPolicies: (d.deciding_policies as string[]) ?? [] })),
        toolCalls: tools.map((t) => ({ toolCallId: String(t.tool_call_id), capability: String(t.capability), status: String(t.status), sideEffectClass: String(t.side_effect_class), errorCode: t.error_code ? String(t.error_code) : null, createdAt: iso(t.created_at), policyDecisionId: t.policy_decision_id ? String(t.policy_decision_id) : null })),
        checkpoints: checkpoints.map((c) => ({ checkpointId: String(c.checkpoint_id), kind: String(c.kind), sequence: Number(c.sequence), createdAt: iso(c.created_at) })),
      };
    });
  }
}
