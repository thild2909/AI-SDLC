/**
 * Decision gate of the Workspace assistant's agent loop (pure; used by the Agent SDK `Stop` hook).
 *
 * The model's own `report_outcome` is a claim; this gate checks the turn before the answer reaches the user:
 *  1. Evaluation is mandatory once the agent planned or acted (no silent finish).
 *  2. Re-reasoning: a "partially achieved" verdict with plan steps still open gets one more planning round.
 *  3. Groundedness: every entity the answer links to (/work/<id>, /tasks/<id>, …) must appear in a tool result of this
 *     turn (tool grounding); otherwise the model is sent back to verify with tools or drop the claim.
 * Bounded: at most MAX_BLOCKS continuations per turn, so the gate can never loop.
 */
import type { Evaluation, PlanStep } from '../chat';

export const MAX_BLOCKS = 3;
const MAX_CORPUS = 2_000_000;

export interface TurnState {
  plan: PlanStep[] | null;
  acted: boolean;
  evaluation: Evaluation | null;
  /** Everything the tools returned this turn (and IDs from the conversation the user supplied). */
  corpus: string;
  blocks: number;
  replanned: boolean;
  groundingChecked: boolean;
}

export const newTurn = (seed = ''): TurnState => ({ plan: null, acted: false, evaluation: null, corpus: seed.slice(0, MAX_CORPUS), blocks: 0, replanned: false, groundingChecked: false });

export function observe(t: TurnState, text: string): void {
  if (t.corpus.length < MAX_CORPUS) t.corpus += `\n${text.slice(0, MAX_CORPUS - t.corpus.length)}`;
}

const ENTITY_LINK = /\]\((\/(?:work|tasks|inbox|reviews|deployments\/releases|architecture|evidence)\/([A-Za-z0-9_.:-]{3,120}))\)/g;

/** Platform entity ids the answer links to. */
export function linkedIds(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(ENTITY_LINK)) out.add(m[2]!);
  return [...out];
}

/** Linked ids that no tool result (or user-provided text) of this turn contains. */
export const ungrounded = (t: TurnState, text: string) => linkedIds(text).filter((id) => !t.corpus.includes(id));

export const openSteps = (t: TurnState) => (t.plan ?? []).filter((s) => s.status === 'pending' || s.status === 'in_progress');

export type GateDecision = { block: false } | { block: true; reason: string; kind: 'evaluate' | 'replan' | 'grounding' };

export function stopDecision(t: TurnState, finalText: string): GateDecision {
  if (t.blocks >= MAX_BLOCKS) return { block: false };
  if ((t.plan || t.acted) && !t.evaluation) {
    return { block: true, kind: 'evaluate', reason: 'Before finishing, call report_outcome: compare the result with the user\'s goal and your plan, list what tool results verified and what is still open. Then give the final answer.' };
  }
  const open = openSteps(t);
  if (t.evaluation?.outcome === 'partially_achieved' && open.length && !t.replanned) {
    t.replanned = true;
    return { block: true, kind: 'replan', reason: `Your plan still has open steps (${open.map((s) => `"${s.title}"`).join(', ')}). Re-plan: either complete them with the tools, or mark each as blocked/skipped with the reason via update_plan, then call report_outcome again.` };
  }
  const missing = t.groundingChecked ? [] : ungrounded(t, finalText);
  t.groundingChecked = true;
  if (missing.length) {
    return { block: true, kind: 'grounding', reason: `Grounding check: your answer links to ${missing.map((m) => `"${m}"`).join(', ')}, which no tool result in this turn contains. Verify each with a tool call, or remove the claim. Never invent IDs.` };
  }
  return { block: false };
}

/** Summary shown with the outcome card: how many linked entities were verified against tool results. */
export function groundingSummary(t: TurnState, finalText: string): { checked: number; unsupported: string[] } {
  return { checked: linkedIds(finalText).length, unsupported: ungrounded(t, finalText) };
}
