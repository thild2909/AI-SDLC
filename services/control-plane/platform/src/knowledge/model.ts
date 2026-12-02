/**
 * Knowledge Infrastructure (0050, docs/modules/knowledge.md): 5 knowledge bases × 12 SDLC knowledge domains.
 * Vocabulary (mirrors the CHECK constraints of db/postgres/migrations/0050_knowledge.sql), typed inputs (zod) and the
 * pure rules shared by the service and the stage-gate projector:
 *  - item type → default SDLC domain;
 *  - who may approve a knowledge item version (a HUMAN with lead / approver / admin — never an agent or a service);
 *  - content hashing + rendering of the retrieval body.
 */
import { z } from 'zod';
import { hasRole } from '../auth/authenticator.js';
import type { Principal } from '../common/tx.js';
import { canonicalJson, sha256 } from '../common/util.js';

export const KBS = ['organization', 'project', 'agent', 'harness', 'learning'] as const;
export type Kb = (typeof KBS)[number];

export const DOMAINS = ['business', 'requirement', 'product', 'architecture', 'design', 'technical', 'codebase', 'data', 'testing', 'security', 'devops', 'operational'] as const;
export type SdlcDomain = (typeof DOMAINS)[number];

export const ITEM_TYPES = [
  'business_model', 'business_process', 'business_rule',
  'product_vision', 'prd',
  'ux_flow', 'wireframe', 'design_system',
  'coding_standard', 'tech_stack', 'license_policy', 'technical_decision',
  'architecture_constraint', 'system_design', 'api_design',
  'erd', 'data_dictionary',
  'test_plan', 'test_case',
  'security_policy', 'compliance_control',
  'runbook', 'operational_note',
  'project_constraint', 'document',
] as const;
export type ItemType = (typeof ITEM_TYPES)[number];

export const ITEM_STATUSES = ['draft', 'proposed', 'approved', 'superseded', 'retired'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export const RELATIONS = ['decomposed_into', 'implemented_by', 'produces', 'verified_by', 'execution_result', 'derived_from', 'constrains', 'supersedes', 'references', 'applies_to', 'documents', 'covers'] as const;
export type Relation = (typeof RELATIONS)[number];

export const CLASSIFICATIONS = ['public', 'internal', 'confidential', 'restricted'] as const;
export const SOURCE_STATUSES = ['pending', 'extracted', 'indexed', 'failed', 'retired'] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

/** Default SDLC domain of an item type (an explicit `sdlcDomain` on create wins; `document` has no default). */
export const DEFAULT_DOMAIN: Readonly<Record<ItemType, SdlcDomain | null>> = {
  business_model: 'business', business_process: 'business', business_rule: 'business',
  product_vision: 'product', prd: 'requirement',
  ux_flow: 'design', wireframe: 'design', design_system: 'design',
  coding_standard: 'technical', tech_stack: 'technical', license_policy: 'technical', technical_decision: 'technical',
  architecture_constraint: 'architecture', system_design: 'architecture', api_design: 'architecture',
  erd: 'data', data_dictionary: 'data',
  test_plan: 'testing', test_case: 'testing',
  security_policy: 'security', compliance_control: 'security',
  runbook: 'operational', operational_note: 'operational',
  project_constraint: 'requirement', document: null,
};

// ------------------------------------------------------------------ refs
/** `<scheme>:<id>` — the CHECK of knowledge.relations (`^[a-z]+:.+$`). */
export const Ref = z.string().trim().min(3).max(400).regex(/^[a-z]+:.+$/, 'a ref is <scheme>:<id> (ki:, ks:, wi:, spec:, adr:, mem:, kg:, req:, …)');
export const itemRef = (itemId: string) => `ki:${itemId}`;

// ------------------------------------------------------------------ approval rule
/** Roles that may approve a knowledge item version (besides being a human). */
export const APPROVER_ROLES = ['lead', 'approver', 'admin'] as const;
/** Approval of an item version requires a human with lead / approver / admin — never an agent or a service principal. */
export function canApproveKnowledge(p: Principal, roles: readonly string[]): { ok: true } | { ok: false; reason: string } {
  if (p.kind !== 'human') return { ok: false, reason: `knowledge approval requires a human principal (got ${p.kind})` };
  if (!hasRole({ roles: [...roles] }, [...APPROVER_ROLES])) return { ok: false, reason: `knowledge approval requires role ${APPROVER_ROLES.join('|')}` };
  return { ok: true };
}
/** Organization / agent / harness knowledge is tenant-wide: only leads and admins write it. */
export const TENANT_WIDE_KBS: ReadonlySet<Kb> = new Set(['organization', 'agent', 'harness']);

// ------------------------------------------------------------------ content
export const MAX_CONTENT_BYTES = 256 * 1024;
export const MAX_BODY_CHARS = 200_000;
export const contentHash = (content: Record<string, unknown>, body: string) => sha256(canonicalJson({ content, body }));

/** Retrieval text of a version when no body is given: `key: value` lines of the JSON content (strings / lists only, bounded). */
export function renderBody(title: string, content: Record<string, unknown>): string {
  const lines: string[] = [title];
  const walk = (prefix: string, v: unknown, depth: number) => {
    if (lines.length > 400 || depth > 4) return;
    if (v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') { const s = String(v).trim(); if (s) lines.push(prefix ? `${prefix}: ${s}` : s); return; }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(`${prefix}[${i}]`, x, depth + 1)); return; }
    if (typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(prefix ? `${prefix}.${k}` : k, x, depth + 1);
  };
  walk('', content, 0);
  return lines.join('\n').slice(0, MAX_BODY_CHARS);
}

const JsonObject = z.record(z.unknown()).refine((o) => Buffer.byteLength(JSON.stringify(o), 'utf8') <= MAX_CONTENT_BYTES, { message: `content must be at most ${MAX_CONTENT_BYTES} bytes of JSON` });
const ProjectId = z.string().trim().min(1).max(200);
export const ItemId = z.string().trim().min(1).max(200);

// ------------------------------------------------------------------ inputs
export const CatalogInput = z.object({
  kb: z.enum(KBS).optional(), domain: z.enum(DOMAINS).optional(), projectId: ProjectId.optional(),
  q: z.string().trim().max(200).optional(), limit: z.number().int().min(1).max(500).default(100),
}).default({});
export type CatalogFilter = z.infer<typeof CatalogInput>;

export const ListItemsInput = z.object({
  kb: z.enum(KBS).optional(), domain: z.enum(DOMAINS).optional(), projectId: ProjectId.optional(), itemType: z.enum(ITEM_TYPES).optional(),
  status: z.enum(ITEM_STATUSES).optional(), q: z.string().trim().max(200).optional(), limit: z.number().int().min(1).max(500).default(100),
}).default({});
export type ListItemsFilter = z.infer<typeof ListItemsInput>;

export const VersionInput = z.object({
  content: JsonObject.default({}),
  body: z.string().max(MAX_BODY_CHARS).optional(),
  changeNote: z.string().trim().max(2000).default(''),
});

export const CreateItemInput = z.object({
  kb: z.enum(KBS), projectId: ProjectId.optional(), itemType: z.enum(ITEM_TYPES), sdlcDomain: z.enum(DOMAINS).optional(),
  itemKey: z.string().trim().min(1).max(120), title: z.string().trim().min(1).max(300),
  classification: z.enum(CLASSIFICATIONS).default('internal'), tags: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  accessRoles: z.array(z.string().regex(/^[a-z][a-z_]*$/)).max(30).default([]), sourceRef: z.string().trim().max(400).optional(),
  /** `proposed` submits the first version for approval right away (default `draft`). */
  status: z.enum(['draft', 'proposed']).default('draft'),
}).merge(VersionInput).superRefine((v, ctx) => {
  if ((v.kb === 'organization') === !!v.projectId) ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'organization knowledge has no projectId; every other knowledge base needs one' });
  if (!v.sdlcDomain && !DEFAULT_DOMAIN[v.itemType]) ctx.addIssue({ code: 'custom', path: ['sdlcDomain'], message: `item type ${v.itemType} needs an explicit sdlcDomain` });
});
export type CreateItem = z.infer<typeof CreateItemInput>;

export const AddVersionInput = VersionInput.extend({
  /** Optimistic concurrency: the version the author edited (409 when someone else added one meanwhile). */
  expectedVersion: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(300).optional(),
  status: z.enum(['draft', 'proposed']).default('proposed'),
});
export type AddVersion = z.infer<typeof AddVersionInput>;

export const ApproveInput = z.object({ id: ItemId, version: z.number().int().positive().optional(), note: z.string().trim().max(2000).optional() });
export const RetireInput = z.object({ id: ItemId, reason: z.string().trim().min(1).max(2000) });

export const ListRelationsInput = z.object({ ref: Ref, direction: z.enum(['out', 'in', 'both']).default('both'), relation: z.enum(RELATIONS).optional(), limit: z.number().int().min(1).max(1000).default(200) });
export const AddRelationInput = z.object({ fromRef: Ref, toRef: Ref, relation: z.enum(RELATIONS) }).refine((v) => v.fromRef !== v.toRef, { message: 'a relation needs two distinct refs', path: ['toRef'] });
export const TraverseInput = z.object({
  ref: Ref, direction: z.enum(['out', 'in', 'both']).default('out'), relations: z.array(z.enum(RELATIONS)).max(12).optional(),
  maxDepth: z.number().int().min(1).max(6).default(3), limit: z.number().int().min(1).max(2000).default(500),
});
export type Traverse = z.infer<typeof TraverseInput>;

export const RoleId = z.string().regex(/^[a-z][a-z_]*$/).max(60);
export const AccessEntry = z.object({ domainId: z.enum(DOMAINS), access: z.enum(['read', 'write']) });
export const SetAccessInput = z.object({
  role: RoleId,
  /** The tenant's complete grant set for the role (replaces the platform default for that role); empty = back to the default. */
  entries: z.array(AccessEntry).max(DOMAINS.length).refine((xs) => new Set(xs.map((x) => x.domainId)).size === xs.length, { message: 'one entry per domain' }),
});

export const ListSourcesInput = z.object({
  kb: z.enum(KBS).optional(), domain: z.enum(DOMAINS).optional(), projectId: ProjectId.optional(), status: z.enum(SOURCE_STATUSES).optional(),
  itemId: ItemId.optional(), limit: z.number().int().min(1).max(500).default(100),
}).default({});
export type ListSourcesFilter = z.infer<typeof ListSourcesInput>;

/** Document types the AI service extracts (pdf / docx / markdown / text / html / json / csv). */
export const UPLOAD_CONTENT_TYPES = [
  'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/markdown', 'text/plain', 'text/html',
  'application/json', 'text/csv',
] as const;
export const UploadSourceInput = z.object({
  title: z.string().trim().min(1).max(300), kb: z.enum(KBS), sdlcDomain: z.enum(DOMAINS), projectId: ProjectId.optional(), itemId: ItemId.optional(),
  contentType: z.string().trim().min(3).max(200), contentBase64: z.string().min(1).regex(/^[A-Za-z0-9+/=\r\n]+$/, 'contentBase64 must be base64'),
  accessRoles: z.array(RoleId).max(30).default([]),
}).superRefine((v, ctx) => {
  if ((v.kb === 'organization') === !!v.projectId) ctx.addIssue({ code: 'custom', path: ['projectId'], message: 'organization knowledge has no projectId; every other knowledge base needs one' });
});
export type UploadSource = z.infer<typeof UploadSourceInput>;

// ------------------------------------------------------------------ views
export interface DomainView { domainId: SdlcDomain; stageNo: number; stage: string; title: string; description: string; examples: string[]; position: number }
export interface ItemView {
  itemId: string; ref: string; projectId: string | null; kb: Kb; sdlcDomain: SdlcDomain; itemType: ItemType; itemKey: string; title: string; status: ItemStatus;
  currentVersion: number; approvedVersion: number | null; accessRoles: string[]; classification: string; tags: string[]; sourceRef: string | null;
  createdBy: string; approvedBy: string | null; approvedAt: string | null; createdAt: string; updatedAt: string;
}
export interface VersionView {
  itemId: string; version: number; content: Record<string, unknown>; body: string; blobSha256: string | null; contentType: string | null; contentHash: string;
  changeNote: string; sourceEvent: string | null; createdBy: string; createdAt: string;
}
export interface RelationView { fromRef: string; toRef: string; relation: Relation; createdBy: string; createdAt: string }
export interface CatalogEntry { kb: Kb; sdlcDomain: SdlcDomain | null; projectId: string | null; ref: string; kind: string; title: string; status: string | null; version: number | null; updatedAt: string | null }
export interface AccessRow { role: string; domainId: SdlcDomain; access: 'read' | 'write'; source: 'tenant' | 'default'; updatedBy: string; updatedAt: string }
export interface SourceView {
  sourceId: string; ref: string; projectId: string | null; kb: Kb; sdlcDomain: SdlcDomain; itemId: string | null; kind: string; title: string; uri: string | null;
  blobSha256: string | null; contentType: string | null; bytes: number; contentHash: string; version: number; status: SourceStatus; extractor: string | null;
  chunkCount: number; accessRoles: string[]; error: string | null; createdBy: string; createdAt: string; indexedAt: string | null;
}
export interface TraverseRow { fromRef: string; toRef: string; relation: Relation; depth: number }
