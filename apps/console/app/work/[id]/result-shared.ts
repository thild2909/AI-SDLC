/** Shared by the Result section and the patch download route. */

/** The change set that carries the whole work item result (published by the orchestrator / harness: sourceRef `wi:<id>`). */
export const isWorkItemResult = (c: { sourceRef: string; taskId: string | null }, workItemId: string) =>
  !c.taskId && (c.sourceRef === `wi:${workItemId}` || c.sourceRef === `work_item:${workItemId}`);

export const patchHref = (workItemId: string, changeSetId?: string) =>
  `/work/${encodeURIComponent(workItemId)}/result${changeSetId ? `?changeSet=${encodeURIComponent(changeSetId)}` : ''}`;
