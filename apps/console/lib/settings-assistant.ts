/** Workspace assistant settings: schema + defaults (pure; server- and client-safe). No secrets live here. */
import { z } from 'zod';

export const ASSISTANT_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Default · best balance of capability and cost' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'Faster, lower cost' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'Fastest, cheapest' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', note: 'Most capable, highest cost' },
] as const;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export const AssistantSettingsSchema = z.object({
  model: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,80}$/, 'model id: lowercase letters, digits, dots and dashes'),
  effort: z.enum(EFFORTS),
  maxIterations: z.number().int().min(1).max(30),
  defaultMode: z.enum(['supervised', 'autonomous']),
  allowAutonomous: z.boolean(),
  refusalFallback: z.boolean(),
}).strict().refine((s) => s.allowAutonomous || s.defaultMode === 'supervised', { message: 'default mode cannot be autonomous when autonomous mode is disabled', path: ['defaultMode'] });
export type AssistantSettings = z.infer<typeof AssistantSettingsSchema>;

export const defaultAssistantSettings = (env: Record<string, string | undefined> = {}): AssistantSettings => ({
  model: env.MSN_ASSISTANT_MODEL || 'claude-opus-5-5',
  effort: 'medium',
  maxIterations: 12,
  defaultMode: 'supervised',
  allowAutonomous: true,
  refusalFallback: true,
});

export interface StoredSettings { version: number; updatedAt: string | null; updatedBy: string | null; assistant: AssistantSettings }

/** Effective mode for a chat request: autonomous is refused when an admin disabled it. */
export const effectiveMode = (requested: 'supervised' | 'autonomous', s: Pick<AssistantSettings, 'allowAutonomous'>) =>
  (requested === 'autonomous' && s.allowAutonomous ? 'autonomous' : 'supervised');
