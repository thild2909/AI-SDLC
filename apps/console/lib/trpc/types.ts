/** Router I/O types inferred from the platform's AppRouter (type-only import: no platform code is bundled). */
import type { AppRouter } from '@msn/platform/trpc';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';

export type { AppRouter };
export type RouterOutputs = inferRouterOutputs<AppRouter>;
export type RouterInputs = inferRouterInputs<AppRouter>;

export type KpiReport = RouterOutputs['metrics']['kpi'];
export type WorkItemDetail = RouterOutputs['workItems']['get'];
export type WorkItemRow = RouterOutputs['workItems']['list']['items'][number];
export type TaskSummary = WorkItemDetail['tasks'][number];
export type TaskView = RouterOutputs['tasks']['get'];
export type TaskEvent = RouterOutputs['tasks']['events']['items'][number];
export type EvidenceBundle = RouterOutputs['tasks']['evidenceBundle'];
export type PlanView = RouterOutputs['plans']['get'];
export type SpecVersionView = RouterOutputs['specs']['version'];
export type InboxItem = RouterOutputs['inbox']['list']['items'][number];
export type Traceability = RouterOutputs['workItems']['traceability'];
export type PolicyBundleView = RouterOutputs['policies']['get'];
export type Reconstruction = RouterOutputs['audit']['reconstruct'];
export type Project = RouterOutputs['projects']['list']['items'][number];
export type DecideInput = RouterInputs['inbox']['decide']['decision'];
export type CreateWorkItemInput = RouterInputs['workItems']['create'];
