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
  rateLimitPauseMs?: number;
}

/** Autonomous mode: how many times an unfinished goal resumes on its own before waiting for the user. */
export const MAX_AUTO_ROUNDS = 3;
const AUTO_PROMPT = (round: number) => `[Autonomous continuation ${round}/${MAX_AUTO_ROUNDS}] Keep driving the work to done: check progress, decide what is pending yourself, continue. Do not repeat steps that already succeeded.`;

/**
 * Errors after which an autonomous goal is resumed on its own (bounded by MAX_AUTO_ROUNDS): limits the next round
 * resets (steps, output length) and transient model/API failures. Never: the cost cap (a user/admin budget),
 * configuration, authentication, permission or a rejected request — those need a person.
 */
const RECOVERABLE = /^(MAX_ITERATIONS|TRUNCATED|RATE_LIMITED|INTERNAL|HTTP_(429|5\d\d))$/;
/** Pause before resuming after a rate limit. */
export const RATE_LIMIT_PAUSE_MS = 20_000;

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/**
 * One user turn = one or more assistant rounds. Supervised: one round. Autonomous: while the agent's own evaluation
 * says the goal is not achieved (platform agents still working, a limit reached) or a recoverable error stopped the
 * round, it resumes on its own — unless the round left a card for the user (a destructive decision, a question), which
 * waits for them. Intermediate `done` / recoverable `error` events are held back so the browser keeps showing the turn
 * as running; the last one is emitted when the turn really ends.
 */
export async function runTurn(request: ChatRequest, emit: (e: ChatEvent) => void, signal: AbortSignal, ctx: TurnContext): Promise<void> {
  const { owner, tenant } = ctx;
  const run = ctx.run ?? runAssistant;
  const autonomous = effectiveMode(request.mode, (ctx.settings ?? (await readSettings()).assistant)) === 'autonomous';
  const pauseMs = ctx.rateLimitPauseMs ?? RATE_LIMIT_PAUSE_MS;
  let messages: ChatTurn[] = request.messages;
  for (let round = 0; ; round++) {
    const r: { outcome: string | null; error: Extract<ChatEvent, { type: 'error' }> | null; done: ChatEvent | null; cards: number; text: string } =
      { outcome: null, error: null, done: null, cards: 0, text: '' };
    await run({ ...request, messages }, (e) => {
      if (e.type === 'done') { r.done = e; return; }
      if (e.type === 'error') { r.error = e; return; }
      if (e.type === 'evaluation') r.outcome = e.evaluation.outcome;
      if (e.type === 'ask' || e.type === 'proposal') r.cards++;
      if (e.type === 'text') r.text += e.delta;
      emit(e);
    }, signal, owner, tenant);
    if (signal.aborted) return;
    const left = autonomous && round < MAX_AUTO_ROUNDS && r.cards === 0;
    // An error without a code is a request problem (e.g. malformed history): retrying cannot help.
    const recoverable = !!r.error?.code && RECOVERABLE.test(r.error.code);
    const unfinished = !r.error && r.outcome !== null && r.outcome !== 'achieved';
    if (!left || (r.error && !recoverable) || (!r.error && !unfinished)) {
      emit(r.error ?? r.done ?? { type: 'done', stopReason: null, model: null });
      return;
    }
    const why = r.error ? `stopped (${r.error.code ?? 'error'}: ${r.error.message.slice(0, 160)})` : 'the goal is not done yet';
    emit({ type: 'continuation', round: round + 1, max: MAX_AUTO_ROUNDS });
    emit({ type: 'text', delta: `

---

_Autonomous continuation ${round + 1}/${MAX_AUTO_ROUNDS}: ${why}, continuing._

` });
    if (r.error?.code === 'RATE_LIMITED' || r.error?.code === 'HTTP_429') {
      emit({ type: 'status', text: 'Model API rate limit: resuming in a moment…' });
      await pause(pauseMs, signal);
      if (signal.aborted) return;
    }
    // Earlier turns carry file names only (same rule as the browser's history).
    messages = [
      ...messages.map((m) => (m.attachments?.length ? { ...m, attachments: m.attachments.map(({ name, mediaType, size, kind }) => ({ name, mediaType, size, kind })) } : m)),
      { role: 'assistant', text: r.text || '(no text)' },
      { role: 'user', text: AUTO_PROMPT(round + 1) },
    ];
  }
}
