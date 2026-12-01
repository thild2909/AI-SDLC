/**
 * Architecture diagram model (docs/modules/architecture.md §Data model). One typed JSON model shared by the AI service
 * (msn_ai.architecture.model), the platform and the console:
 *   { nodes: [{id, label, type, technology?, description?, group?, attributes{}, tags[]}],
 *     edges: [{id, from, to, label?, type?, order?, attributes{}}], attributes{} }
 * Models are normalised (sorted, defaults filled) before hashing so the content hash is independent of key/array order
 * produced by different writers. Model text is untrusted data: it is only ever rendered as text / escaped Mermaid.
 */
import { z } from 'zod';
import { RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { hashObject } from '../common/util.js';

export const DIAGRAM_KINDS = ['c4_context', 'c4_container', 'c4_component', 'sequence', 'dataflow', 'erd', 'api', 'deployment'] as const;
export const DiagramKind = z.enum(DIAGRAM_KINDS);
export type DiagramKind = z.infer<typeof DiagramKind>;

export const MODEL_LIMITS = { nodes: 2000, edges: 5000, label: 300, description: 4000, diagrams: 40, attributesBytes: 256 * 1024 } as const;

const ElementId = z.string().min(1).max(200).regex(/^[^\s"'`\\]+$/, 'ids may not contain whitespace, quotes, backticks or backslashes');
const Text = (max: number) => z.string().max(max);
const Attributes = z.record(z.unknown()).default({}).refine((a) => JSON.stringify(a).length <= MODEL_LIMITS.attributesBytes, { message: `attributes exceed ${MODEL_LIMITS.attributesBytes} bytes` });

export const DiagramNode = z.object({
  id: ElementId,
  label: Text(MODEL_LIMITS.label).min(1),
  type: z.string().min(1).max(60).default('component'),
  technology: Text(200).optional(),
  description: Text(MODEL_LIMITS.description).optional(),
  group: Text(200).optional(),
  attributes: Attributes,
  tags: z.array(z.string().min(1).max(60)).max(30).default([]),
}).strip();
export type DiagramNode = z.infer<typeof DiagramNode>;

export const DiagramEdge = z.object({
  id: ElementId,
  from: ElementId,
  to: ElementId,
  label: Text(MODEL_LIMITS.label).optional(),
  type: z.string().min(1).max(60).optional(),
  order: z.number().int().min(0).max(1_000_000).optional(),
  attributes: Attributes,
}).strip();
export type DiagramEdge = z.infer<typeof DiagramEdge>;

export const DiagramModel = z.object({
  nodes: z.array(DiagramNode).max(MODEL_LIMITS.nodes).default([]),
  edges: z.array(DiagramEdge).max(MODEL_LIMITS.edges).default([]),
  attributes: Attributes,
}).strip().superRefine((m, ctx) => {
  const ids = new Set<string>();
  m.nodes.forEach((n, i) => { if (ids.has(n.id)) ctx.addIssue({ code: 'custom', path: ['nodes', i, 'id'], message: `duplicate node id ${n.id}` }); ids.add(n.id); });
  const eids = new Set<string>();
  m.edges.forEach((e, i) => {
    if (eids.has(e.id)) ctx.addIssue({ code: 'custom', path: ['edges', i, 'id'], message: `duplicate edge id ${e.id}` });
    eids.add(e.id);
    if (!ids.has(e.from)) ctx.addIssue({ code: 'custom', path: ['edges', i, 'from'], message: `edge ${e.id} references unknown node ${e.from}` });
    if (!ids.has(e.to)) ctx.addIssue({ code: 'custom', path: ['edges', i, 'to'], message: `edge ${e.id} references unknown node ${e.to}` });
  });
});
export type DiagramModel = z.infer<typeof DiagramModel>;

export const DiagramKey = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/, 'diagram keys are 1–120 of A-Z a-z 0-9 _ . : -');
export const DiagramInput = z.object({
  key: DiagramKey, kind: DiagramKind, title: z.string().min(1).max(300), model: DiagramModel, sources: z.array(z.string().max(500)).max(500).default([]),
});
export type DiagramInput = z.infer<typeof DiagramInput>;

export const VersionContentInput = z.object({
  summary: z.string().max(20_000).default(''),
  diagrams: z.array(DiagramInput).max(MODEL_LIMITS.diagrams).default([]),
}).superRefine((c, ctx) => {
  const keys = new Set<string>();
  c.diagrams.forEach((d, i) => { if (keys.has(d.key)) ctx.addIssue({ code: 'custom', path: ['diagrams', i, 'key'], message: `duplicate diagram key ${d.key}` }); keys.add(d.key); });
});
export type VersionContentInput = z.infer<typeof VersionContentInput>;

// ------------------------------------------------------------------ API inputs
export const ArchRiskTier = RiskTier;
const ProjectId = z.string().min(1).max(200);
export const ListDocumentsInput = z.object({ projectId: ProjectId, includeArchived: z.boolean().optional() });
export const CreateDocumentInput = z.object({
  projectId: ProjectId, title: z.string().min(1).max(300), description: z.string().max(4000).optional(), riskTier: RiskTier.optional(),
  workItemId: z.string().min(1).max(200).optional(),
  initial: z.object({ summary: z.string().max(20_000).optional(), message: z.string().max(2000).optional(), diagrams: z.array(z.unknown()).max(MODEL_LIMITS.diagrams).optional() }).optional(),
});
export const UpdateDocumentInput = z.object({ title: z.string().min(1).max(300).optional(), description: z.string().max(4000).optional(), riskTier: RiskTier.optional(), status: z.enum(['active', 'archived']).optional() });
export const SaveVersionInput = z.object({
  baseVersion: z.number().int().nonnegative(), summary: z.string().max(20_000).optional(), message: z.string().max(2000).optional(),
  diagrams: z.array(z.unknown()).max(MODEL_LIMITS.diagrams), workItemId: z.string().min(1).max(200).optional(),
});
export const DiffQuery = z.object({ from: z.coerce.number().int().positive(), to: z.coerce.number().int().positive() });

export const AdrStatus = z.enum(['proposed', 'accepted', 'superseded', 'deprecated']);
export type AdrStatus = z.infer<typeof AdrStatus>;
export const AdrOption = z.object({ title: z.string().min(1).max(300), pros: z.array(z.string().max(1000)).max(30).default([]), cons: z.array(z.string().max(1000)).max(30).default([]) });
export type AdrOption = z.infer<typeof AdrOption>;
const AdrBody = {
  title: z.string().min(1).max(300), context: z.string().max(20_000).default(''), options: z.array(AdrOption).max(20).default([]),
  decision: z.string().max(20_000).default(''), consequences: z.string().max(20_000).default(''),
};
export const CreateAdrInput = z.object({
  projectId: ProjectId, ...AdrBody, supersedesAdrId: z.string().min(1).max(200).optional(), documentId: z.string().min(1).max(200).optional(),
  workItemIds: z.array(z.string().min(1).max(200)).max(50).default([]),
});
export const UpdateAdrInput = z.object({
  revision: z.number().int().positive(), title: AdrBody.title.optional(), context: z.string().max(20_000).optional(), options: z.array(AdrOption).max(20).optional(),
  decision: z.string().max(20_000).optional(), consequences: z.string().max(20_000).optional(), supersedesAdrId: z.string().min(1).max(200).nullable().optional(),
});
export const ListAdrsInput = z.object({ projectId: ProjectId, status: AdrStatus.optional(), workItemId: z.string().optional() });
export const AdrTransitionInput = z.object({ action: z.enum(['request_acceptance', 'deprecate']), reason: z.string().max(2000).optional() });
export const AdrLinkInput = z.object({ workItemId: z.string().min(1).max(200) });

export const ComponentLinkInput = z.object({
  projectId: ProjectId, componentKey: z.string().min(1).max(200), repo: z.string().min(1).max(300),
  paths: z.array(z.string().min(1).max(500)).max(200).default([]), owners: z.array(z.string().min(1).max(200)).max(50).default([]),
});
export const ListLinksInput = z.object({ projectId: ProjectId, componentKey: z.string().optional() });

export const GenerateFromRepoInput = z.object({
  projectId: ProjectId, repo: z.string().min(1).max(200), documentId: z.string().min(1).max(200).optional(), title: z.string().min(1).max(300).optional(),
  kinds: z.array(z.enum(['erd', 'api', 'c4_container'])).max(3).default([]), useKnowledgeGraph: z.boolean().default(true),
});
export const DraftFromWorkItemInput = z.object({
  workItemId: z.string().min(1).max(200), documentId: z.string().min(1).max(200).optional(),
  kinds: z.array(z.enum(['c4_context', 'c4_container', 'c4_component', 'sequence', 'dataflow', 'deployment'])).max(6).default([]), includeAdrs: z.boolean().default(true),
});

// ------------------------------------------------------------------ normalisation + hashing
const sortObj = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

/** Canonical form: nodes by id, edges by (order, id), tags sorted+deduped, empty optional strings dropped. */
export function normalizeModel(m: DiagramModel): DiagramModel {
  const opt = (s: string | undefined) => (s === undefined || s === '' ? undefined : s);
  const nodes = [...m.nodes].map((n) => {
    const out: DiagramNode = { id: n.id, label: n.label, type: n.type, attributes: sortObj(n.attributes ?? {}), tags: [...new Set(n.tags ?? [])].sort() };
    if (opt(n.technology)) out.technology = n.technology!;
    if (opt(n.description)) out.description = n.description!;
    if (opt(n.group)) out.group = n.group!;
    return out;
  }).sort((a, b) => a.id.localeCompare(b.id));
  const edges = [...m.edges].map((e) => {
    const out: DiagramEdge = { id: e.id, from: e.from, to: e.to, attributes: sortObj(e.attributes ?? {}) };
    if (opt(e.label)) out.label = e.label!;
    if (opt(e.type)) out.type = e.type!;
    if (e.order !== undefined) out.order = e.order;
    return out;
  }).sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));
  return { nodes, edges, attributes: sortObj(m.attributes ?? {}) };
}

export const modelHash = (m: DiagramModel) => hashObject(normalizeModel(m));

export interface NormalizedDiagram { key: string; kind: DiagramKind; title: string; model: DiagramModel; sources: string[]; modelHash: string }

/** Validate raw diagrams (zod → BAD_INPUT with paths) and normalise them; diagram order is preserved (it is meaningful in the UI). */
export function parseDiagrams(raw: unknown[]): NormalizedDiagram[] {
  const r = VersionContentInput.safeParse({ diagrams: raw });
  if (!r.success) throw new PlatformError('BAD_INPUT', `invalid diagrams: ${r.error.issues.slice(0, 10).map((i) => `${i.path.join('.') || '-'}: ${i.message}`).join('; ')}`, 'INVALID_MODEL', r.error.issues.slice(0, 50));
  return r.data.diagrams.map((d) => {
    const model = normalizeModel(d.model);
    return { key: d.key, kind: d.kind, title: d.title, model, sources: [...new Set(d.sources)].sort(), modelHash: hashObject(model) };
  });
}

/** Content hash of a version: summary + ordered diagrams (key, kind, title, model hash, sources). */
export function versionContentHash(summary: string, diagrams: readonly NormalizedDiagram[]): string {
  return hashObject({ summary, diagrams: diagrams.map((d) => ({ key: d.key, kind: d.kind, title: d.title, modelHash: d.modelHash, sources: d.sources })) });
}

/** Content hash of an ADR body (the approval package pins it so an edited ADR cannot ride an old approval). */
export function adrContentHash(a: { title: string; context: string; options: AdrOption[]; decision: string; consequences: string; supersedesAdrId: string | null }): string {
  return hashObject({ title: a.title, context: a.context, options: a.options, decision: a.decision, consequences: a.consequences, supersedesAdrId: a.supersedesAdrId });
}

/** T2+ documents need a human approval for every new version (docs/00 §4 human approvals for risky changes). */
export const needsApproval = (tier: string) => ['T2', 'T3', 'T4'].includes(tier);
