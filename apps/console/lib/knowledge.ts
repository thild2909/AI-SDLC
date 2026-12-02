/**
 * Knowledge Infrastructure vocabulary for the console (mirrors services/control-plane/platform src/knowledge/model.ts;
 * the platform validates every write). Pure, shared by server pages and client forms.
 */
import type { RouterInputs, RouterOutputs } from './trpc/types';

export const KBS = ['organization', 'project', 'agent', 'harness', 'learning'] as const;
export type Kb = (typeof KBS)[number];
export const KB_INFO: Record<Kb, { title: string; hint: string }> = {
  organization: { title: 'Organization', hint: 'Tenant-wide standards, policies and business knowledge.' },
  project: { title: 'Project', hint: 'PRDs, designs, decisions, test plans and runbooks of one project.' },
  agent: { title: 'Agent', hint: 'Skills and context templates the agents work with.' },
  harness: { title: 'Harness', hint: 'Policy bundles and execution settings of the harness.' },
  learning: { title: 'Learning', hint: 'Lessons learned from runs, failures and verification.' },
};

export const DOMAINS = ['business', 'requirement', 'product', 'architecture', 'design', 'technical', 'codebase', 'data', 'testing', 'security', 'devops', 'operational'] as const;
export type Domain = (typeof DOMAINS)[number];

export const ITEM_TYPES = [
  'business_model', 'business_process', 'business_rule', 'product_vision', 'prd', 'ux_flow', 'wireframe', 'design_system',
  'coding_standard', 'tech_stack', 'license_policy', 'technical_decision', 'architecture_constraint', 'system_design', 'api_design',
  'erd', 'data_dictionary', 'test_plan', 'test_case', 'security_policy', 'compliance_control', 'runbook', 'operational_note', 'project_constraint', 'document',
] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const ITEM_STATUSES = ['draft', 'proposed', 'approved', 'superseded', 'retired'] as const;
export const RELATIONS = ['decomposed_into', 'implemented_by', 'produces', 'verified_by', 'execution_result', 'derived_from', 'constrains', 'supersedes', 'references', 'applies_to', 'documents', 'covers'] as const;
export const SOURCE_STATUSES = ['pending', 'extracted', 'indexed', 'failed', 'retired'] as const;

/** Tenant-wide knowledge bases are written by leads and admins only. */
export const TENANT_WIDE_KBS: readonly Kb[] = ['organization', 'agent', 'harness'];

export const humanize = (s: string) => { const t = s.replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };

export type KnowledgeDomain = RouterOutputs['knowledge']['domains'][number];
export type CatalogView = RouterOutputs['knowledge']['catalog'];
export type KnowledgeItem = RouterOutputs['knowledge']['items']['list']['items'][number];
export type KnowledgeItemDetail = RouterOutputs['knowledge']['items']['get'];
export type KnowledgeSource = RouterOutputs['knowledge']['sources']['list']['items'][number];
export type AccessMatrixView = RouterOutputs['knowledge']['accessMatrix']['get'];
export type CreateKnowledgeItemInput = RouterInputs['knowledge']['items']['create'];

/** Domains grouped by SDLC stage (stage 0 = cross-SDLC), ordered by stage then position. */
export function domainsByStage(domains: readonly KnowledgeDomain[]): Array<{ stageNo: number; stage: string; domains: KnowledgeDomain[] }> {
  const groups = new Map<number, { stageNo: number; stage: string; domains: KnowledgeDomain[] }>();
  for (const d of [...domains].sort((a, b) => a.stageNo - b.stageNo || a.position - b.position)) {
    const g = groups.get(d.stageNo) ?? { stageNo: d.stageNo, stage: d.stage, domains: [] };
    g.domains.push(d);
    groups.set(d.stageNo, g);
  }
  return [...groups.values()];
}

/** Role × domain grid from effective access rows: 'write' | 'read' | null per cell. */
export function accessGrid(rows: ReadonlyArray<{ role: string; domainId: string; access: 'read' | 'write' }>): Map<string, Map<string, 'read' | 'write'>> {
  const grid = new Map<string, Map<string, 'read' | 'write'>>();
  for (const r of rows) {
    const m = grid.get(r.role) ?? new Map<string, 'read' | 'write'>();
    m.set(r.domainId, r.access);
    grid.set(r.role, m);
  }
  return grid;
}

/** Parse the JSON content editor: must be a JSON object. */
export function parseContent(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'content must be a JSON object' };
    return { ok: true, value: v as Record<string, unknown> };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'invalid JSON' };
  }
}
