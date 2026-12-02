/**
 * Change impact analysis + design → code traceability (platform side):
 *  - `analyze`: seeds the Knowledge Graph impact query (KnowledgeService.Impact) with what a change touches — the
 *    work items themselves, the architecture components linked to their ownership paths / changed files
 *    (arch.component_links) and the changed files as modules — and classifies the dependents into affected
 *    components, services, modules, work items and tests. When the graph knows none of the seeds (or the knowledge
 *    service is unavailable) the report says `basis: 'heuristic'` and callers keep the risk-tier rule.
 *  - `designCode`: the direct design → code_change links of a work item (by task ownership paths vs. the PR's
 *    changed files, else by the story) and code_change → module / component links (changed files × component links).
 */
import { systemClock, type Clock } from '../common/util.js';
import type { SqlExecutor } from '../db/db.js';
import { NOT_FOUND, type KnowledgeImpactPort } from './knowledge-impact.client.js';
import {
  anyCovered, classifyHits, graphBlastRadius, kgKey, normalizeRepo, normalizeRepoPath, pathCovered, staticPrefix,
  type ImpactHit, type ImpactReport, type ImpactSeed,
} from './model.js';
import { DESIGN_SCHEMA_RE, type ComponentLinkFact, type ImpactFacts } from './store.js';

export interface ImpactTarget {
  projectId: string;
  workItemIds?: readonly string[];
  /** architecture component keys (diagram node ids) touched by the change */
  componentKeys?: readonly string[];
  /** extra changed paths (e.g. a PR's files) */
  paths?: readonly string[];
}
export interface ImpactPort { analyze(tenantId: string, target: ImpactTarget, opts?: { tx?: SqlExecutor }): Promise<ImpactReport> }

export interface ImpactServiceDeps {
  facts: ImpactFacts; knowledge?: KnowledgeImpactPort | null | undefined; clock?: Clock; maxSeeds?: number; depth?: number;
  /** wall-clock budget of one analysis across all seed queries (remaining seeds are skipped, the report says so) */
  budgetMs?: number;
}

const MAX_FILES_AS_MODULES = 12;

export class ImpactService implements ImpactPort {
  private readonly clock: Clock;
  constructor(private readonly d: ImpactServiceDeps) { this.clock = d.clock ?? systemClock; }

  /** Seeds of a change, most specific first, bounded (each seed is one graph query). */
  async seeds(tenantId: string, t: ImpactTarget, tx?: SqlExecutor): Promise<ImpactSeed[]> {
    const wis = await this.d.facts.workItems(tenantId, t.workItemIds ?? [], tx);
    const links = await this.d.facts.componentLinks(tenantId, t.projectId, tx);
    const repos = await this.d.facts.repositories(tenantId, t.projectId, tx);
    const files = new Set<string>((t.paths ?? []).map(normalizeRepoPath));
    for (const w of wis) for (const f of await this.d.facts.changedFiles(tenantId, w.workItemId, tx)) files.add(normalizeRepoPath(f));
    const ownership = wis.flatMap((w) => w.ownershipPaths);
    const out = new Map<string, ImpactSeed>();
    const add = (s: Omit<ImpactSeed, 'found'>) => { if (!out.has(`${s.kind}|${s.key}`)) out.set(`${s.kind}|${s.key}`, { ...s, found: false }); };
    for (const w of wis) add({ kind: 'work_item', key: kgKey.workItem(w.workItemId), label: w.title || w.workItemId });
    const wanted = new Set(t.componentKeys ?? []);
    for (const l of links) if (wanted.has(l.componentKey) || linkTouched(l, [...files], ownership)) add({ kind: 'component', key: kgKey.component(l.repo, l.componentKey), label: l.componentKey });
    const repoKeys = [...new Set([...links.map((l) => normalizeRepo(l.repo)), ...repos.flatMap((r) => repoCandidates(r.provider, r.externalRef))])];
    for (const f of [...files].sort().slice(0, MAX_FILES_AS_MODULES)) for (const r of repoKeys.slice(0, 2)) add({ kind: 'module', key: kgKey.module(r, f), label: f });
    return [...out.values()].slice(0, this.d.maxSeeds ?? 24);
  }

  async analyze(tenantId: string, t: ImpactTarget, opts: { tx?: SqlExecutor } = {}): Promise<ImpactReport> {
    const at = this.clock.now().toISOString();
    const seeds = await this.seeds(tenantId, t, opts.tx);
    const heuristic = (reason: string): ImpactReport => ({ basis: 'heuristic', reason, seeds, hits: [], affected: classifyHits([]), graphBlastRadius: null, analyzedAt: at });
    if (!this.d.knowledge) return heuristic('knowledge graph not configured');
    if (!seeds.length) return heuristic('nothing of the change is linked to the knowledge graph (no work items, component links or changed files)');
    const hits: ImpactHit[] = [];
    const started = Date.now();
    let skipped = 0;
    for (const s of seeds) {
      if (Date.now() - started > (this.d.budgetMs ?? 8000)) { skipped++; continue; }
      try {
        const nodes = await this.d.knowledge.impact(tenantId, { nodeKind: s.kind, identityKey: s.key, depth: this.d.depth ?? 3, projectId: t.projectId });
        s.found = true;
        for (const n of nodes) hits.push({ kind: n.kind, key: n.identityKey, depth: n.depth, state: n.state, via: s.key });
      } catch (e) {
        if ((e as { code?: unknown }).code === NOT_FOUND) continue;
        return heuristic(`knowledge graph unavailable: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
      }
    }
    if (!seeds.some((s) => s.found)) return heuristic('the knowledge graph has no data for the changed work items, components or files');
    const affected = classifyHits(hits, new Set(seeds.map((s) => s.key)));
    return { basis: 'graph', reason: skipped ? `analysis budget exhausted: ${skipped} seed(s) not queried` : null, seeds, hits: dedupeHits(hits).slice(0, 500), affected, graphBlastRadius: graphBlastRadius(affected), analyzedAt: at };
  }

  /** Impact of one work item (its tasks' ownership paths, result diff files and linked components). */
  async analyzeWorkItem(tenantId: string, workItemId: string): Promise<ImpactReport & { workItemId: string; projectId: string } | null> {
    const [wi] = await this.d.facts.workItems(tenantId, [workItemId]);
    if (!wi) return null;
    return { ...(await this.analyze(tenantId, { projectId: wi.projectId, workItemIds: [workItemId] })), workItemId, projectId: wi.projectId };
  }

  /** Design → code traceability of one work item (platform facts only; works without the knowledge graph). */
  async designCode(tenantId: string, workItemId: string): Promise<DesignCodeView> {
    const [wi] = await this.d.facts.workItems(tenantId, [workItemId]);
    if (!wi) return { workItemId, designs: [], changes: [], links: [], modules: [] };
    const [designs, merged, files, links] = await Promise.all([
      this.d.facts.designs(tenantId, workItemId), this.d.facts.mergedChanges(tenantId, workItemId),
      this.d.facts.changedFiles(tenantId, workItemId), this.d.facts.componentLinks(tenantId, wi.projectId),
    ]);
    return buildDesignCode({ workItemId, designs, merged, files, links });
  }
}

const dedupeHits = (hits: ImpactHit[]) => {
  const best = new Map<string, ImpactHit>();
  for (const h of hits) { const k = `${h.kind}|${h.key}`; const b = best.get(k); if (!b || h.depth < b.depth) best.set(k, h); }
  return [...best.values()].sort((a, b) => a.depth - b.depth || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
};

/** A component is touched when one of its link paths covers a changed file or overlaps a task ownership path. */
export function linkTouched(l: Pick<ComponentLinkFact, 'paths'>, files: readonly string[], ownership: readonly string[]): boolean {
  if (!l.paths.length) return false;
  if (anyCovered(l.paths, files)) return true;
  return ownership.some((o) => l.paths.some((p) => { const a = staticPrefix(o); const b = staticPrefix(p); return a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); }));
}

/** KG repository keys of a project repository (`acme/app` on GitHub is indexed as `github.com/acme/app` or `acme/app`). */
export function repoCandidates(provider: string, ref: string): string[] {
  const r = normalizeRepo(ref);
  const host: Record<string, string> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' };
  const h = host[provider];
  return h && !(r.split('/')[0] ?? '').includes('.') ? [`${h}/${r}`, r] : [r];
}

// ------------------------------------------------------------------ design → code view
export type DesignLinkBasis = 'ownership' | 'work_item';
export interface DesignCodeView {
  workItemId: string;
  designs: Array<{ evidenceId: string; taskId: string; role: string | null; schema: string; title: string; ownershipPaths: string[]; createdAt: string }>;
  changes: Array<{ ref: string; repo: string; sha: string; number: number | null; url: string; mergedAt: string; files: string[] }>;
  /** design → code_change edges; `ownership` = the design task's ownership paths cover a changed file */
  links: Array<{ designEvidenceId: string; changeRef: string; basis: DesignLinkBasis; files: string[] }>;
  /** code_change → module (file) → component (arch.component_links) */
  modules: Array<{ changeRef: string; path: string; components: string[] }>;
}

export function buildDesignCode(p: { workItemId: string; designs: Awaited<ReturnType<ImpactFacts['designs']>>; merged: Awaited<ReturnType<ImpactFacts['mergedChanges']>>; files: string[]; links: ComponentLinkFact[] }): DesignCodeView {
  const files = [...new Set(p.files.map(normalizeRepoPath))].sort();
  const changes = p.merged.map((m) => ({ ref: `${normalizeRepo(m.repo)}@${m.sha.toLowerCase()}`, ...m, files }));
  const designs = p.designs.map((d) => ({ evidenceId: d.evidenceId, taskId: d.taskId, role: d.role, schema: DESIGN_SCHEMA_RE.exec(d.summary)?.[1] ?? 'design', title: d.title, ownershipPaths: d.ownershipPaths, createdAt: d.createdAt }));
  const links: DesignCodeView['links'] = [];
  for (const d of designs) for (const c of changes) {
    const covered = d.ownershipPaths.length ? c.files.filter((f) => d.ownershipPaths.some((o) => pathCovered(o, f))) : [];
    if (covered.length) links.push({ designEvidenceId: d.evidenceId, changeRef: c.ref, basis: 'ownership', files: covered.slice(0, 100) });
    // no ownership scope / no file list: the design and the change belong to the same story
    else if (!d.ownershipPaths.length || !c.files.length) links.push({ designEvidenceId: d.evidenceId, changeRef: c.ref, basis: 'work_item', files: [] });
  }
  const modules: DesignCodeView['modules'] = [];
  for (const c of changes) for (const f of c.files.slice(0, 500)) {
    modules.push({ changeRef: c.ref, path: f, components: [...new Set(p.links.filter((l) => anyCovered(l.paths, [f])).map((l) => l.componentKey))].sort() });
  }
  return { workItemId: p.workItemId, designs, changes, links, modules };
}
