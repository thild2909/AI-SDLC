/**
 * tRPC sub-router `deliverables.*` (console Workspace deliverables pane). Viewer+ reads. Mount with
 * `deliverables: deliverablesRouter({ t, authed })` in router.ts.
 */
import { z } from 'zod';
import { DeliverableWorkItemId, SaveDocumentInput, SummaryInput, deliverablesApiOf } from '../deliverables/api.js';
import type { authed as Authed, t as Tt } from './router.js';

export interface DeliverablesProcedureKit { t: typeof Tt; authed: typeof Authed }

export function deliverablesRouter({ t, authed }: DeliverablesProcedureKit) {
  const api = (ctx: { facade: object }) => deliverablesApiOf(ctx.facade);
  return t.router({
    /** The 7 SDLC steps with their 32 deliverables (rendered content + preview view data) of one work item. */
    forWorkItem: authed.input(z.object({ workItemId: DeliverableWorkItemId })).query(({ ctx, input }) => api(ctx).forWorkItem(ctx.caller, input.workItemId)),
    /** Per work item (≤ 20): title, status and per-step ready / total counts. */
    summary: authed.input(SummaryInput).query(({ ctx, input }) => api(ctx).summary(ctx.caller, input.workItemIds)),
    /** Save a document written for a step (member+): fills `target` or is listed as an extra document of the step. */
    saveDocument: authed.input(SaveDocumentInput).mutation(({ ctx, input }) => api(ctx).saveDocument(ctx.caller, input)),
  });
}
