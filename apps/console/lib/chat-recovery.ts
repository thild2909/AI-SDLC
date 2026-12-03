/**
 * Workspace chat failure handling (pure; unit-tested in test/chat-recovery.test.ts).
 *
 * Every failed assistant turn and every failed proposal card must leave the user a way forward:
 *  - an assistant turn that failed / was interrupted → Retry (re-ask the same question; the failed answer is replaced),
 *    or Continue after a step / cost limit, or Open settings when the model is not configured;
 *  - a failed proposal (platform refused, network, page reloaded mid-execution) → Retry with the same decision, unless
 *    it expired (the platform state it was based on may have changed) or this page is out of date (reload).
 */
import type { ChatTurn } from './chat';

/** Error codes a failed turn can carry: from the chat stream (`error` event) or set by the client. */
export type TurnErrorCode =
  | 'INTERRUPTED' | 'NETWORK' | 'RATE_LIMITED' | 'MAX_COST' | 'MAX_ITERATIONS' | 'TRUNCATED' | 'NOT_CONFIGURED'
  | 'UNAUTHORIZED' | 'FORBIDDEN' | 'BAD_REQUEST' | 'INTERNAL' | 'TOO_MANY_RUNS';

export interface FailureView {
  title: string;
  /** warn = nothing is broken, the turn just stopped (amber); error = something failed (red). */
  tone: 'warn' | 'error';
  /** Re-ask the same question (replaces the failed answer). */
  retry: boolean;
  /** Ask the agent to carry on from its partial work (step / cost limit, cut-off output). */
  continue: boolean;
  /** Offer "Stop my other running answers" (the concurrent-answer limit was reached). */
  stopOthers?: boolean | undefined;
  /** Where to fix it, when retrying alone cannot help. */
  fixHref: string | null;
  fixLabel: string | null;
  hint: string | null;
}

const KNOWN = new Set<string>(['INTERRUPTED', 'NETWORK', 'RATE_LIMITED', 'MAX_COST', 'MAX_ITERATIONS', 'TRUNCATED', 'NOT_CONFIGURED', 'UNAUTHORIZED', 'FORBIDDEN', 'BAD_REQUEST', 'INTERNAL', 'TOO_MANY_RUNS']);
export const normalizeTurnCode = (code: string | null | undefined): TurnErrorCode => (code && KNOWN.has(code) ? code as TurnErrorCode : 'INTERNAL');

/** Error code for a failed `/api/chat` request (HTTP status or a fetch exception). */
export function codeForHttp(status: number | null, bodyCode?: string | null): TurnErrorCode {
  if (status === null) return 'NETWORK';
  if (bodyCode === 'TOO_MANY_RUNS') return 'TOO_MANY_RUNS';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 400 || status === 413 || status === 422) return 'BAD_REQUEST';
  return 'INTERNAL';
}

export function describeTurnFailure(code: string | null | undefined, hasPartialAnswer: boolean): FailureView {
  const none = { fixHref: null, fixLabel: null, hint: null };
  switch (normalizeTurnCode(code)) {
    case 'INTERRUPTED': return { ...none, title: 'The answer was cut off', tone: 'warn', retry: true, continue: hasPartialAnswer,
      hint: 'The page was reloaded or closed while the assistant was working. If it was changing something, check the activity panel before retrying.' };
    case 'NETWORK': return { ...none, title: 'Connection lost', tone: 'warn', retry: true, continue: hasPartialAnswer };
    case 'RATE_LIMITED': return { ...none, title: 'Too many requests right now', tone: 'warn', retry: true, continue: false, hint: 'Wait a few seconds, then retry.' };
    case 'MAX_COST': return { title: 'Cost limit reached', tone: 'warn', retry: false, continue: true, fixHref: '/settings/assistant', fixLabel: 'Change the limit', hint: 'Continuing starts a new message with its own budget.' };
    case 'MAX_ITERATIONS': return { title: 'Step limit reached', tone: 'warn', retry: false, continue: true, fixHref: '/settings/assistant', fixLabel: 'Change the limit', hint: null };
    case 'TRUNCATED': return { ...none, title: 'The answer was cut off', tone: 'warn', retry: true, continue: true };
    case 'NOT_CONFIGURED': return { title: 'The assistant model is not configured', tone: 'error', retry: true, continue: false, fixHref: '/settings/assistant', fixLabel: 'Open assistant settings', hint: 'Fix the configuration, then retry.' };
    // The failed turn stays in the browser's chat history: after signing in again it must be retryable, not a dead end.
    case 'UNAUTHORIZED': return { title: 'Your session ended during this answer', tone: 'warn', retry: true, continue: false, fixHref: '/api/auth/expired?next=/workspace', fixLabel: 'Sign in again',
      hint: 'Already signed in again? Retry. Otherwise sign in first.' };
    case 'FORBIDDEN': return { ...none, title: 'Not allowed', tone: 'error', retry: true, continue: false };
    case 'BAD_REQUEST': return { ...none, title: 'The request was rejected', tone: 'error', retry: true, continue: false, hint: 'Large attachments are a common cause: remove them and retry.' };
    case 'TOO_MANY_RUNS': return { ...none, title: 'Too many answers running', tone: 'warn', retry: true, continue: false, stopOthers: true,
      hint: 'Your other answers keep working on the server. Wait for one to finish, or stop them all, then retry.' };
    case 'INTERNAL': return { ...none, title: 'Something went wrong', tone: 'error', retry: true, continue: hasPartialAnswer };
  }
}

export const CONTINUE_PROMPT = 'Continue from where you stopped. Do not repeat steps that already succeeded.';

/** Minimal message shape used to rebuild what the model is sent. */
export interface TurnSource {
  role: 'user' | 'assistant'; variant?: 'note' | undefined; text: string; error?: string | undefined;
  attachments?: ChatTurn['attachments'];
}

/** Model history from stored messages: failed answers without text are dropped; notes are marked as workspace notes. */
export function toTurns(messages: readonly TurnSource[]): ChatTurn[] {
  const turns = messages
    .filter((m) => !m.error || m.text)
    .map((m) => ({ role: m.role, text: clip(m.variant === 'note' ? `[Workspace note] ${m.text}` : m.text),
      // earlier turns never carry file content (only the new question may): names and kinds stay, bytes do not
      ...(m.attachments?.length ? { attachments: m.attachments.map(({ data: _d, text: _t, ...meta }) => meta) as ChatTurn['attachments'] } : {}) }));
  // /api/chat accepts at most MAX_TURNS messages; the new question is appended after this history
  return fitHistory(turns, MAX_TURNS - 1);
}

/**
 * Fit a conversation into the /api/chat limits: every text clipped to MAX_TURN_CHARS (start and end kept), at most
 * `max` turns — a long conversation keeps its latest turns (the agent re-reads the platform state anyway), starting on
 * a user turn that notes how many older messages were not resent. Used by the browser and, defensively, by the route.
 */
export function fitHistory<T extends { role: string; text: string }>(turns: readonly T[], max: number = MAX_TURNS): T[] {
  const clipped = turns.map((t) => (t.text.length > MAX_TURN_CHARS ? { ...t, text: clip(t.text) } : t));
  if (clipped.length <= max) return clipped;
  let kept = clipped.slice(-max);
  while (kept.length > 1 && kept[0]!.role !== 'user') kept = kept.slice(1);
  const [first, ...rest] = kept;
  return [{ ...first!, text: clip(`[Earlier conversation: ${clipped.length - kept.length} older message(s) not resent]\n\n${first!.text}`) }, ...rest];
}

/**
 * Limits of the /api/chat request body (app/api/chat/route.ts): at most MAX_TURNS messages of at most MAX_TURN_CHARS
 * characters each. A long conversation (many turns, long reports) used to exceed them and every new question was
 * refused with "invalid request" (2026-12-03).
 */
export const MAX_TURNS = 200;
export const MAX_TURN_CHARS = 40_000;
const CLIP_MARK = '\n\n[… middle of this message omitted …]\n\n';
function clip(text: string): string {
  if (text.length <= MAX_TURN_CHARS) return text;
  const keep = MAX_TURN_CHARS - CLIP_MARK.length;
  const head = Math.ceil(keep * 0.6);
  return text.slice(0, head) + CLIP_MARK + text.slice(text.length - (keep - head));
}

/**
 * Retry of the assistant message at `index`: everything before it is the history (it must end with the user's turn).
 * Returns null when there is nothing to re-ask (no user turn right before it).
 */
export function retryHistory(messages: readonly TurnSource[], index: number): { history: ChatTurn[]; hadAttachments: boolean } | null {
  if (index <= 0 || messages[index]?.role !== 'assistant') return null;
  const before = messages.slice(0, index);
  const last = before[before.length - 1];
  if (!last || last.role !== 'user') return null;
  return { history: toTurns(before), hadAttachments: !!last.attachments?.length };
}

// ---------------------------------------------------------------- proposals
export interface ProposalLike { state: string; expired?: boolean | undefined; stale?: boolean | undefined }
export type ProposalRecovery = 'retry' | 'reload' | 'ask_again' | null;

/** What a failed proposal card offers: retry the same decision, reload an out-of-date page, or ask for a new proposal. */
export function proposalRecovery(p: ProposalLike): ProposalRecovery {
  if (p.state !== 'failed') return null;
  if (p.expired) return 'ask_again';
  if (p.stale) return 'reload';
  return 'retry';
}
