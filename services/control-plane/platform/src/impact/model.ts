/**
 * Change impact analysis (docs/03 §13 "impact from KG"): pure part. Knowledge Graph identity keys (a port of the AI
 * service's msn_ai/knowledge/identity.py for the kinds the platform seeds with), classification of
 * KnowledgeService.Impact hits into affected components / services / work items / tests, and the graph-derived blast
 * radius. Approval packages say which basis was used: `graph` (KG impact) or `heuristic` (risk-tier rule) when the
 * graph has no data for the change.
 */
import { globToRegExp } from '../policy/glob.js';

export type BlastRadius = 'low' | 'medium' | 'high';
export type ImpactBasis = 'graph' | 'heuristic';

// ------------------------------------------------------------------ identity keys (identity.py)
/** `https://github.com/Acme/App.git` / `git@github.com:Acme/App.git` / `acme/app/` → `github.com/acme/app`. */
export function normalizeRepo(repo: string): string {
  let r = repo.trim().toLowerCase().replace(/\\/g, '/');
  r = r.replace(/^[a-z+]+:\/\//, '');
  r = r.replace(/^git@([^:]+):/, '$1/');
  r = r.replace(/^[^@/]+@/, '');
  r = r.replace(/\/+$/, '');
  r = r.replace(/\.git$/, '');
  return r.replace(/\/{2,}/g, '/');
}
/** Repository-relative POSIX path: no leading `./` or `/`, no trailing slash, `.` for root. */
export function normalizeRepoPath(path: string): string {
  const parts: string[] = [];
  for (const seg of path.trim().replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.length ? parts.join('/') : '.';
}
const slug = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

export const kgKey = {
  workItem: (id: string) => `work_item:${id}`,
  component: (repo: string, name: string) => `${normalizeRepo(repo)}#${slug(name)}`,
  module: (repo: string, path: string) => `${normalizeRepo(repo)}:${normalizeRepoPath(path)}`,
  service: (name: string) => `svc:${slug(name)}`,
};

/** Static (wildcard-free) directory prefix of an ownership / link path glob: `src/auth/**` → `src/auth`. */
export function staticPrefix(glob: string): string {
  const g = glob.trim().replace(/\\/g, '/');
  const cut = g.search(/[*?{[]/);
  const head = cut < 0 ? g : g.slice(0, cut);
  const dir = cut < 0 ? head : head.slice(0, head.lastIndexOf('/') + 1);
  return normalizeRepoPath(dir);
}

/** True when `file` is covered by `pattern` (glob, or a plain directory / file path). */
export function pathCovered(pattern: string, file: string): boolean {
  const p = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const f = normalizeRepoPath(file);
  if (!p) return false;
  if (/[*?{[]/.test(p)) return globToRegExp(p).test(f);
  const dir = normalizeRepoPath(p);
  return dir === '.' || f === dir || f.startsWith(`${dir}/`);
}
export const anyCovered = (patterns: readonly string[], files: readonly string[]) => patterns.some((p) => files.some((f) => pathCovered(p, f)));

// ------------------------------------------------------------------ impact report
export interface ImpactSeed { kind: 'work_item' | 'component' | 'module' | 'service'; key: string; label: string; found: boolean }
export interface ImpactHit { kind: string; key: string; depth: number; state: string | null; via: string }
export interface AffectedSets { components: string[]; services: string[]; modules: string[]; endpoints: string[]; data: string[]; workItems: string[]; tests: string[] }
export interface ImpactReport {
  basis: ImpactBasis;
  /** why the heuristic was used (graph unavailable / nothing of the change is in the graph) */
  reason: string | null;
  seeds: ImpactSeed[]; hits: ImpactHit[]; affected: AffectedSets;
  /** graph-derived radius (null when basis = heuristic) */
  graphBlastRadius: BlastRadius | null;
  analyzedAt: string;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)(\/|$)|\.(test|spec)\.[a-z0-9]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
export const isTestPath = (p: string) => TEST_PATH.test(p);

/** Module identity key `repo:path` → path. */
const modulePath = (key: string) => { const i = key.indexOf(':'); return i < 0 ? key : key.slice(i + 1); };

export function classifyHits(hits: readonly ImpactHit[], seedKeys: ReadonlySet<string> = new Set()): AffectedSets {
  const sets = { components: new Set<string>(), services: new Set<string>(), modules: new Set<string>(), endpoints: new Set<string>(), data: new Set<string>(), workItems: new Set<string>(), tests: new Set<string>() };
  for (const h of hits) {
    if (seedKeys.has(h.key)) continue;
    switch (h.kind) {
      case 'component': sets.components.add(h.key); break;
      case 'service': sets.services.add(h.key); break;
      case 'module': (isTestPath(modulePath(h.key)) ? sets.tests : sets.modules).add(h.key); break;
      case 'api_endpoint': sets.endpoints.add(h.key); break;
      case 'datastore': case 'table': sets.data.add(h.key); break;
      case 'work_item': sets.workItems.add(h.key.replace(/^work_item:/, '')); break;
      case 'test_run': sets.tests.add(h.key); break;
      default: break;
    }
  }
  const out = (s: Set<string>) => [...s].sort();
  return { components: out(sets.components), services: out(sets.services), modules: out(sets.modules), endpoints: out(sets.endpoints), data: out(sets.data), workItems: out(sets.workItems), tests: out(sets.tests) };
}

/**
 * Graph blast radius: weighted count of what depends on the change. Services and shared data dominate (a change that
 * three services depend on is `high` on its own); modules and dependent work items add up slowly.
 */
export function graphBlastRadius(a: AffectedSets): BlastRadius {
  if (a.services.length >= 3) return 'high';
  const score = a.services.length * 3 + a.components.length * 2 + a.endpoints.length * 2 + a.data.length * 2 + a.workItems.length + a.modules.length * 0.5 + a.tests.length * 0.25;
  return score >= 12 ? 'high' : score >= 4 ? 'medium' : 'low';
}

const RANK: Record<BlastRadius, number> = { low: 0, medium: 1, high: 2 };
export const maxRadius = (a: BlastRadius, b: BlastRadius): BlastRadius => (RANK[a] >= RANK[b] ? a : b);

/** Fields merged into `ApprovalPackage.impact`. */
export interface PackageImpact {
  blastRadius: BlastRadius; basis: ImpactBasis; affectedServices?: string[]; affectedWorkItems?: string[]; affectedTests?: string[]; graphComponents?: string[];
}
/**
 * Package impact from a report: the graph radius when the graph knows the change, the heuristic otherwise. `floor`
 * keeps a policy minimum (e.g. production deploys are never below `medium`) — the graph refines, it never waives it.
 */
export function packageImpact(report: ImpactReport | null, heuristic: BlastRadius, floor: BlastRadius = 'low'): PackageImpact {
  if (!report || report.basis !== 'graph' || !report.graphBlastRadius) return { blastRadius: heuristic, basis: 'heuristic' };
  const a = report.affected;
  return {
    blastRadius: maxRadius(report.graphBlastRadius, floor), basis: 'graph',
    affectedServices: a.services.slice(0, 50), affectedWorkItems: a.workItems.slice(0, 50), affectedTests: a.tests.slice(0, 50),
    graphComponents: [...a.components, ...a.modules, ...a.endpoints, ...a.data].slice(0, 50),
  };
}

/** Compact report for approval `details` (bounded size: part of the package hash). */
export function reportDigest(r: ImpactReport | null) {
  if (!r) return null;
  const a = r.affected;
  return {
    basis: r.basis, reason: r.reason, graphBlastRadius: r.graphBlastRadius, analyzedAt: r.analyzedAt,
    seeds: r.seeds.slice(0, 20).map((s) => ({ kind: s.kind, key: s.key, found: s.found })),
    counts: { components: a.components.length, services: a.services.length, modules: a.modules.length, endpoints: a.endpoints.length, data: a.data.length, workItems: a.workItems.length, tests: a.tests.length },
  };
}
