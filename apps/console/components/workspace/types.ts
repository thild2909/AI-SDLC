import type { AskQuestion, ChatAttachment, Evaluation, PlanStep, ProposedAction } from '@/lib/chat';
import type { AgentMode } from '@/lib/nav';

export interface ToolCall { id: string; name: string; input: unknown; ok?: boolean; summary?: string; at: number }
export type ProposalState = 'pending' | 'running' | 'done' | 'rejected' | 'failed';
export interface Proposal {
  id: string; action: ProposedAction; rationale: string; state: ProposalState; result?: string; href?: string;
  /** epoch ms the proposal was received */ at?: number;
  /** The decision the user made (reason, option, reject): a retry repeats exactly this decision. */ decision?: DecisionInput | undefined;
  /** Times execution was attempted. */ attempts?: number | undefined;
  /** Not confirmed within PROPOSAL_TTL_MS: never retried, the user asks for a fresh proposal. */ expired?: boolean | undefined;
  /** This page does not know the action (newer server): reload instead of retrying. */ stale?: boolean | undefined;
}

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  /** `note` = a record of a user decision on a proposal (shown inline, sent to the model as user context). */
  variant?: 'note';
  text: string;
  /** Files sent with a user message (metadata only; content is never stored). */
  attachments?: Pick<ChatAttachment, 'name' | 'mediaType' | 'size' | 'kind'>[] | undefined;
  tools: ToolCall[];
  proposals: Proposal[];
  /** Planning: latest step list the agent published for this turn. */
  plan?: { goal: string; steps: PlanStep[] } | undefined;
  /** Evaluation: the agent's verdict on the goal. */
  evaluation?: Evaluation | undefined;
  /** Questions the assistant asked in the chat; answered in place, then the turn continues automatically. */
  asks?: AskCard[] | undefined;
  /** Personal memory changes made during this turn. */
  memory?: { action: 'saved' | 'forgotten'; text: string }[] | undefined;
  status?: string | undefined;
  error?: string | undefined;
  errorCode?: string | undefined;
  streaming?: boolean;
  model?: string | null;
  /** Server-side run producing this answer (lib/server/chat-runs.ts): the page re-attaches to it after a reload. */
  runId?: string | undefined;
  /** Index of the next run event to apply (events below it are already in this message). */
  cursor?: number | undefined;
}

export interface Thread {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode: AgentMode;
  projectId?: string | undefined;
  messages: UiMessage[];
  /**
   * Prompts waiting for the current answer to finish, sent in order (persisted, so nothing is lost on a page switch or
   * reload). `user` = typed while the assistant was working; `auto` = the workspace resumes the agent on its own
   * (all cards of `afterMsgId` settled, or an autonomous answer was cut off).
   */
  queue?: QueuedPrompt[] | undefined;
  /** Autonomous answers cut off by a console restart that were resumed automatically (bounded). */
  recoveries?: number | undefined;
  /** Hash of the content the server last acknowledged (chat-sync.ts); absent = never stored on the server. */
  syncedHash?: string | undefined;
}

export interface QueuedPrompt { id: string; text: string; kind: 'user' | 'auto'; /** auto: wait until every card of this message is settled */ afterMsgId?: string | undefined }

export const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export interface AskCard { id: string; questions: AskQuestion[]; context?: string | undefined; state: 'pending' | 'answered'; answers?: Record<string, string> | undefined }
/** Extra input for decision cards: a rejection reason, or the escalation option the user picked. */
export interface DecisionInput { rationale?: string | undefined; optionId?: string | undefined; /** approval: reject (request changes) instead of approve */ reject?: boolean | undefined }
