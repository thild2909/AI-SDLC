/** Input schemas of the project-runs module (REST + tRPC). */
import { z } from 'zod';
import { AttachmentUploadInput } from '../api/schemas.js';
import { AUTONOMY_MODES } from './autonomy.js';

export const IdParam = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
export const AutonomyModeInput = z.enum(AUTONOMY_MODES);
export const RunBudgetInput = z.object({
  maxUsd: z.number().positive().max(1_000_000).optional(),
  maxTokens: z.number().int().positive().max(10_000_000_000).optional(),
  deadlineHours: z.number().positive().max(24 * 365).optional(),
  maxRounds: z.number().int().positive().max(100_000).optional(),
  maxReworkPerStory: z.number().int().min(0).max(10).optional(),
  wipLimit: z.number().int().min(1).max(20).optional(),
  includeShould: z.boolean().optional(),
}).strict();
export const StartRunInput = z.object({
  /** Natural-language request of the requester (any language). */
  request: z.string().trim().min(10).max(20_000),
  title: z.string().trim().min(1).max(200).optional(),
  mode: AutonomyModeInput.default('supervised'),
  attachments: z.array(AttachmentUploadInput).max(10).optional(),
  budget: RunBudgetInput.optional(),
}).strict();
export const CancelRunInput = z.object({ reason: z.string().trim().min(1).max(1000).default('cancelled by the requester') });
export const SetAutonomyInput = z.object({ mode: AutonomyModeInput }).strict();
export const DecisionsQuery = z.object({ runId: IdParam.optional(), limit: z.coerce.number().int().positive().max(1000).optional() });
export const RunQuery = z.object({ runId: IdParam.optional() });
