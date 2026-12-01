/**
 * Audit trail + cost record of Workspace-assistant turns (server-only): one JSON line per turn in
 * MSN_CONSOLE_AUDIT_FILE (default `<cwd>/.data/assistant-audit.jsonl`), rotated to `.1` past 50 MB.
 * Records who asked what of which model, every tool call / proposal / plan / outcome / safety flag, tokens, estimated
 * cost and latency — never attachment contents or tool result bodies (data minimisation).
 */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { ChatEvent } from '../chat';

export const auditFile = () => resolve(process.env.MSN_CONSOLE_AUDIT_FILE || resolve(process.cwd(), '.data', 'assistant-audit.jsonl'));
const MAX_BYTES = 50 * 1024 * 1024;

export interface TurnAudit {
  at: string; owner: string | null; mode: string; provider: string; model: string | null;
  promptChars: number; attachments: number;
  tools: { name: string; ok?: boolean; summary?: string }[];
  proposals: string[]; plan: { total: number; done: number } | null;
  outcome: string | null; grounding: { checked: number; unsupported: string[] } | null;
  safetyFlags: string[]; gateBlocks: number;
  usage: { input: number; output: number } | null; costUsd: number | null; durationMs: number;
  error: string | null;
}

export function newAudit(base: Pick<TurnAudit, 'owner' | 'mode' | 'provider' | 'promptChars' | 'attachments'>): TurnAudit {
  return { at: new Date().toISOString(), model: null, tools: [], proposals: [], plan: null, outcome: null, grounding: null, safetyFlags: [], gateBlocks: 0, usage: null, costUsd: null, durationMs: 0, error: null, ...base };
}

/** Fold one streamed event into the audit record. */
export function recordEvent(a: TurnAudit, e: ChatEvent): void {
  switch (e.type) {
    case 'tool_start': a.tools.push({ name: e.name }); break;
    case 'tool_result': { const t = [...a.tools].reverse().find((x) => x.ok === undefined); if (t) { t.ok = e.ok; t.summary = e.summary.slice(0, 200); } break; }
    case 'proposal': a.proposals.push(e.action.kind); break;
    case 'plan': a.plan = { total: e.steps.length, done: e.steps.filter((s) => s.status === 'done').length }; break;
    case 'evaluation': a.outcome = e.evaluation.outcome; a.grounding = e.evaluation.grounding ?? a.grounding; break;
    case 'error': a.error = `${e.code ?? 'ERROR'}: ${e.message.slice(0, 300)}`; break;
    case 'done': a.model = e.model; a.usage = e.usage ?? null; break;
    default: break;
  }
}

export async function writeAudit(a: TurnAudit): Promise<void> {
  const file = auditFile();
  try {
    await mkdir(dirname(file), { recursive: true });
    const size = await stat(file).then((s) => s.size).catch(() => 0);
    if (size > MAX_BYTES) await rename(file, `${file}.1`).catch(() => undefined);
    await appendFile(file, `${JSON.stringify(a)}\n`, 'utf8');
  } catch { /* auditing must never break the chat; failures surface in server logs only */ console.warn('assistant audit write failed'); }
}
