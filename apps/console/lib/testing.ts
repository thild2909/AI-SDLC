/**
 * Testing & QA view-models (pure): evidence records grouped into test runs, static checks, security scans, visual
 * diffs and performance runs, per docs/03 §3.4. A `skipped` / `not_run` / `blocked` record is never counted as passed;
 * a category without records is `none` (unexamined), never "clean".
 */

export const EVIDENCE_CATEGORIES = [
  { id: 'tests', label: 'Test runs', methods: ['unit_test', 'integration_test', 'api_test', 'e2e', 'contract_test', 'regression_test', 'smoke', 'smoke_test'] },
  { id: 'static', label: 'Static checks', methods: ['lint', 'typecheck', 'static_analysis', 'static'] },
  { id: 'security', label: 'Security scans', methods: ['security_scan', 'sast', 'sca', 'secret_scan', 'secrets_scan', 'iac_scan', 'dast'] },
  { id: 'visual', label: 'Visual & accessibility', methods: ['visual', 'visual_diff', 'visual_regression', 'a11y'] },
  { id: 'perf', label: 'Performance', methods: ['performance', 'perf', 'load_test', 'benchmark', 'perf_test'] },
] as const;
export type EvidenceCategory = (typeof EVIDENCE_CATEGORIES)[number]['id'];

const BY_METHOD = new Map<string, EvidenceCategory>(EVIDENCE_CATEGORIES.flatMap((c) => c.methods.map((m) => [m, c.id] as [string, EvidenceCategory])));
/** Category of an evidence method (`unit:AC-1`-style check ids use their prefix); null = not a QA signal. */
export function categoryOf(method: string): EvidenceCategory | null {
  const m = method.toLowerCase();
  const base = m.includes(':') ? m.slice(0, m.indexOf(':')) : m;
  return BY_METHOD.get(base) ?? (/perf|load/.test(base) ? 'perf' : /visual/.test(base) ? 'visual' : null);
}

export interface EvidenceLike {
  evidenceId: string; method: string; result: string; createdAt: string; summary?: string; projectId?: string;
  subject?: { kind: string; id: string }; environment?: { commit?: string | undefined } | undefined; coverage?: { status: string; examined?: number | undefined; total?: number | undefined } | undefined;
  limitations?: ReadonlyArray<{ code: string; message: string }>; authority?: string;
}

export interface QaEvidenceRow extends EvidenceLike { category: EvidenceCategory; workItemId: string; workItemTitle: string }
export type CategoryStatus = 'passed' | 'failed' | 'incomplete' | 'none';
export interface CategorySummary { id: EvidenceCategory; label: string; total: number; passed: number; failed: number; notAPass: number; status: CategoryStatus; latestAt: string | null }

const NOT_PASS = new Set(['skipped', 'not_run', 'blocked']);

/** Flattens evidence per work item into QA rows (dedup by evidence id, newest first). */
export function qaEvidenceRows(groups: ReadonlyArray<{ workItemId: string; title: string; evidence: readonly EvidenceLike[] }>): QaEvidenceRow[] {
  const seen = new Set<string>(); const out: QaEvidenceRow[] = [];
  for (const g of groups) {
    for (const e of g.evidence) {
      const category = categoryOf(e.method);
      if (!category || seen.has(e.evidenceId)) continue;
      seen.add(e.evidenceId);
      out.push({ ...e, category, workItemId: g.workItemId, workItemTitle: g.title });
    }
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Per-category totals. A failed record makes the category failed; skipped/not_run/blocked only make it incomplete. */
export function categorySummaries(rows: readonly QaEvidenceRow[]): CategorySummary[] {
  return EVIDENCE_CATEGORIES.map((c) => {
    const mine = rows.filter((r) => r.category === c.id);
    const passed = mine.filter((r) => r.result === 'passed' || r.result === 'waived').length;
    const failed = mine.filter((r) => r.result === 'failed').length;
    const notAPass = mine.filter((r) => NOT_PASS.has(r.result)).length;
    const status: CategoryStatus = !mine.length ? 'none' : failed ? 'failed' : notAPass ? 'incomplete' : 'passed';
    return { id: c.id, label: c.label, total: mine.length, passed, failed, notAPass, status, latestAt: mine[0]?.createdAt ?? null };
  });
}

/** Evidence ids worth loading for the QA overview: QA report ids first, capped (each id is one evidence lookup). */
export function pickEvidenceIds(reports: ReadonlyArray<{ workItemId: string; evidenceIds: readonly string[] }>, cap = 80): Map<string, string[]> {
  const out = new Map<string, string[]>(); let n = 0;
  // round-robin so one large work item cannot starve the others
  const queues = reports.map((r) => ({ id: r.workItemId, ids: [...new Set(r.evidenceIds)] }));
  for (let i = 0; n < cap && queues.some((q) => i < q.ids.length); i++) {
    for (const q of queues) {
      if (n >= cap) break;
      const e = q.ids[i];
      if (e === undefined) continue;
      out.set(q.id, [...(out.get(q.id) ?? []), e]); n++;
    }
  }
  return out;
}
