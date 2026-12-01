import type { ProposedAction } from '@/lib/chat';
import type { AgentMode } from '@/lib/nav';

export interface ToolCall { id: string; name: string; input: unknown; ok?: boolean; summary?: string; at: number }
export type ProposalState = 'pending' | 'running' | 'done' | 'rejected' | 'failed';
export interface Proposal { id: string; action: ProposedAction; rationale: string; state: ProposalState; result?: string; href?: string }

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  /** `note` = a record of a user decision on a proposal (shown inline, sent to the model as user context). */
  variant?: 'note';
  text: string;
  tools: ToolCall[];
  proposals: Proposal[];
  status?: string | undefined;
  error?: string | undefined;
  errorCode?: string | undefined;
  streaming?: boolean;
  model?: string | null;
}

export interface Thread {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode: AgentMode;
  projectId?: string | undefined;
  messages: UiMessage[];
}

export const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
