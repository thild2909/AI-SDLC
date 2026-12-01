/** Router I/O types of `architecture.*` (inferred from the platform AppRouter; type-only). */
import type { RouterInputs, RouterOutputs } from '@/lib/trpc/types';

type Out = RouterOutputs['architecture'];
export type DocDetail = Out['documents']['get'];
export type DocSummary = Out['documents']['list']['items'][number];
export type VersionRow = DocDetail['versions'][number];
export type DiagramRow = DocDetail['diagrams'][number];
export type VersionDiffView = Out['documents']['diff'];
export type AdrRow = Out['adrs']['list']['items'][number];
export type AdrDetail = Out['adrs']['get'];
export type CodeLink = Out['links']['list']['items'][number];
export type ArchForWorkItem = Out['forWorkItem'];
export type CreateAdr = RouterInputs['architecture']['adrs']['create'];
export type UpdateAdr = RouterInputs['architecture']['adrs']['update']['patch'];
export interface Roles { canWrite: boolean; canApprove: boolean }
