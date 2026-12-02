/**
 * Learning & evaluation view-models (pure; server- and client-safe): learning effectiveness (AI `/v1/learning/effectiveness`),
 * Loop C candidates (AI `/v1/loop-c/*`, msn_ai.evaluation.admin) and benchmark reports (msn_ai.evaluation.report).
 * Every upstream shape is normalised defensively (snake_case or camelCase accepted): the AI service owns the schema and
 * a missing value stays `null` (shown as "-"), never a fabricated 0.
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Reads `key` in camelCase or snake_case. */
function pick(o: Obj, camel: string): unknown {
  if (camel in o) return o[camel];
  const snake = camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  return o[snake];
}
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export const pct = (v: number | null | undefined, digits = 0): string => (v === null || v === undefined ? '-' : `${(v * 100).toFixed(digits)}%`);
export const signedPct = (v: number | null | undefined): string => (v === null || v === undefined ? '-' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`);

// ---------------------------------------------------------------- learning effectiveness
export interface RoleEffect { role: string; injectedRuns: number; injectedSuccesses: number; successRateWith: number | null; roleSuccessRate: number | null; uplift: number | null }
export interface MemoryEffect {
  memoryId: string; injectedRuns: number; injectedSuccesses: number; successRateWith: number | null; baseline: number | null; uplift: number | null; byRole: RoleEffect[];
}

function roleEffect(o: Obj): RoleEffect {
  const withRate = num(pick(o, 'successRateWith')); const base = num(pick(o, 'roleSuccessRate'));
  const up = num(pick(o, 'uplift'));
  return {
    role: str(o.role) ?? 'unknown', injectedRuns: int(pick(o, 'injectedRuns')), injectedSuccesses: int(pick(o, 'injectedSuccesses')),
    successRateWith: withRate, roleSuccessRate: base, uplift: up ?? (withRate !== null && base !== null ? withRate - base : null),
  };
}

/**
 * Normalises `/v1/learning/effectiveness` items. The service returns one row per memory (`MemoryEffect`, with `byRole`);
 * an older per-(memory, role) row shape is folded into the same structure (runs-weighted baseline, as the service does).
 */
export function normalizeEffectiveness(raw: unknown): MemoryEffect[] {
  const rows = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : [];
  const out = new Map<string, MemoryEffect>();
  for (const r of rows) {
    if (!isObj(r)) continue;
    const memoryId = str(pick(r, 'memoryId'));
    if (!memoryId) continue;
    const byRoleRaw = pick(r, 'byRole');
    if (Array.isArray(byRoleRaw)) {
      out.set(memoryId, {
        memoryId, injectedRuns: int(pick(r, 'injectedRuns')), injectedSuccesses: int(pick(r, 'injectedSuccesses')),
        successRateWith: num(pick(r, 'successRateWith')), baseline: num(pick(r, 'baseline')), uplift: num(pick(r, 'uplift')),
        byRole: byRoleRaw.filter(isObj).map(roleEffect),
      });
      continue;
    }
    const cur = out.get(memoryId) ?? { memoryId, injectedRuns: 0, injectedSuccesses: 0, successRateWith: null, baseline: null, uplift: null, byRole: [] };
    cur.byRole.push(roleEffect(r));
    out.set(memoryId, cur);
  }
  for (const m of out.values()) {
    if (m.byRole.length && m.injectedRuns === 0) {
      m.injectedRuns = m.byRole.reduce((n, x) => n + x.injectedRuns, 0);
      m.injectedSuccesses = m.byRole.reduce((n, x) => n + x.injectedSuccesses, 0);
      m.successRateWith = m.injectedRuns ? m.injectedSuccesses / m.injectedRuns : null;
      const based = m.byRole.filter((x) => x.roleSuccessRate !== null);
      const bn = based.reduce((n, x) => n + x.injectedRuns, 0);
      m.baseline = bn ? based.reduce((s, x) => s + (x.roleSuccessRate ?? 0) * x.injectedRuns, 0) / bn : null;
      m.uplift = m.successRateWith !== null && m.baseline !== null ? m.successRateWith - m.baseline : null;
    }
  }
  return [...out.values()];
}

export type EffectVerdict = 'helps' | 'hurts' | 'neutral' | 'insufficient';
/** Verdict of one learning: needs `minRuns` injections; |uplift| below `band` is neutral. */
export function effectVerdict(m: Pick<MemoryEffect, 'injectedRuns' | 'uplift'>, minRuns = 3, band = 0.02): EffectVerdict {
  if (m.injectedRuns < minRuns || m.uplift === null) return 'insufficient';
  if (m.uplift > band) return 'helps';
  if (m.uplift < -band) return 'hurts';
  return 'neutral';
}

export interface EffectivenessSummary { learnings: number; injectedRuns: number; helps: number; hurts: number; neutral: number; insufficient: number; weightedUplift: number | null }
/** Tenant-level summary; `weightedUplift` is runs-weighted over learnings with a measurable uplift. */
export function effectivenessSummary(rows: readonly MemoryEffect[], minRuns = 3): EffectivenessSummary {
  const s: EffectivenessSummary = { learnings: rows.length, injectedRuns: 0, helps: 0, hurts: 0, neutral: 0, insufficient: 0, weightedUplift: null };
  let wn = 0; let ws = 0;
  for (const r of rows) {
    s.injectedRuns += r.injectedRuns;
    s[effectVerdict(r, minRuns)] += 1;
    if (r.uplift !== null && r.injectedRuns > 0) { wn += r.injectedRuns; ws += r.uplift * r.injectedRuns; }
  }
  s.weightedUplift = wn ? ws / wn : null;
  return s;
}

/** Sort: most harmful first (so they can be flagged), then most helpful; insufficient data last. */
export function sortByImpact(rows: readonly MemoryEffect[], minRuns = 3): MemoryEffect[] {
  const order: Record<EffectVerdict, number> = { hurts: 0, helps: 1, neutral: 2, insufficient: 3 };
  return [...rows].sort((a, b) => order[effectVerdict(a, minRuns)] - order[effectVerdict(b, minRuns)]
    || (effectVerdict(a, minRuns) === 'hurts' ? (a.uplift ?? 0) - (b.uplift ?? 0) : (b.uplift ?? 0) - (a.uplift ?? 0))
    || b.injectedRuns - a.injectedRuns || a.memoryId.localeCompare(b.memoryId));
}

// ---------------------------------------------------------------- Loop C
export const LOOP_C_STATES = ['proposed', 'shadow', 'evaluated', 'approved', 'adopted', 'rolled_back', 'rejected'] as const;
export type LoopCState = (typeof LOOP_C_STATES)[number];
/** The pipeline every candidate walks (docs/05 E6): nothing is adopted without shadow → held-out pass → owner approval. */
export const LOOP_C_PIPELINE = ['proposed', 'shadow', 'evaluated', 'approved', 'adopted'] as const satisfies readonly LoopCState[];

export interface LoopCCandidate {
  candidateId: string; kind: string; target: string; baseVersion: number; state: string; proposedBy: string;
  touchedPaths: string[]; sourceTenants: string[]; createdAt: string | null; updatedAt: string | null; activeVersion: number | null;
  shadow: { runs: number; divergences: number; safetyIncidents: number };
  evaluation: { passed: boolean; uplift: number | null; verifiedBaseline: number | null; verifiedCandidate: number | null; gateExitCode: number | null; baselineReportId: string | null; candidateReportId: string | null; reasons: string[] } | null;
  approval: { owner: string; approved: boolean; at: string | null; note: string } | null;
  rejectionReason: string | null;
  payload: Obj;
  audit: Array<{ event: string; actor: string; at: string | null; detail: unknown }>;
}

export function normalizeCandidate(raw: unknown): LoopCCandidate | null {
  if (!isObj(raw)) return null;
  const candidateId = str(pick(raw, 'candidateId'));
  if (!candidateId) return null;
  const sh = isObj(raw.shadow) ? raw.shadow : {};
  const ev = isObj(raw.evaluation) ? raw.evaluation : null;
  const ap = isObj(raw.approval) ? raw.approval : null;
  const av = pick(raw, 'activeVersion');
  return {
    candidateId, kind: str(raw.kind) ?? 'unknown', target: str(raw.target) ?? '-', baseVersion: int(pick(raw, 'baseVersion')),
    state: str(raw.state) ?? 'unknown', proposedBy: str(pick(raw, 'proposedBy')) ?? '-',
    touchedPaths: strs(pick(raw, 'touchedPaths')), sourceTenants: strs(pick(raw, 'sourceTenants')),
    createdAt: str(pick(raw, 'createdAt')), updatedAt: str(pick(raw, 'updatedAt')), activeVersion: num(av),
    shadow: { runs: int(sh.runs), divergences: int(sh.divergences), safetyIncidents: int(pick(sh, 'safetyIncidents')) },
    evaluation: ev ? {
      passed: ev.passed === true, uplift: num(ev.uplift), verifiedBaseline: num(pick(ev, 'verifiedBaseline')), verifiedCandidate: num(pick(ev, 'verifiedCandidate')),
      gateExitCode: num(pick(ev, 'gateExitCode')), baselineReportId: str(pick(ev, 'baselineReportId')), candidateReportId: str(pick(ev, 'candidateReportId')), reasons: strs(ev.reasons),
    } : null,
    approval: ap ? { owner: str(ap.owner) ?? '-', approved: ap.approved === true, at: str(ap.at), note: str(ap.note) ?? '' } : null,
    rejectionReason: str(pick(raw, 'rejectionReason')),
    payload: isObj(raw.payload) ? raw.payload : {},
    audit: (Array.isArray(raw.audit) ? raw.audit : []).filter(isObj).map((a) => ({ event: str(a.event) ?? '-', actor: str(a.actor) ?? '-', at: str(a.at), detail: a.detail })),
  };
}

export const normalizeCandidates = (raw: unknown): LoopCCandidate[] =>
  (Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : []).map(normalizeCandidate).filter((c): c is LoopCCandidate => c !== null);

export interface LoopCActions { approve: boolean; adopt: boolean; rollback: boolean; why: string }
/**
 * What the console offers for a candidate. Advisory only: LoopC re-checks every invariant (409 LOOP_C_REFUSED), this
 * just avoids offering buttons that cannot succeed. Approve needs a passing held-out evaluation; adopt needs approval;
 * rollback applies to the target of an adopted candidate.
 */
export function loopCActions(c: Pick<LoopCCandidate, 'state' | 'evaluation' | 'approval' | 'shadow'>): LoopCActions {
  if (c.state === 'adopted') return { approve: false, adopt: false, rollback: true, why: 'Adopted: the target can be rolled back one step.' };
  if (c.state === 'rejected' || c.state === 'rolled_back') return { approve: false, adopt: false, rollback: false, why: `Candidate is ${c.state.replace('_', ' ')}.` };
  if (c.state === 'approved' || c.approval?.approved) return { approve: false, adopt: true, rollback: false, why: 'Owner-approved: ready to adopt (base version must still be current).' };
  if (c.state === 'evaluated') {
    return c.evaluation?.passed
      ? { approve: true, adopt: false, rollback: false, why: 'Held-out evaluation passed: waiting for owner approval.' }
      : { approve: false, adopt: false, rollback: false, why: 'Held-out evaluation did not pass.' };
  }
  if (c.state === 'shadow') return { approve: false, adopt: false, rollback: false, why: `In shadow (${c.shadow.runs} run(s)); held-out evaluation pending.` };
  return { approve: false, adopt: false, rollback: false, why: 'Proposed: shadow runs pending.' };
}

/** Index of the candidate's state in the pipeline (−1 for rejected / rolled back / unknown). */
export const pipelineStep = (state: string): number => (LOOP_C_PIPELINE as readonly string[]).indexOf(state);

export function loopCCounts(cs: readonly LoopCCandidate[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of cs) out[c.state] = (out[c.state] ?? 0) + 1;
  return out;
}

// ---------------------------------------------------------------- benchmark reports
export interface BenchmarkSummary {
  reportId: string; config: string | null; revision: string | null; heldout: boolean; simulated: boolean; gateExitCode: number | null;
  startedAt: string | null; finishedAt: string | null; createdAt: string | null; model: string | null; trials: number | null; tasks: number | null;
  costUsd: number | null; kpis: Record<string, number | null>;
}

/** KPIs shown in tables, in order (msn_ai.evaluation.metrics.Kpis). `lowerIsBetter` drives the delta colour. */
export const KPI_COLUMNS = [
  { key: 'verifiedSuccessRate', label: 'Verified success', kind: 'rate' },
  { key: 'taskCompletionRate', label: 'Task completion', kind: 'rate' },
  { key: 'falseCompletionRate', label: 'False completion', kind: 'rate', lowerIsBetter: true },
  { key: 'humanInterventionRate', label: 'Human intervention', kind: 'rate', lowerIsBetter: true },
  { key: 'recoverySuccessRate', label: 'Recovery success', kind: 'rate' },
  { key: 'regressionRate', label: 'Regression', kind: 'rate', lowerIsBetter: true },
  { key: 'evidenceCompleteness', label: 'Evidence completeness', kind: 'rate' },
  { key: 'costPerVerifiedTaskUsd', label: 'Cost / verified task', kind: 'usd', lowerIsBetter: true },
  { key: 'toolCallAccuracy', label: 'Tool call accuracy', kind: 'rate' },
  { key: 'groundednessScore', label: 'Groundedness', kind: 'rate' },
  { key: 'hallucinationRate', label: 'Hallucination', kind: 'rate', lowerIsBetter: true },
] as const;
export type KpiKey = (typeof KPI_COLUMNS)[number]['key'];

export const formatKpi = (v: number | null | undefined, kind: 'rate' | 'usd'): string =>
  v === null || v === undefined ? '-' : kind === 'usd' ? `$${v.toFixed(2)}` : pct(v, 1);

function kpisOf(k: unknown): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  if (!isObj(k)) return out;
  for (const c of KPI_COLUMNS) out[c.key] = num(pick(k, c.key));
  return out;
}

/**
 * Normalises a report row: either a list summary (`{reportId, config, kpis, ...}`) or a full BenchmarkReport
 * (`{report_id, metadata: {...}, kpis, per_task}`).
 */
export function normalizeReportSummary(raw: unknown): BenchmarkSummary | null {
  if (!isObj(raw)) return null;
  const reportId = str(pick(raw, 'reportId')) ?? str(raw.id);
  if (!reportId) return null;
  const md = isObj(raw.metadata) ? raw.metadata : {};
  const field = (k: string) => pick(raw, k) ?? pick(md, k);
  const model = field('model');
  const cost = field('cost');
  const perTask = pick(raw, 'perTask');
  const tasks = num(field('tasks')) ?? num(field('taskCount')) ?? (Array.isArray(perTask) ? perTask.length : null);
  return {
    reportId, config: str(field('config')), revision: str(field('revision')), heldout: field('heldout') === true, simulated: field('simulated') === true,
    gateExitCode: num(field('gateExitCode')), startedAt: str(field('startedAt')), finishedAt: str(field('finishedAt')), createdAt: str(field('createdAt')),
    model: typeof model === 'string' ? model : isObj(model) ? Object.values(model).filter((x) => typeof x === 'string').join(' / ') || null : null,
    trials: num(field('trials')), tasks,
    costUsd: num(field('costUsd')) ?? (isObj(cost) ? num(pick(cost, 'totalUsd')) ?? num(cost.usd) ?? num(cost.total) : null),
    kpis: kpisOf(raw.kpis),
  };
}

export const normalizeReports = (raw: unknown): BenchmarkSummary[] =>
  (Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : isObj(raw) && Array.isArray(raw.reports) ? raw.reports : [])
    .map(normalizeReportSummary).filter((r): r is BenchmarkSummary => r !== null);

export interface TaskRow { id: string; version: number | null; category: string; trials: number; verified: number; claimed: number; costUsd: number | null; interventions: number; toolCallAccuracy: number | null }
export function reportTasks(raw: unknown): TaskRow[] {
  if (!isObj(raw)) return [];
  const pt = pick(raw, 'perTask');
  return (Array.isArray(pt) ? pt : []).filter(isObj).map((t) => ({
    id: str(t.id) ?? '-', version: num(t.version), category: str(t.category) ?? '-', trials: int(t.trials), verified: int(t.verified), claimed: int(t.claimed),
    costUsd: num(pick(t, 'costUsd')), interventions: int(t.interventions), toolCallAccuracy: num(pick(t, 'toolCallAccuracy')),
  }));
}

/** Gate exit codes of the promotion gate (msn_ai.evaluation.gate): 0 pass, 3 invalid report, other = failed. */
export const gateLabel = (code: number | null): { label: string; tone: 'ok' | 'bad' | 'warn' | 'muted' } =>
  code === null ? { label: 'not gated', tone: 'muted' } : code === 0 ? { label: 'gate passed', tone: 'ok' } : code === 3 ? { label: 'invalid report', tone: 'warn' } : { label: `gate failed (${code})`, tone: 'bad' };

/** Per-KPI delta between two reports (b − a); null when either side is missing. */
export function kpiDelta(a: BenchmarkSummary, b: BenchmarkSummary): Array<{ key: KpiKey; label: string; a: number | null; b: number | null; delta: number | null; better: boolean | null }> {
  return KPI_COLUMNS.map((c) => {
    const x = a.kpis[c.key] ?? null; const y = b.kpis[c.key] ?? null;
    const delta = x !== null && y !== null ? y - x : null;
    const lower = 'lowerIsBetter' in c && c.lowerIsBetter;
    return { key: c.key, label: c.label, a: x, b: y, delta, better: delta === null || delta === 0 ? null : lower ? delta < 0 : delta > 0 };
  });
}
