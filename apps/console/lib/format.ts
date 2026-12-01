/**
 * KPI formatting and definitions (docs/09 §9). Pure: no node or next imports, safe for client components and tests.
 */
export type KpiId =
  | 'taskCompletionRate' | 'verifiedSuccessRate' | 'humanInterventionRate' | 'recoverySuccessRate'
  | 'regressionRate' | 'costPerVerifiedTaskUsd' | 'timeToVerified' | 'entropyWarningsPerTask';

export type KpiFormat = 'rate' | 'usd' | 'perTask' | 'minutes';
export interface KpiDef { id: KpiId; n: number; label: string; definition: string; target: string; better: 'up' | 'down' | 'track'; format: KpiFormat }

/** The 8 KPIs of docs/09 §9, in table order. */
export const KPI_DEFS: readonly KpiDef[] = [
  { id: 'taskCompletionRate', n: 1, label: 'Task Completion Rate', definition: '% of tasks the agent reports as done', target: 'Tracked (not a goal)', better: 'track', format: 'rate' },
  { id: 'verifiedSuccessRate', n: 2, label: 'Verified Success Rate', definition: '% of tasks passing every gate with evidence at the required proof level', target: '≥ baseline +40% relative', better: 'up', format: 'rate' },
  { id: 'humanInterventionRate', n: 3, label: 'Human Intervention Rate', definition: 'Interventions per task (by reason)', target: '↓ 40% vs baseline', better: 'down', format: 'perTask' },
  { id: 'recoverySuccessRate', n: 4, label: 'Recovery Success Rate', definition: '% of recoverable failures self-healed with the right class', target: '≥ 80%', better: 'up', format: 'rate' },
  { id: 'regressionRate', n: 5, label: 'Regression Rate', definition: '% of tasks causing a regression found after merge', target: '↓ 50%', better: 'down', format: 'rate' },
  { id: 'costPerVerifiedTaskUsd', n: 6, label: 'Cost per Verified Task', definition: 'Total cost (LLM + sandbox + CI) / verified task', target: '↓ 30% vs M2', better: 'down', format: 'usd' },
  { id: 'timeToVerified', n: 7, label: 'Time to Verified Completion', definition: 'Ready → verified (p50 / p90)', target: 'Tracked, ↓ each milestone', better: 'down', format: 'minutes' },
  { id: 'entropyWarningsPerTask', n: 8, label: 'Technical Debt Introduced', definition: 'Entropy warnings per task; blocking must be 0', target: 'No increase across milestones', better: 'down', format: 'perTask' },
];

export const DASH = '-';
const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

export function formatRate(v: number | null | undefined, digits = 1): string {
  if (!finite(v)) return DASH;
  const pct = Math.round(v * 1_000_000) / 10_000;
  return `${pct.toFixed(Number.isInteger(pct) ? 0 : digits)}%`;
}
export function formatUsd(v: number | null | undefined): string {
  if (!finite(v)) return DASH;
  return v >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : `$${v.toFixed(2)}`;
}
export function formatPerTask(v: number | null | undefined): string {
  if (!finite(v)) return DASH;
  return String(Number(v.toFixed(v >= 10 ? 0 : 2)));
}
export function formatMinutes(v: number | null | undefined): string {
  if (!finite(v)) return DASH;
  if (v < 1) return `${Math.round(v * 60)}s`;
  if (v < 120) return `${Math.round(v)}m`;
  const h = Math.floor(v / 60); const m = Math.round(v % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}
export function formatKpi(format: KpiFormat, v: number | null | undefined): string {
  switch (format) {
    case 'rate': return formatRate(v);
    case 'usd': return formatUsd(v);
    case 'perTask': return formatPerTask(v);
    case 'minutes': return formatMinutes(v);
  }
}

/**
 * False-completion gap: completion − verified (docs/00 §7). null when either is unknown.
 * A negative gap is impossible in a consistent system and is reported as-is so it gets noticed.
 */
export function falseCompletionGap(completion: number | null | undefined, verified: number | null | undefined): number | null {
  if (!finite(completion) || !finite(verified)) return null;
  return Math.round((completion - verified) * 10_000) / 10_000;
}

/** Relative change vs baseline and whether it is an improvement given the KPI direction. */
export function deltaVsBaseline(def: Pick<KpiDef, 'better'>, value: number | null | undefined, baseline: number | null | undefined):
  { relative: number; improved: boolean | null } | null {
  if (!finite(value) || !finite(baseline) || baseline === 0) return null;
  const relative = (value - baseline) / Math.abs(baseline);
  const improved = def.better === 'track' ? null : def.better === 'up' ? relative > 0 : relative < 0;
  return { relative, improved: relative === 0 ? null : improved };
}
export function formatDelta(relative: number): string {
  const s = `${(Math.abs(relative) * 100).toFixed(1)}%`;
  return relative > 0 ? `+${s}` : relative < 0 ? `−${s}` : '±0%';
}

/** Closed reason set (docs/06 §8). */
export const INTERVENTION_REASONS = ['SPEC_GAP', 'AGENT_WRONG_APPROACH', 'ENV_ISSUE', 'POLICY_REQUIRED', 'QUALITY_CONCERN', 'SECURITY_CONCERN', 'SPEED', 'OTHER'] as const;
export interface BreakdownRow { reason: string; count: number; share: number }

/** Every reason appears (zero rows included, so gaps are visible); unknown reasons are kept, sorted by count desc. */
export function interventionBreakdown(byReason: Record<string, number | undefined> | undefined): BreakdownRow[] {
  const counts = new Map<string, number>(INTERVENTION_REASONS.map((r) => [r, 0]));
  for (const [k, v] of Object.entries(byReason ?? {})) if (finite(v) && v > 0) counts.set(k, (counts.get(k) ?? 0) + v);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count, share: total ? count / total : 0 }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export const humanize = (s: string) => s.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/**
 * SVG polyline path for a series; nulls break the line into segments (missing data is not interpolated).
 * Returns '' when nothing is plottable.
 */
export function linePath(values: readonly (number | null | undefined)[], width: number, height: number, pad = 4, domain?: [number, number]): string {
  const pts = values.map((v, i) => ({ v, i })).filter((p): p is { v: number; i: number } => finite(p.v));
  if (pts.length === 0) return '';
  const lo = domain ? domain[0] : Math.min(...pts.map((p) => p.v));
  const hi = domain ? domain[1] : Math.max(...pts.map((p) => p.v));
  const span = hi - lo || 1;
  const stepX = values.length > 1 ? (width - 2 * pad) / (values.length - 1) : 0;
  let d = ''; let prev = -2;
  for (const p of pts) {
    const x = pad + p.i * stepX;
    const y = height - pad - ((p.v - lo) / span) * (height - 2 * pad);
    d += `${p.i === prev + 1 ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
    prev = p.i;
  }
  return d.trim();
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

/** Compact span: "45s", "12m", "3h", "2d". */
function compactSpan(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/** "just now", "12m ago", "in 3h". DASH for missing/invalid input. */
export function formatRelative(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return DASH;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return DASH;
  const diff = t - now.getTime();
  if (Math.abs(diff) < 45_000) return 'just now';
  return diff < 0 ? `${compactSpan(diff)} ago` : `in ${compactSpan(diff)}`;
}

/** SLA state of an open inbox item: overdue (bad), due within the hour (warn), otherwise fine (muted). */
export function slaState(iso: string | null | undefined, now: Date = new Date()): { tone: 'bad' | 'warn' | 'muted'; label: string } {
  if (!iso || Number.isNaN(new Date(iso).getTime())) return { tone: 'muted', label: 'No SLA' };
  const diff = new Date(iso).getTime() - now.getTime();
  if (diff <= 0) return { tone: 'bad', label: `Overdue ${compactSpan(diff)}` };
  return { tone: diff <= 3_600_000 ? 'warn' : 'muted', label: `Due in ${compactSpan(diff)}` };
}

/** Pixel position of value v on a chart (y grows downwards). */
export function scaleY(v: number, height: number, pad: number, domain: [number, number]): number {
  const span = domain[1] - domain[0] || 1;
  return height - pad - ((v - domain[0]) / span) * (height - 2 * pad);
}
export function scaleX(i: number, n: number, width: number, pad: number): number {
  return n > 1 ? pad + (i * (width - 2 * pad)) / (n - 1) : width / 2;
}

/**
 * Closed SVG path of the band between two series (e.g. claimed completion above verified success = the
 * false-completion gap). Only indices where both values are finite are used; runs are split at gaps.
 */
export function bandPath(upper: readonly (number | null | undefined)[], lower: readonly (number | null | undefined)[], width: number, height: number, pad: number, domain: [number, number]): string {
  const n = Math.max(upper.length, lower.length);
  const runs: number[][] = []; let cur: number[] = [];
  for (let i = 0; i < n; i++) {
    if (finite(upper[i]) && finite(lower[i])) cur.push(i); else if (cur.length) { runs.push(cur); cur = []; }
  }
  if (cur.length) runs.push(cur);
  return runs.filter((r) => r.length > 1).map((r) => {
    const top = r.map((i) => `${scaleX(i, n, width, pad).toFixed(1)},${scaleY(upper[i] as number, height, pad, domain).toFixed(1)}`);
    const bottom = [...r].reverse().map((i) => `${scaleX(i, n, width, pad).toFixed(1)},${scaleY(lower[i] as number, height, pad, domain).toFixed(1)}`);
    return `M${top.join(' L')} L${bottom.join(' L')} Z`;
  }).join(' ');
}

/** Round axis ticks ("nice numbers") covering [min, max]. */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (max === min) return [min];
  const raw = (max - min) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Math.round(v * 1e9) / 1e9);
  return out;
}

/** Domain for a set of series: [0, max] for non-negative data (rates are pinned to [0, 1]). */
export function seriesDomain(values: readonly (number | null | undefined)[], kind: 'rate' | 'auto' = 'auto'): [number, number] {
  if (kind === 'rate') return [0, 1];
  const xs = values.filter(finite);
  if (!xs.length) return [0, 1];
  const lo = Math.min(0, ...xs); const hi = Math.max(...xs);
  return [lo, hi === lo ? lo + 1 : hi];
}

/** Per-point false-completion gap series (completion − verified). */
export function gapSeries(points: readonly { taskCompletionRate: number | null; verifiedSuccessRate: number | null }[]): (number | null)[] {
  return points.map((p) => falseCompletionGap(p.taskCompletionRate, p.verifiedSuccessRate));
}

/** Window presets for the KPI query (`from` ISO computed from `now`). */
export const WINDOWS = { '7d': 7, '30d': 30, '90d': 90 } as const;
export type WindowKey = keyof typeof WINDOWS;
export function windowFrom(key: string | undefined, now: Date): { key: WindowKey; from: string; to: string } {
  const k: WindowKey = key && key in WINDOWS ? (key as WindowKey) : '30d';
  return { key: k, from: new Date(now.getTime() - WINDOWS[k] * 86_400_000).toISOString(), to: now.toISOString() };
}
