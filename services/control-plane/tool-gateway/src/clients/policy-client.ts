/**
 * msn.platform.v1.PolicyService client → PolicyEnforcer (phase TOOL_CALL, fail-closed: any RPC error ⇒ deny), and the
 * single-use policy decision token verifier.
 */
import * as grpc from '@grpc/grpc-js';
import type { Db } from '../db/pg.js';
import { isUniqueViolation } from '../db/pg.js';
import type { PolicyEnforcer, PolicyTokenVerifier, ToolPolicyRequest, ToolPolicyResult } from '../core/ports.js';
import { roleToProto, sideEffectToProto } from './enums.js';
import { PLATFORM_PROTO, serviceCtor, unary } from './proto.js';
import { toStruct } from './struct.js';

interface PolicyDecisionMsg {
  decision_id: string; verdict: string; reason: string; transformed_content: string; deciding_policies: string[];
}

export class GrpcPolicyEnforcer implements PolicyEnforcer {
  readonly client: grpc.Client;
  constructor(address: string, private readonly timeoutMs = 3_000, credentials = grpc.credentials.createInsecure(), private readonly bearerToken?: string) {
    const Ctor = serviceCtor(PLATFORM_PROTO, 'msn.platform.v1.PolicyService');
    this.client = new Ctor(address, credentials);
  }

  async evaluate(req: ToolPolicyRequest): Promise<ToolPolicyResult> {
    const { tool, args, ctx } = req;
    const result = req.phase === 'TOOL_RESULT';
    const msg = {
      phase: req.phase,
      scope: { tenant_id: ctx.tenantId, project_id: ctx.projectId ?? '', principal: ctx.principal ?? '', role: roleToProto(ctx.role) },
      session_id: ctx.sessionId ?? '', task_id: ctx.taskId ?? '',
      capability: tool.capability, action: result ? 'result' : 'invoke', resource: tool.toolId,
      // TOOL_RESULT: only the screening summary (never the raw output) — the PDP reads attrs.injection
      args: toStruct(result ? { tool_id: tool.toolId, injection: req.screening ?? {} } : args), effects: tool.effects, side_effect_class: sideEffectToProto(tool.sideEffectClass),
      // shell-like tools: the command is analysed by the policy engine (guard AnalyzeShell) as content
      content: !result && typeof args['command'] === 'string' ? (args['command'] as string) : '',
    };
    const md = new grpc.Metadata();
    if (this.bearerToken) md.set('authorization', `Bearer ${this.bearerToken}`);
    const d = await unary<typeof msg, PolicyDecisionMsg>(this.client, 'Evaluate', msg, this.timeoutMs, md);
    const verdict = d.verdict;
    if (verdict !== 'allow' && verdict !== 'ask' && verdict !== 'deny' && verdict !== 'transform') {
      return { verdict: 'deny', reason: `unknown verdict '${verdict}' (fail-closed)`, ...(d.decision_id ? { decisionId: d.decision_id } : {}) };
    }
    const out: ToolPolicyResult = { verdict, reason: d.reason || verdict };
    if (d.decision_id) out.decisionId = d.decision_id;
    if (verdict === 'transform') {
      try {
        const parsed = JSON.parse(d.transformed_content || 'null') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.args = parsed as Record<string, unknown>;
      } catch { /* no args ⇒ the gateway denies (fail-closed) */ }
    }
    return out;
  }

  close(): void { this.client.close(); }
}

/**
 * Validates a presented `policy_decision_id` against the policy decision log (policy.decisions, read-only, RLS) and
 * consumes it exactly once (tools.policy_token_uses, insert-only).
 * Accepted: an `allow` TOOL_CALL decision for this tool/capability, or the human resolution of an `ask`
 * (verdict allow, decided_by human, deciding_policies ∋ 'ask:<id>'), not older than `maxAgeMs`.
 * NOTE: PolicyService has no ValidateDecision RPC yet — reading the decision log directly is the interim contract.
 */
export class PgPolicyTokenVerifier implements PolicyTokenVerifier {
  constructor(private readonly db: Db, private readonly maxAgeMs = 30 * 60_000) {}

  async consume(input: { tenantId: string; decisionId: string; toolId: string; capability: string; taskId?: string }): Promise<{ ok: boolean; reason: string }> {
    return this.db.withTenant(input.tenantId, async (tx) => {
      const r = await tx.query<{ decision_id: string; verdict: string; phase: string; resource: string; decided_by: string; created_at: Date }>(
        `SELECT decision_id, verdict, phase, resource, decided_by, created_at FROM policy.decisions
          WHERE (decision_id = $1 OR ($2 = ANY(deciding_policies) AND decided_by = 'human'))
            AND verdict = 'allow' AND phase = 'TOOL_CALL'
          ORDER BY created_at DESC LIMIT 1`,
        [input.decisionId, `ask:${input.decisionId}`]);
      const d = r.rows[0];
      if (!d) return { ok: false, reason: 'no allow/approved TOOL_CALL decision with this id' };
      // the harness PEP names tool-call resources `capability:<cap>` (docs/06 §7); the gateway names them by tool id / capability
      const res = d.resource.startsWith('capability:') ? d.resource.slice('capability:'.length) : d.resource;
      if (res !== input.toolId && res !== input.capability) return { ok: false, reason: `decision was issued for '${d.resource}', not this tool` };
      if (Date.now() - new Date(d.created_at).getTime() > this.maxAgeMs) return { ok: false, reason: 'decision expired' };
      try {
        await tx.query('SAVEPOINT tok');
        await tx.query(
          'INSERT INTO tools.policy_token_uses (decision_id, tenant_id, tool_id, capability, task_id) VALUES ($1,$2,$3,$4,$5)',
          [input.decisionId, input.tenantId, input.toolId, input.capability, input.taskId ?? null]);
      } catch (e) {
        if (isUniqueViolation(e)) { await tx.query('ROLLBACK TO SAVEPOINT tok'); return { ok: false, reason: 'decision id already used (single-use)' }; }
        throw e;
      }
      return { ok: true, reason: 'approved decision consumed' };
    });
  }
}

/** In-memory verifier (tests / no database): pre-seeded approved decisions, single use. */
export class InMemoryPolicyTokenVerifier implements PolicyTokenVerifier {
  private used = new Set<string>();
  constructor(private readonly approved: Map<string, { tenantId: string; resource: string }> = new Map()) {}
  approve(decisionId: string, tenantId: string, resource: string) { this.approved.set(decisionId, { tenantId, resource }); }
  async consume(input: { tenantId: string; decisionId: string; toolId: string; capability: string }) {
    const d = this.approved.get(input.decisionId);
    if (!d || d.tenantId !== input.tenantId) return { ok: false, reason: 'unknown decision' };
    const res = d.resource.startsWith('capability:') ? d.resource.slice('capability:'.length) : d.resource;
    if (res !== input.toolId && res !== input.capability) return { ok: false, reason: 'decision issued for another tool' };
    if (this.used.has(input.decisionId)) return { ok: false, reason: 'decision id already used (single-use)' };
    this.used.add(input.decisionId);
    return { ok: true, reason: 'ok' };
  }
}
