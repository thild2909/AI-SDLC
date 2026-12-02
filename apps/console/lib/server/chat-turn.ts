/**
 * One workspace chat turn on the server (run by lib/server/chat-runs.ts, so it continues without the browser).
 */
import type { ChatEvent, ChatRequest, ChatTurn } from '../chat';
import { effectiveMode, type AssistantSettings } from '../settings-assistant';
import { runAssistant } from './assistant';
import { readSettings } from './console-settings';

export interface TurnContext {
  owner: string;
  tenant: string | null;
  /** Tests: the assistant loop and settings. */
  run?: typeof runAssistant;
  settings?: Pick<AssistantSettings, 'allowAutonomous'>;
}

/** Autonomous mode: how many times an unfinished goal resumes on its own before waiting for the user. */
export const MAX_AUTO_ROUNDS = 3;
const AUTO_PROMPT = (round: number) => `[Autonomous continuation ${round}/${MAX_AUTO_ROUNDS}] Keep driving the work to done: check progress, decide what is pending yourself, continue. Do not repeat steps that already succeeded.`;

/**
 * One user turn = one or more assistant rounds. Supervised: one round. Autonomous: while the agent's own evaluation
 * says the goal is not achieved (platform agents still working, a limit reached) and nothing failed, it resumes on
 * its own. Intermediate `done` events are held back so the browser keeps showing the turn as running.
 */
export async function runTurn(request: ChatRequest, emit: (e: ChatEvent) => void, signal: AbortSignal, ctx: TurnContext): Promise<void> {
  const { owner, tenant } = ctx;
  const run = ctx.run ?? runAssistant;
  const autonomous = effectiveMode(request.mode, (ctx.settings ?? (await readSettings()).assistant)) === 'autonomous';
  let messages: ChatTurn[] = request.messages;
  for (let round = 0; ; round++) {
    let outcome: string | null = null;
    let failed = false;
    let done: ChatEvent | null = null;
    let text = '';
    await run({ ...request, messages }, (e) => {
      if (e.type === 'done') { done = e; return; }
      if (e.type === 'evaluation') outcome = e.evaluation.outcome;
      if (e.type === 'error') failed = true;
      if (e.type === 'text') text += e.delta;
      emit(e);
    }, signal, owner, tenant);
    if (signal.aborted || failed) return;
    const more = autonomous && outcome !== null && outcome !== 'achieved' && round < MAX_AUTO_ROUNDS;
    if (!more) { if (done) emit(done); return; }
    emit({ type: 'continuation', round: round + 1, max: MAX_AUTO_ROUNDS });
    emit({ type: 'text', delta: `

---

_Autonomous continuation ${round + 1}/${MAX_AUTO_ROUNDS}: the goal is not done yet, continuing._

` });
    // Earlier turns carry file names only (same rule as the browser's history).
    messages = [
      ...messages.map((m) => (m.attachments?.length ? { ...m, attachments: m.attachments.map(({ name, mediaType, size, kind }) => ({ name, mediaType, size, kind })) } : m)),
      { role: 'assistant', text: text || '(no text)' },
      { role: 'user', text: AUTO_PROMPT(round + 1) },
    ];
  }
}
