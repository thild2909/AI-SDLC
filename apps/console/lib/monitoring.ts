/**
 * Monitoring (SDLC stage 8) view model: incident / signal shapes returned by the platform REST API (/v1/incidents,
 * /v1/monitoring/*), filter vocabularies, tones and the action gates. Pure (no React, no server imports).
 */
import { can, type Principal } from './permissions';
import type { Tone } from './status';

export const SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4'] as const;
export const INCIDENT_STATUSES = ['open', 'acknowledged', 'mitigated', 'resolved'] as const;
export type Severity = (typeof SEVERITIES)[number];
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export interface RcaEvidence { kind: string; ref: string | null; summary: string }
export interface Rca {
  suspectedCause: string; evidence: RcaEvidence[]; suspectedReleaseId: string | null; suspectedDeploymentId: string | null; suspectedWorkItemIds: string[];
  confidence: number; recommendedAction: 'rollback' | 'hotfix' | 'investigate'; method: string; computedAt: string;
}
/** Monitoring Agent hypotheses (intelligence AnalyzeIncident, after the deterministic RCA). A proposal only: never acted on automatically. */
export interface AiHypothesis {
  id: string; statement: string; confidence: number; evidenceRefs: string[]; suspectedWorkItemId: string | null; suspectedChangeRef: string | null; category: string;
}
export interface AiRca {
  hypotheses: AiHypothesis[]; recommendedAction: 'rollback' | 'hotfix' | 'investigate'; decidedBy: 'model' | 'rule'; agentRunId: string;
  summary: string; notes: string[]; basedOn: string | null; computedAt: string;
}
export interface Incident {
  incidentId: string; projectId: string; environmentId: string | null; releaseId: string | null; deploymentId: string | null; title: string;
  status: IncidentStatus; severity: Severity; classification: string; source: string; signalCount: number; firstSeenAt: string; lastSeenAt: string;
  acknowledgedAt: string | null; acknowledgedBy: string | null; mitigatedAt: string | null; resolvedAt: string | null; resolvedBy: string | null; resolution: string | null;
  rca: Rca | null; aiRca?: AiRca | null; rollbackSuggested: boolean; bugWorkItemId: string | null; createdAt: string; updatedAt: string;
}
export interface IncidentRow extends Incident { environmentName: string | null }
export interface IncidentEvent { eventId: string; at: string; kind: string; actor: string; summary: string; detail: Record<string, unknown> }
export interface Signal {
  signalId: string; environmentId: string | null; releaseId: string | null; source: string; kind: string; name: string; value: number | null; threshold: number | null;
  severity: string | null; message: string; labels: Record<string, string>; classification: string; resolved: boolean; anomalous: boolean; incidentId: string | null; observedAt: string;
}
export interface ReleaseRef { releaseId: string; version: string; title: string; status: string; items: Array<{ workItemId: string; title: string; riskTier: string }> }
export interface IncidentDetail extends Incident {
  events: IncidentEvent[]; signals: Signal[];
  environment: { environmentId: string; name: string; kind: string; currentReleaseId: string | null; healthStatus: string; healthCheckedAt: string | null } | null;
  suspectedRelease: ReleaseRef | null; release: ReleaseRef | null; suspectedReleaseIsCurrent: boolean;
}
export interface MonitoringSummary {
  active: number; bySeverity: Record<string, number>; byStatus: Record<string, number>; resolvedLast30d: number; mttrMinutes: number | null; bugsFiled: number; rollbackSuggested: number;
  environments: Array<{ environmentId: string; projectId: string; name: string; kind: string; healthStatus: string; healthCheckedAt: string | null; monitored: boolean; currentReleaseId: string | null; activeIncidents: number }>;
}
export interface Page<T> { items: T[]; nextCursor: string | null }

const SEV_TONE: Record<Severity, Tone> = { sev1: 'bad', sev2: 'bad', sev3: 'warn', sev4: 'muted' };
export const severityTone = (s: string): Tone => SEV_TONE[s as Severity] ?? 'muted';
const STATUS_TONE: Record<IncidentStatus, Tone> = { open: 'bad', acknowledged: 'warn', mitigated: 'info', resolved: 'ok' };
export const incidentTone = (s: string): Tone => STATUS_TONE[s as IncidentStatus] ?? 'muted';
const HEALTH_TONE: Record<string, Tone> = { healthy: 'ok', degraded: 'warn', down: 'bad', unknown: 'muted' };
export const healthTone = (s: string): Tone => HEALTH_TONE[s] ?? 'muted';
export const actionTone = (a: string): Tone => (a === 'rollback' ? 'bad' : a === 'hotfix' ? 'warn' : 'info');

export interface IncidentActions { acknowledge: boolean; mitigate: boolean; resolve: boolean; createBug: boolean; analyze: boolean; rollback: boolean }
/** Which buttons a user sees (the platform enforces the same rules: member+ writes, approver/lead/admin roll back). */
export function incidentActions(i: Pick<Incident, 'status' | 'bugWorkItemId' | 'rca' | 'environmentId'>, who: Principal | null | undefined): IncidentActions {
  const write = can(who, 'work.write');
  const live = i.status !== 'resolved';
  return {
    acknowledge: write && i.status === 'open',
    mitigate: write && (i.status === 'open' || i.status === 'acknowledged'),
    resolve: write && live,
    createBug: write && !i.bugWorkItemId,
    analyze: write && live,
    rollback: can(who, 'releases.approve') && live && !!i.rca?.suspectedReleaseId && !!i.environmentId,
  };
}

/** `5 min`, `3.5 h`, `2 d` between two timestamps (or until now). */
export function since(fromIso: string, toIso?: string | null, now = Date.now()): string {
  const ms = Math.max(0, (toIso ? new Date(toIso).getTime() : now) - new Date(fromIso).getTime());
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  if (ms < 86_400_000) return `${Math.round(ms / 360_000) / 10} h`;
  return `${Math.round(ms / 8_640_000) / 10} d`;
}
