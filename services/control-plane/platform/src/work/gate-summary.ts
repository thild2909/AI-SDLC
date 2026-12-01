/** Gate summary: the only accepted justification for Completed / Specified / Done transitions. */
import { hashObject } from '../common/util.js';
import type { Gate, GateStatus } from '../common/contracts.js';

export interface GateSummaryEntry { gate: Gate; status: GateStatus; gateResultId: string; waiverApprovalId?: string }
export interface GateSummary { requiredGates: Gate[]; results: GateSummaryEntry[]; evaluatedAt?: string }
export interface GateSummaryEvaluation { passed: boolean; missing: Gate[]; failing: Gate[] }

/**
 * Passing = at least one required gate, and for every required gate the LATEST result is `passed`, or
 * `waived` backed by a waiver approval. blocked / stale / failed (i.e. not_run / skipped evidence) never pass.
 */
export function evaluateGateSummary(summary: GateSummary | undefined, mustInclude: Gate[] = []): GateSummaryEvaluation {
  if (!summary) return { passed: false, missing: [...mustInclude], failing: [] };
  const required = [...new Set([...summary.requiredGates, ...mustInclude])];
  const latest = new Map<Gate, GateSummaryEntry>();
  for (const r of summary.results) latest.set(r.gate, r);
  const missing: Gate[] = []; const failing: Gate[] = [];
  for (const g of required) {
    const r = latest.get(g);
    if (!r) { missing.push(g); continue; }
    if (!(r.status === 'passed' || (r.status === 'waived' && !!r.waiverApprovalId))) failing.push(g);
  }
  return { passed: required.length > 0 && missing.length === 0 && failing.length === 0, missing, failing };
}

/** Content hash binding a completion request to exactly the gate results the platform evaluated (evaluatedAt excluded). */
export function gateSummaryHash(s: GateSummary): string {
  const latest = new Map<Gate, GateSummaryEntry>();
  for (const r of s.results) latest.set(r.gate, r);
  return hashObject({
    requiredGates: [...s.requiredGates].sort(),
    results: [...latest.values()].sort((a, b) => a.gate.localeCompare(b.gate)).map((r) => ({ gate: r.gate, status: r.status, gateResultId: r.gateResultId, waiverApprovalId: r.waiverApprovalId })),
  });
}
