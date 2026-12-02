/**
 * Autonomous incident recovery (platform monitoring/remediation.ts) — console helpers: the per-environment opt-in
 * form (default off), its validation, a one-line summary and attempt tones. Pure functions (tested).
 */
export const SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4'] as const;
export type Sev = (typeof SEVERITIES)[number];

export interface RemediationSettingsView {
  environmentId: string; projectId: string; enabled: boolean; minConfidence: number; minSeverity: string;
  maxPerWindow: number; windowMinutes: number; verifyMinutes: number; revision: number; updatedBy: string | null; updatedAt: string | null;
}
export interface RemediationDraft { enabled: boolean; minConfidencePct: string; minSeverity: string; maxPerWindow: string; windowMinutes: string; verifyMinutes: string }

export const draftOf = (s: RemediationSettingsView): RemediationDraft => ({
  enabled: s.enabled, minConfidencePct: String(Math.round(s.minConfidence * 100)), minSeverity: s.minSeverity,
  maxPerWindow: String(s.maxPerWindow), windowMinutes: String(s.windowMinutes), verifyMinutes: String(s.verifyMinutes),
});

const int = (v: string, min: number, max: number) => { const n = Number(v); return v.trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : null; };

/** Validates the form against the platform bounds (UpdateRemediationSettingsInput); returns the input or the errors. */
export function parseRemediationDraft(environmentId: string, d: RemediationDraft, expectedRevision: number):
  { ok: true; input: { environmentId: string; enabled: boolean; minConfidence: number; minSeverity: Sev; maxPerWindow: number; windowMinutes: number; verifyMinutes: number; expectedRevision: number } } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const conf = int(d.minConfidencePct, 50, 100); if (conf === null) errors.push('minimum confidence must be a whole percentage between 50 and 100');
  const sev = (SEVERITIES as readonly string[]).includes(d.minSeverity) ? (d.minSeverity as Sev) : null; if (!sev) errors.push('minimum severity must be sev1–sev4');
  const max = int(d.maxPerWindow, 1, 10); if (max === null) errors.push('rollbacks per window must be 1–10');
  const win = int(d.windowMinutes, 5, 1440); if (win === null) errors.push('window must be 5–1440 minutes');
  const ver = int(d.verifyMinutes, 1, 240); if (ver === null) errors.push('verification window must be 1–240 minutes');
  if (errors.length) return { ok: false, errors };
  return { ok: true, input: { environmentId, enabled: d.enabled, minConfidence: conf! / 100, minSeverity: sev!, maxPerWindow: max!, windowMinutes: win!, verifyMinutes: ver!, expectedRevision } };
}

export function remediationSummary(s: Pick<RemediationSettingsView, 'enabled' | 'minConfidence' | 'minSeverity' | 'maxPerWindow' | 'windowMinutes' | 'verifyMinutes'>): string {
  if (!s.enabled) return 'Automatic rollback off: incidents only suggest a rollback.';
  return `Automatic rollback on: ${s.minSeverity} or worse, RCA confidence ≥ ${Math.round(s.minConfidence * 100)}%, at most ${s.maxPerWindow} per ${s.windowMinutes} min, never during a freeze; recovery verified for ${s.verifyMinutes} min, then escalated.`;
}

export type RemediationTone = 'ok' | 'warn' | 'bad' | 'muted';
export function remediationTone(status: string): RemediationTone {
  switch (status) {
    case 'recovered': return 'ok';
    case 'requested': return 'warn';
    case 'escalated': case 'failed': case 'blocked': return 'bad';
    default: return 'muted';
  }
}
