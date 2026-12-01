/** Workspace assistant settings: schema + defaults (pure; server- and client-safe). No secrets live here. */
import { z } from 'zod';
import { webSearchMode } from './web-search-config';

/**
 * Backends the Workspace assistant can run on. Both speak the Anthropic Messages API, so the same Claude Agent SDK
 * (Claude Code) harness drives them; DeepSeek through its Anthropic-compatible endpoint
 * (https://api-docs.deepseek.com/guides/anthropic_api).
 */
export const ASSISTANT_PROVIDERS = ['anthropic', 'deepseek'] as const;
export type AssistantProvider = (typeof ASSISTANT_PROVIDERS)[number];

export interface AssistantProviderSpec {
  id: AssistantProvider;
  label: string;
  /** Console-server env var holding the key (never stored by the console, never sent to the browser). */
  keyEnv: string;
  /** Env var that overrides the endpoint, and the default endpoint (null = the Agent SDK default, api.anthropic.com). */
  baseEnv: string;
  defaultBase: string | null;
  models: readonly { id: string; label: string; note: string }[];
  defaultModel: string;
  /** Effort levels the backend accepts; others are mapped to the nearest one (see effortFor). */
  efforts: readonly (typeof EFFORTS)[number][];
  refusalFallback: boolean;
  docs: string;
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const ASSISTANT_PROVIDER_SPECS: Readonly<Record<AssistantProvider, AssistantProviderSpec>> = {
  anthropic: {
    id: 'anthropic', label: 'Claude (Anthropic)', keyEnv: 'ANTHROPIC_API_KEY', baseEnv: 'ANTHROPIC_BASE_URL', defaultBase: null,
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Default · best balance of capability and cost' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'Faster, lower cost' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'Fastest, cheapest' },
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', note: 'Most capable, highest cost' },
    ],
    defaultModel: 'claude-opus-5-5', efforts: EFFORTS, refusalFallback: true, docs: 'https://platform.claude.com/docs',
  },
  deepseek: {
    id: 'deepseek', label: 'DeepSeek', keyEnv: 'DEEPSEEK_API_KEY', baseEnv: 'DEEPSEEK_ANTHROPIC_BASE_URL', defaultBase: 'https://api.deepseek.com/anthropic',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash', note: 'Default · fast, low cost, text + images' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', note: 'Stronger reasoning, text only' },
    ],
    defaultModel: 'deepseek-flash', efforts: ['low', 'high', 'max'], refusalFallback: false, docs: 'https://api-docs.deepseek.com/guides/anthropic_api',
  },
};

/** @deprecated use ASSISTANT_PROVIDER_SPECS[provider].models */
export const ASSISTANT_MODELS = ASSISTANT_PROVIDER_SPECS.anthropic.models;

/** Nearest effort the backend accepts (DeepSeek: low / high / max; medium → high, xhigh → max). */
export function effortFor(provider: AssistantProvider, effort: (typeof EFFORTS)[number]): (typeof EFFORTS)[number] {
  const ok = ASSISTANT_PROVIDER_SPECS[provider].efforts;
  if (ok.includes(effort)) return effort;
  const i = EFFORTS.indexOf(effort);
  return [...ok].sort((a, b) => Math.abs(EFFORTS.indexOf(a) - i) - Math.abs(EFFORTS.indexOf(b) - i) || EFFORTS.indexOf(b) - EFFORTS.indexOf(a))[0]!;
}

export const AssistantSettingsSchema = z.object({
  provider: z.enum(ASSISTANT_PROVIDERS),
  model: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,80}$/, 'model id: lowercase letters, digits, dots and dashes'),
  effort: z.enum(EFFORTS),
  maxIterations: z.number().int().min(1).max(30),
  defaultMode: z.enum(['supervised', 'autonomous']),
  allowAutonomous: z.boolean(),
  refusalFallback: z.boolean(),
  /** Hard cost cap per Workspace message in USD (Agent SDK maxBudgetUsd); 0 = no cap. */
  maxCostUsd: z.number().min(0).max(50),
  /** Personal long-term memory (remember / forget notes per user). */
  personalMemory: z.boolean(),
}).strict()
  .refine((s) => s.allowAutonomous || s.defaultMode === 'supervised', { message: 'default mode cannot be autonomous when autonomous mode is disabled', path: ['defaultMode'] })
  .refine((s) => (s.provider === 'anthropic' ? s.model.startsWith('claude-') : !s.model.startsWith('claude-')), { message: 'model does not belong to the selected provider', path: ['model'] });
export type AssistantSettings = z.infer<typeof AssistantSettingsSchema>;

export const defaultAssistantSettings = (env: Record<string, string | undefined> = {}): AssistantSettings => {
  const provider: AssistantProvider = env.MSN_ASSISTANT_PROVIDER === 'deepseek' ? 'deepseek' : 'anthropic';
  return {
    provider,
    model: env.MSN_ASSISTANT_MODEL || ASSISTANT_PROVIDER_SPECS[provider].defaultModel,
    effort: 'medium',
    maxIterations: 16, // plan + evaluate use a few rounds of their own
    defaultMode: 'supervised',
    allowAutonomous: true,
    refusalFallback: true,
    maxCostUsd: 1,
    personalMemory: true,
  };
};

export interface StoredSettings { version: number; updatedAt: string | null; updatedBy: string | null; assistant: AssistantSettings }

/** Effective mode for a chat request: autonomous is refused when an admin disabled it. */
export const effectiveMode = (requested: 'supervised' | 'autonomous', s: Pick<AssistantSettings, 'allowAutonomous'>) =>
  (requested === 'autonomous' && s.allowAutonomous ? 'autonomous' : 'supervised');

/**
 * Why web search is unavailable for this provider (undefined = available). Claude uses Anthropic's server-side search;
 * other providers use the console's own `web_search` tool when a search engine is configured (lib/web-search-config).
 * Server-side callers pass `process.env`; without it only the Claude backend counts as available.
 */
export const webSearchUnavailable = (provider: AssistantProvider, env: Record<string, string | undefined> = {}): string | undefined => {
  const m = webSearchMode(provider, env);
  return m.kind === 'unavailable' ? m.reason : undefined;
};
