/**
 * Anomaly detection (pure, deterministic): classification, fingerprints for dedupe, threshold + rolling z-score rules,
 * severity derivation and the health-probe window statistics. No I/O — MonitoringService feeds history in.
 */
import { createHash } from 'node:crypto';
import type { Classification, IncidentStatus, NormalizedSignal, Severity } from './types.js';

export interface DetectionThresholds {
  /** |z| at or above this marks a metric sample anomalous against its rolling history. */
  zScore: number;
  /** Minimum history samples before the z-score rule applies. */
  minHistory: number;
  /** Health poller: error rate (0–1) over the probe window above which the environment is degraded. */
  healthErrorRate: number;
  /** Health poller: p95 latency (ms) over the probe window above which the environment is degraded. */
  healthLatencyP95Ms: number;
}
export const DEFAULT_THRESHOLDS: DetectionThresholds = { zScore: 3, minHistory: 5, healthErrorRate: 0.05, healthLatencyP95Ms: 2000 };

const SEV_ORDER: Record<Severity, number> = { sev1: 1, sev2: 2, sev3: 3, sev4: 4 };
const SEVS: readonly Severity[] = ['sev1', 'sev2', 'sev3', 'sev4'];
/** The more severe of two severities (sev1 is the most severe). */
export const worstSeverity = (a: Severity, b: Severity): Severity => (SEV_ORDER[a] <= SEV_ORDER[b] ? a : b);
export const isMoreSevere = (a: Severity, than: Severity) => SEV_ORDER[a] < SEV_ORDER[than];
const demote = (s: Severity, by: number): Severity => SEVS[Math.min(3, SEV_ORDER[s] - 1 + by)]!;
/** sev1–sev2 incidents get a bug work item in the backlog automatically; sev3–sev4 on demand. */
export const autoFilesBug = (s: Severity) => SEV_ORDER[s] <= 2;

/** Incident state machine. `mitigated → open` happens when the signal fires again; resolved is terminal (recurrence = new incident). */
const TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  open: ['acknowledged', 'mitigated', 'resolved'],
  acknowledged: ['mitigated', 'resolved'],
  mitigated: ['open', 'resolved'],
  resolved: [],
};
export const canTransitionIncident = (from: IncidentStatus, to: IncidentStatus) => TRANSITIONS[from].includes(to);

const RULES: Array<[Classification, RegExp]> = [
  ['security', /secur|auth(n|z|entication|orization)?[_. -]?fail|intrusion|cve|xss|csrf|injection|brute|forbidden_spike|waf/i],
  ['data', /\bdata\b|corrupt|replicat|integrity|consisten|backup|migration[_. -]?fail|deadlock|constraint/i],
  ['availability', /\bdown\b|unreachable|unavailable|availability|uptime|\bup\b|health|probe[_. -]?fail|outage|crashloop|instance[_. -]?down|target[_. -]?down/i],
  ['latency', /latency|duration|p9[59]|response[_. -]?time|slow|timeout|apdex/i],
  ['saturation', /cpu|memory|\bmem\b|oom|disk|saturat|queue|backlog|throttl|connection[_. -]?pool|load[_. -]?avg|capacity/i],
  ['error_rate', /error|5\d\d|exception|fail|panic|crash/i],
];
/** Classification: explicit `classification` label → name/message keywords → by kind (logs are error events). */
export function classify(s: Pick<NormalizedSignal, 'name' | 'message' | 'labels' | 'kind' | 'classification'>): Classification {
  if (s.classification) return s.classification;
  const label = s.labels.classification ?? s.labels.msn_classification;
  if (label && ['availability', 'latency', 'error_rate', 'saturation', 'security', 'data'].includes(label)) return label as Classification;
  for (const text of [s.name, `${s.labels.alertname ?? ''} ${s.message}`]) {
    for (const [c, re] of RULES) if (re.test(text)) return c;
  }
  return s.kind === 'log' ? 'error_rate' : 'availability';
}

/** Dedupe key: same project + environment + signal name ⇒ same (non-resolved) incident. */
export function fingerprint(projectId: string, environmentId: string | null, name: string): string {
  return createHash('sha256').update(`${projectId}\u0000${environmentId ?? '-'}\u0000${name.toLowerCase()}`, 'utf8').digest('hex');
}

export function stats(values: readonly number[]): { n: number; mean: number; stddev: number } {
  const n = values.length;
  if (!n) return { n: 0, mean: 0, stddev: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, stddev: Math.sqrt(variance) };
}
/** z-score of `x` against `history` (null when the history is too short or flat). */
export function zScore(history: readonly number[], x: number, minHistory = DEFAULT_THRESHOLDS.minHistory): number | null {
  const s = stats(history);
  if (s.n < minHistory || s.stddev === 0) return null;
  return (x - s.mean) / s.stddev;
}
/** Nearest-rank percentile (p in 0–100). */
export function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

export interface ProbeSample { ok: boolean; latencyMs: number }
/** Health-probe window → error rate (0–1) and p95 latency of the successful probes. */
export function probeWindow(samples: readonly ProbeSample[]): { n: number; errorRate: number; p95LatencyMs: number | null } {
  if (!samples.length) return { n: 0, errorRate: 0, p95LatencyMs: null };
  const failed = samples.filter((s) => !s.ok).length;
  return { n: samples.length, errorRate: failed / samples.length, p95LatencyMs: percentile(samples.filter((s) => s.ok).map((s) => s.latencyMs), 95) };
}
/** Environment health from the probe window (written back to deploy.environments.health_status). */
export function healthFromWindow(w: { n: number; errorRate: number; p95LatencyMs: number | null }, lastOk: boolean, t: DetectionThresholds = DEFAULT_THRESHOLDS): 'healthy' | 'degraded' | 'down' | 'unknown' {
  if (!w.n) return 'unknown';
  if (!lastOk && w.errorRate >= 0.999) return 'down';
  if (w.errorRate > t.healthErrorRate || (w.p95LatencyMs !== null && w.p95LatencyMs > t.healthLatencyP95Ms)) return 'degraded';
  return lastOk ? 'healthy' : 'degraded';
}

export interface Evaluation {
  /** The signal indicates a problem (opens / updates an incident). */
  anomalous: boolean;
  /** A metric with a threshold is back within it (an open incident of the same fingerprint is mitigated). */
  recovered: boolean;
  severity: Severity;
  reasons: string[];
  z: number | null;
}

/**
 * Detection rules:
 *  - resolved signals (Alertmanager `resolved`, Sentry `resolved`, generic `resolved: true`) are never anomalous;
 *  - a firing alert is anomalous; an error log event is anomalous unless declared sev4;
 *  - a metric is anomalous when it breaches its threshold (`gt`/`lt`) or when |z| ≥ zScore against the rolling history of the
 *    same metric in the same environment (in the "bad" direction of the comparison);
 *  - severity: declared severity, else by classification / magnitude (availability sev1, security & data sev2, ≥2× threshold or
 *    |z| ≥ 2·zScore sev2, otherwise sev3); then non-production environments are demoted (staging/custom −1, development −2).
 */
export function evaluate(s: NormalizedSignal, classification: Classification, ctx: { history: readonly number[]; environmentKind: string | null; thresholds?: DetectionThresholds }): Evaluation {
  const t = ctx.thresholds ?? DEFAULT_THRESHOLDS;
  const reasons: string[] = [];
  let anomalous = false; let breachRatio: number | null = null; let z: number | null = null; let recovered = false;
  if (s.resolved) reasons.push('signal resolved at the source');
  else if (s.kind === 'alert') { anomalous = true; reasons.push('alert firing'); }
  else if (s.kind === 'log') {
    anomalous = s.severity !== 'sev4';
    reasons.push(anomalous ? 'error event reported' : 'informational log event');
  } else if (s.value !== null) {
    const lt = s.comparison === 'lt';
    if (s.threshold !== null) {
      const breach = lt ? s.value < s.threshold : s.value > s.threshold;
      if (breach) {
        anomalous = true;
        breachRatio = lt ? (s.value === 0 ? Infinity : s.threshold / s.value) : (s.threshold === 0 ? Infinity : s.value / s.threshold);
        reasons.push(`${s.name}=${round(s.value)} ${lt ? '<' : '>'} threshold ${round(s.threshold)}`);
      }
    }
    z = zScore(ctx.history, s.value, t.minHistory);
    if (z !== null && (lt ? z <= -t.zScore : z >= t.zScore)) {
      anomalous = true;
      reasons.push(`${s.name}=${round(s.value)} is ${round(Math.abs(z))}σ ${lt ? 'below' : 'above'} its rolling mean (${ctx.history.length} samples)`);
    }
    if (!anomalous && s.threshold !== null) { recovered = true; reasons.push(`${s.name} within threshold`); }
  }
  let severity: Severity;
  if (s.severity) severity = s.severity;
  else if (classification === 'availability') severity = 'sev1';
  else if (classification === 'security' || classification === 'data') severity = 'sev2';
  else if ((breachRatio !== null && breachRatio >= 2) || (z !== null && Math.abs(z) >= 2 * t.zScore)) severity = 'sev2';
  else severity = 'sev3';
  const kind = ctx.environmentKind;
  if (kind === 'development') severity = demote(severity, 2);
  else if (kind === 'staging' || kind === 'custom') severity = demote(severity, 1);
  return { anomalous, recovered, severity, reasons, z };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Human-readable incident title from its first signal. */
export function incidentTitle(s: Pick<NormalizedSignal, 'name' | 'message'>, classification: Classification, environmentName: string | null): string {
  const what = s.message && s.message !== s.name ? s.message : s.name;
  return `${classification.replace('_', ' ')}: ${what}${environmentName ? ` (${environmentName})` : ''}`.slice(0, 300);
}
