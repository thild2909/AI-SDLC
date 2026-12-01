/**
 * Execution-chain reconstruction view-model (docs/03 §15.1): merges events, agent runs, policy decisions,
 * tool calls and checkpoints into one chronological chain. Pure; payloads are data, rendered as text only.
 */
export type ChainKind = 'event' | 'agent_run' | 'policy' | 'tool' | 'checkpoint';
export interface ChainEntry { key: string; at: string; kind: ChainKind; title: string; detail: string; status: string | null; seq: number | null }

export interface ReconstructionLike {
  events: readonly { seq?: number; eventId: string; eventType: string; actor: string; occurredAt: string; entryHash?: string }[];
  agentRuns: readonly { agentRunId: string; adapter: string; model: string; status: string; startedAt: string; endedAt: string | null; usd: number }[];
  policyDecisions: readonly { decisionId: string; phase: string; verdict: string; decidedBy: string; resource: string; reason: string | null; createdAt: string }[];
  toolCalls: readonly { toolCallId: string; capability: string; status: string; sideEffectClass: string; errorCode: string | null; createdAt: string; policyDecisionId: string | null }[];
  checkpoints: readonly { checkpointId: string; kind: string; sequence: number; createdAt: string }[];
}

const ORDER: Record<ChainKind, number> = { agent_run: 0, policy: 1, tool: 2, event: 3, checkpoint: 4 };

export function buildExecutionChain(r: ReconstructionLike): ChainEntry[] {
  const out: ChainEntry[] = [
    ...r.events.map((e) => ({ key: `ev:${e.eventId}`, at: e.occurredAt, kind: 'event' as const, title: e.eventType, detail: `${e.actor}${e.entryHash ? ` · #${e.entryHash.slice(0, 10)}` : ''}`, status: null, seq: e.seq ?? null })),
    ...r.agentRuns.map((a) => ({ key: `run:${a.agentRunId}`, at: a.startedAt, kind: 'agent_run' as const, title: `agent run ${a.agentRunId}`, detail: `${a.adapter} · ${a.model} · $${a.usd.toFixed(4)}${a.endedAt ? '' : ' · open'}`, status: a.status, seq: null })),
    ...r.policyDecisions.map((d) => ({ key: `pd:${d.decisionId}`, at: d.createdAt, kind: 'policy' as const, title: `${d.phase} ${d.resource}`, detail: `${d.decidedBy}${d.reason ? ` — ${d.reason}` : ''}`, status: d.verdict, seq: null })),
    ...r.toolCalls.map((t) => ({ key: `tc:${t.toolCallId}`, at: t.createdAt, kind: 'tool' as const, title: t.capability, detail: `${t.sideEffectClass}${t.errorCode ? ` · ${t.errorCode}` : ''}${t.policyDecisionId ? ` · policy ${t.policyDecisionId}` : ''}`, status: t.status, seq: null })),
    ...r.checkpoints.map((c) => ({ key: `cp:${c.checkpointId}`, at: c.createdAt, kind: 'checkpoint' as const, title: `${c.kind} checkpoint #${c.sequence}`, detail: c.checkpointId, status: null, seq: null })),
  ];
  return out.sort((a, b) => a.at.localeCompare(b.at) || ORDER[a.kind] - ORDER[b.kind] || (a.seq ?? 0) - (b.seq ?? 0) || a.key.localeCompare(b.key));
}

/** Tool calls without a recorded policy decision (should be none: every tool call passes the PEP). */
export function toolCallsWithoutDecision(r: Pick<ReconstructionLike, 'toolCalls'>): string[] {
  return r.toolCalls.filter((t) => !t.policyDecisionId).map((t) => t.toolCallId);
}
