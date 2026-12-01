/**
 * Wire protocol between `/api/chat` and the AI Workspace (NDJSON, one event per line). Pure: shared by server and client.
 */
import type { AgentMode } from './nav';

export interface ChatTurn { role: 'user' | 'assistant'; text: string }

export interface ChatRequest {
  messages: ChatTurn[];
  mode: AgentMode;
  /** Optional focus the user picked in the workspace (sent to the model as context, not as instructions). */
  context?: { projectId?: string | undefined; workItemId?: string | undefined } | undefined;
}

/** A write action the assistant wants to take. In Supervised mode it waits for the user's confirmation in the UI. */
export type ProposedAction =
  | { kind: 'create_work_item'; input: { projectId: string; kind: string; title: string; description?: string | undefined; riskTier?: string | undefined; autonomy?: string | undefined } }
  | { kind: 'start_work_item'; input: { id: string } }
  | { kind: 'steer_task'; input: { id: string; message: string } }
  | { kind: 'answer_question'; input: { id: string; optionId?: string | undefined; answer?: string | undefined } };

export type ChatEvent =
  | { type: 'status'; text: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; ok: boolean; summary: string }
  | { type: 'proposal'; id: string; action: ProposedAction; rationale: string }
  | { type: 'error'; message: string; code?: string | undefined }
  | { type: 'done'; stopReason: string | null; model: string | null; usage?: { input: number; output: number } | undefined };

export const TOOL_LABELS: Readonly<Record<string, string>> = {
  list_projects: 'List projects',
  list_work_items: 'List work items',
  get_work_item: 'Read work item',
  get_task: 'Read task',
  list_task_events: 'Read task events',
  list_inbox: 'Read approvals & inbox',
  get_kpis: 'Read delivery KPIs',
  create_work_item: 'Create work item',
  start_work_item: 'Start work item',
  steer_task: 'Steer agent task',
  answer_question: 'Answer clarification',
};

export const ACTION_TITLES: Readonly<Record<ProposedAction['kind'], string>> = {
  create_work_item: 'Create work item',
  start_work_item: 'Start work item',
  steer_task: 'Steer running task',
  answer_question: 'Answer clarification question',
};

/** Parse an NDJSON chunk stream into events; returns the unconsumed tail. Tolerates partial lines. */
export function parseNdjson(buffer: string): { events: ChatEvent[]; rest: string } {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  const events: ChatEvent[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try { events.push(JSON.parse(t) as ChatEvent); } catch { /* skip malformed line */ }
  }
  return { events, rest };
}

/** Keep the transcript sent to the model bounded: last N turns, alternating roles, starting with a user turn. */
export function trimHistory(turns: ChatTurn[], max = 30): ChatTurn[] {
  const clean = turns.filter((t) => t.text.trim().length > 0).slice(-max);
  while (clean.length && clean[0]!.role !== 'user') clean.shift();
  const out: ChatTurn[] = [];
  for (const t of clean) {
    const last = out[out.length - 1];
    if (last && last.role === t.role) last.text = `${last.text}\n\n${t.text}`;
    else out.push({ ...t });
  }
  return out;
}
