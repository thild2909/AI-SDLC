/**
 * Monitoring vocabulary (SDLC stage 8 — monitoring & maintenance of the DEPLOYED customer application):
 * signals (alerts, metric samples, error events ingested from Alertmanager / Sentry / generic JSON or recorded by the
 * health poller), incidents (deduplicated by fingerprint, classified, with a deterministic RCA proposal and a linked
 * bug work item) and the incident timeline. Decorator-free (consumed by REST, tRPC and the console).
 */
import { z } from 'zod';

export const Severity = z.enum(['sev1', 'sev2', 'sev3', 'sev4']);
export type Severity = z.infer<typeof Severity>;
export const Classification = z.enum(['availability', 'latency', 'error_rate', 'saturation', 'security', 'data']);
export type Classification = z.infer<typeof Classification>;
export const IncidentStatus = z.enum(['open', 'acknowledged', 'mitigated', 'resolved']);
export type IncidentStatus = z.infer<typeof IncidentStatus>;
export const SignalKind = z.enum(['metric', 'log', 'alert']);
export type SignalKind = z.infer<typeof SignalKind>;
export const SignalSource = z.enum(['alertmanager', 'sentry', 'generic', 'health_probe']);
export type SignalSource = z.infer<typeof SignalSource>;
export const RecommendedAction = z.enum(['rollback', 'hotfix', 'investigate']);
export type RecommendedAction = z.infer<typeof RecommendedAction>;
export const IncidentEventKind = z.enum(['opened', 'signal', 'status_changed', 'severity_changed', 'rca_proposed', 'bug_created', 'bug_failed', 'rollback_requested', 'note']);
export type IncidentEventKind = z.infer<typeof IncidentEventKind>;

const Id = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/, 'invalid id');
const Ref = z.string().trim().min(1).max(128);

/** Generic JSON signal (POST /v1/monitoring/ingest/signals). `project` / `environment` / `release` accept an id or a name / version. */
export const GenericSignal = z.object({
  project: Ref.optional(),
  environment: Ref,
  kind: SignalKind,
  name: z.string().trim().min(1).max(200),
  value: z.number().finite().optional(),
  threshold: z.number().finite().optional(),
  /** `gt` (default): anomalous when value > threshold; `lt`: when value < threshold (e.g. availability ratio). */
  comparison: z.enum(['gt', 'lt']).optional(),
  severity: Severity.optional(),
  classification: Classification.optional(),
  message: z.string().max(4000).default(''),
  labels: z.record(z.string().max(500)).default({}),
  release: Ref.optional(),
  resolved: z.boolean().default(false),
  observedAt: z.string().datetime({ offset: true }).optional(),
});
export type GenericSignal = z.infer<typeof GenericSignal>;
export const GenericSignalBatch = z.union([GenericSignal, z.array(GenericSignal).min(1).max(500), z.object({ signals: z.array(GenericSignal).min(1).max(500) })]);

/** A parsed, source-independent signal before it is bound to a project / environment. */
export interface NormalizedSignal {
  source: SignalSource; kind: SignalKind; name: string; value: number | null; threshold: number | null; comparison: 'gt' | 'lt';
  severity: Severity | null; classification: Classification | null; message: string; labels: Record<string, string>;
  projectRef: string | null; environmentRef: string | null; releaseRef: string | null; resolved: boolean; observedAt: string;
}

export interface RcaEvidence { kind: 'deployment' | 'release' | 'work_item' | 'change' | 'signal' | 'environment'; ref: string | null; summary: string }
export interface Rca {
  suspectedCause: string;
  evidence: RcaEvidence[];
  suspectedReleaseId: string | null;
  suspectedDeploymentId: string | null;
  suspectedWorkItemIds: string[];
  confidence: number;
  recommendedAction: RecommendedAction;
  method: 'deterministic';
  computedAt: string;
}

/**
 * Monitoring Agent proposal (AI service AnalyzeIncident, role `monitoring`) computed after the deterministic RCA: ranked
 * root-cause hypotheses with evidence refs. A proposal for humans only — it never triggers a rollback.
 */
export interface AiHypothesis { id: string; statement: string; confidence: number; evidenceRefs: string[]; suspectedWorkItemId: string | null; suspectedChangeRef: string | null; category: string }
export interface AiRca {
  hypotheses: AiHypothesis[];
  recommendedAction: RecommendedAction;
  /** `model`: the agent run produced it; `rule`: the AI service's rule twin (no model / model output rejected / budget). */
  decidedBy: 'model' | 'rule';
  agentRunId: string; summary: string; notes: string[];
  /** The deterministic RCA it was computed against (computedAt of `rca`). */
  basedOn: string | null;
  computedAt: string;
}

export interface SignalRecord {
  signalId: string; tenantId: string; projectId: string; environmentId: string | null; releaseId: string | null; deploymentId: string | null;
  source: SignalSource; kind: SignalKind; name: string; value: number | null; threshold: number | null; severity: Severity | null; message: string;
  labels: Record<string, string>; classification: Classification; fingerprint: string; resolved: boolean; anomalous: boolean; incidentId: string | null;
  observedAt: string; createdAt: string;
}

export interface IncidentRecord {
  incidentId: string; tenantId: string; projectId: string; environmentId: string | null; releaseId: string | null; deploymentId: string | null;
  fingerprint: string; title: string; status: IncidentStatus; severity: Severity; classification: Classification; source: SignalSource;
  signalCount: number; firstSeenAt: string; lastSeenAt: string;
  acknowledgedAt: string | null; acknowledgedBy: string | null; mitigatedAt: string | null; resolvedAt: string | null; resolvedBy: string | null; resolution: string | null;
  rca: Rca | null; rollbackSuggested: boolean; bugWorkItemId: string | null; revision: number; createdAt: string; updatedAt: string;
  /** AI root-cause hypotheses (migration 0041); written only by MonitoringStore.setAiRca, never by updateIncident. */
  aiRca?: AiRca | null;
}

export interface IncidentEventRecord { eventId: string; tenantId: string; incidentId: string; at: string; kind: IncidentEventKind; actor: string; summary: string; detail: Record<string, unknown> }

export interface IngestTokenRecord {
  tokenId: string; tenantId: string; projectId: string; environmentId: string | null; name: string; tokenHash: string; tokenPrefix: string;
  createdBy: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null;
}

// ------------------------------------------------------------------ API inputs
export const ListIncidentsQuery = z.object({
  projectId: Id.optional(), environmentId: Id.optional(), status: IncidentStatus.optional(), severity: Severity.optional(),
  /** `active` = every status except resolved. */
  active: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional(),
  cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type ListIncidentsQuery = z.infer<typeof ListIncidentsQuery>;
export const ListSignalsQuery = z.object({
  projectId: Id.optional(), environmentId: Id.optional(), incidentId: Id.optional(), limit: z.coerce.number().int().min(1).max(500).optional(),
});
export type ListSignalsQuery = z.infer<typeof ListSignalsQuery>;
export const IncidentActionInput = z.object({ id: Id, note: z.string().trim().max(2000).optional() });
export const ResolveIncidentInput = z.object({ id: Id, resolution: z.string().trim().min(1).max(2000) });
export const RollbackIncidentInput = z.object({ id: Id, reason: z.string().trim().min(1).max(2000) });
export const CreateIngestTokenInput = z.object({ projectId: Id, environmentId: Id.optional(), name: z.string().trim().min(1).max(100) });
export const SummaryQuery = z.object({ projectId: Id.optional() });
