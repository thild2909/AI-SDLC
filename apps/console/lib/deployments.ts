/**
 * Deployments view logic (pure, server- and client-safe): tones, RBAC-aware actions, promotion targets, form parsing,
 * timelines, evidence grouping. Data comes from the platform `deployments.*` tRPC router; nothing here invents numbers.
 */
import { can } from './permissions';
import type { RouterInputs, RouterOutputs } from './trpc/types';
import type { Tone } from './status';

export type Board = RouterOutputs['deployments']['board'];
export type BoardEnv = Board['environments'][number];
export type ReleaseRow = RouterOutputs['deployments']['releases']['list']['items'][number];
export type ReleaseDetail = RouterOutputs['deployments']['releases']['get'];
export type DeploymentRow = RouterOutputs['deployments']['deployments']['list']['items'][number];
export type DeploymentDetail = RouterOutputs['deployments']['deployments']['get'];
export type EnvironmentView = RouterOutputs['deployments']['environments']['get'];
export type EnvironmentRow = RouterOutputs['deployments']['environments']['list']['items'][number];
export type Candidate = RouterOutputs['deployments']['candidates'][number];
export type TargetSchema = RouterOutputs['deployments']['targetSchemas'][number];
export type LogLine = RouterOutputs['deployments']['deployments']['logs']['lines'][number];
export type CreateEnvironmentInput = RouterInputs['deployments']['environments']['create'];
export type Protection = NonNullable<CreateEnvironmentInput['protection']>;
export type CostConfig = NonNullable<CreateEnvironmentInput['cost']>;
export type CostPolicy = RouterOutputs['deployments']['costPolicy']['get'];
export type CostGuardrail = NonNullable<ReleaseDetail['approvals'][number]['cost']>;

export const RELEASE_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'deploying', 'verifying', 'released', 'failed', 'rolled_back', 'cancelled'] as const;
export const ENV_KINDS = ['development', 'staging', 'production', 'custom'] as const;
export const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
export const INSTANCE_SIZES = ['xs', 's', 'm', 'l', 'xl', '2xl'] as const;

const TONES: Record<string, Tone> = {
  // release
  draft: 'muted', pending_approval: 'warn', approved: 'info', rejected: 'bad', deploying: 'info', verifying: 'info', released: 'ok', failed: 'bad', rolled_back: 'bad', cancelled: 'muted',
  // deployment / rollback
  pending: 'muted', awaiting_approval: 'warn', running: 'info', succeeded: 'ok',
  // health
  healthy: 'ok', degraded: 'warn', down: 'bad', unknown: 'warn',
  // release item state
  included: 'muted', releasing: 'info',
};
/** Tone of a deployments status. Unknown values are `warn`, never success (not_run ≠ passed). */
export const deployTone = (s: string | null | undefined): Tone => (s ? TONES[s] ?? 'warn' : 'muted');

export const IN_FLIGHT = new Set(['pending_approval', 'approved', 'deploying', 'verifying']);
export const isInFlight = (status: string) => IN_FLIGHT.has(status);
const SUBMITTABLE = new Set(['draft', 'released', 'failed', 'rolled_back', 'rejected']);

type Roles = readonly string[];
/** Mirrors the platform RBAC: platform-admin ⊃ all; admin ⇒ lead, approver, member; lead ⇒ member. */
// RBAC hints from the shared matrix (lib/permissions; same implication rules as the platform).
export const canWriteRelease = (roles: Roles) => can({ roles }, 'releases.write');
export const canManageEnvironments = (roles: Roles) => can({ roles }, 'environments.manage');
export const canApproveRelease = (roles: Roles) => can({ roles }, 'releases.approve');

export interface ReleaseActions { edit: boolean; submit: boolean; cancel: boolean; decide: boolean; rollback: boolean; reasons: string[] }
/** Which buttons a user sees for a release (the platform re-checks every one of them). */
export function releaseActions(r: { status: string; runningOn: readonly unknown[]; approvals: ReadonlyArray<{ decision: string | null; deploymentId: string }>; currentDeploymentId: string | null }, roles: Roles): ReleaseActions {
  const write = canWriteRelease(roles); const approve = canApproveRelease(roles);
  const pending = r.status === 'pending_approval' && r.approvals.some((a) => a.deploymentId === r.currentDeploymentId && a.decision === 'pending');
  const reasons: string[] = [];
  if (!write) reasons.push('Read-only: your role cannot change releases.');
  const rollback = approve && (r.status === 'deploying' || r.status === 'verifying' || (r.status === 'released' && r.runningOn.length > 0));
  return {
    edit: write && r.status === 'draft', submit: write && SUBMITTABLE.has(r.status), cancel: write && ['draft', 'rejected', 'pending_approval', 'approved'].includes(r.status),
    decide: approve && pending, rollback, reasons,
  };
}

export interface SubmitTarget { environmentId: string; name: string; kind: string; position: number; allowed: boolean; reason: string | null }
/** Environments in promotion order; an environment is a valid target only when the previous stage runs this release. */
export function submitTargets(envs: Array<{ environmentId: string; name: string; kind: string; position: number; archivedAt: string | null; currentReleaseId: string | null }>, releaseId: string): SubmitTarget[] {
  const active = envs.filter((e) => !e.archivedAt).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  return active.map((e) => {
    const prev = active.filter((p) => p.position < e.position && p.environmentId !== e.environmentId).sort((a, b) => b.position - a.position)[0];
    const allowed = !prev || prev.currentReleaseId === releaseId;
    return { environmentId: e.environmentId, name: e.name, kind: e.kind, position: e.position, allowed, reason: allowed ? null : `release it to ${prev!.name} first` };
  });
}

// ------------------------------------------------------------------ forms
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** `name sha256:<hex>` or `name@sha256:<hex>`, one per line; blank lines and `#` comments ignored. */
export function parseArtifacts(text: string): { artifacts: { name: string; digest: string }[]; errors: string[] } {
  const artifacts: { name: string; digest: string }[] = []; const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = /^(.+?)(?:@|\s+)(sha256:\S+)$/.exec(line);
    if (!m) { errors.push(`line ${i + 1}: expected "name sha256:<64 hex>"`); return; }
    const name = m[1]!.trim(); const digest = m[2]!.toLowerCase();
    if (!DIGEST.test(digest)) { errors.push(`line ${i + 1}: digest must be sha256:<64 hex>`); return; }
    if (artifacts.some((a) => a.name === name)) { errors.push(`line ${i + 1}: duplicate artifact ${name}`); return; }
    artifacts.push({ name, digest });
  });
  return { artifacts, errors };
}
export function parseJsonObject(text: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'must be a JSON object' };
    return { ok: true, value: v as Record<string, unknown> };
  } catch (e) { return { ok: false, error: `invalid JSON: ${(e as Error).message}` }; }
}
export function parseFreezeWindows(text: string): { ok: true; value: Protection['freezeWindows'] } | { ok: false; error: string } {
  if (!text.trim()) return { ok: true, value: [] };
  try {
    const v = JSON.parse(text) as unknown;
    if (!Array.isArray(v)) return { ok: false, error: 'freeze windows must be a JSON array' };
    return { ok: true, value: v as Protection['freezeWindows'] };
  } catch (e) { return { ok: false, error: `invalid JSON: ${(e as Error).message}` }; }
}
export const EXAMPLE_CONFIG: Record<string, Record<string, unknown>> = {
  'local-process': { command: ['node', 'scripts/deploy.mjs'], workdir: '.', timeoutSec: 600, healthUrl: 'http://localhost:3000/healthz', smoke: [{ name: 'home', url: 'http://localhost:3000/', expectStatus: 200 }], canary: { windowSec: 60, intervalSec: 5, minSuccessRatio: 0.95, maxP95Ms: 1000 }, undeployCommand: ['node', 'scripts/stop.mjs'] },
  noop: { outcome: 'succeed', logLines: 3 },
  docker: { image: 'ghcr.io/acme/api', containerName: 'api', ports: ['8080:80'], env: { LOG_LEVEL: 'info' }, envFileSecretRef: 'API_ENV', healthUrl: 'http://localhost:8080/healthz', dryRun: true },
  kubernetes: { namespace: 'shop', deployment: 'api', container: 'api', image: 'registry.example.com/shop/api', kubeconfigSecretRef: 'PROD_KUBECONFIG', context: 'prod-eu', replicas: 3, rolloutTimeoutSec: 600, rollbackStrategy: 'undo', dryRun: true },
  'aws-ecs': { region: 'eu-west-1', cluster: 'prod', service: 'api', container: 'api', image: '123456789012.dkr.ecr.eu-west-1.amazonaws.com/api', profileSecretRef: 'ECS_DEPLOYER', desiredCount: 2, rollbackStrategy: 'previous-revision', dryRun: true },
};
/** Drivers that execute a CLI on the orchestrator worker (credentials come from worker secret references). */
export const TOOL_DRIVERS: Record<string, string> = {
  docker: 'docker CLI on the worker; envFileSecretRef names a worker secret (MSN_DEPLOY_SECRET_<REF>) holding an env-file path.',
  kubernetes: 'kubectl on the worker; kubeconfigSecretRef names a worker secret (MSN_DEPLOY_SECRET_<REF>) holding the kubeconfig path — never paste a kubeconfig here.',
  'aws-ecs': 'AWS CLI v2 on the worker; profileSecretRef names a worker secret (MSN_DEPLOY_SECRET_<REF>) holding the AWS profile (which may assume a role) — never paste access keys here.',
};

/** Cost form fields (strings, as typed) → the platform's cost config; empty fields are omitted. */
export function parseCost(f: { estimatedMonthlyCost: string; currency: string; maxReplicas: string; instanceSize: string }): { ok: true; value: CostConfig } | { ok: false; error: string } {
  const value: CostConfig = {};
  if (f.estimatedMonthlyCost.trim()) {
    const n = Number(f.estimatedMonthlyCost);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'estimated monthly cost must be a number ≥ 0' };
    value.estimatedMonthlyCost = n;
  }
  if (f.currency.trim()) {
    if (!/^[A-Z]{3}$/.test(f.currency.trim())) return { ok: false, error: 'currency must be an ISO code such as USD' };
    value.currency = f.currency.trim();
  }
  if (f.maxReplicas.trim()) {
    const n = Number(f.maxReplicas);
    if (!Number.isInteger(n) || n < 0 || n > 1000) return { ok: false, error: 'max replicas must be an integer between 0 and 1000' };
    value.maxReplicas = n;
  }
  if (f.instanceSize) {
    if (!(INSTANCE_SIZES as readonly string[]).includes(f.instanceSize)) return { ok: false, error: 'unknown instance size' };
    value.instanceSize = f.instanceSize as CostConfig['instanceSize'];
  }
  return { ok: true, value };
}
export function costSummary(c: { estimatedMonthlyCost?: number; currency?: string; maxReplicas?: number; instanceSize?: string } | null | undefined): string | null {
  if (!c) return null;
  const parts: string[] = [];
  if (c.estimatedMonthlyCost !== undefined) parts.push(`~${c.estimatedMonthlyCost.toLocaleString('en-US')} ${c.currency ?? 'USD'}/month`);
  if (c.maxReplicas !== undefined) parts.push(`max ${c.maxReplicas} replica(s)`);
  if (c.instanceSize) parts.push(`size ${c.instanceSize}`);
  return parts.length ? parts.join(' · ') : null;
}

// ------------------------------------------------------------------ display
export function duration(start: string | null | undefined, end: string | null | undefined, now = Date.now()): string {
  if (!start) return '-';
  const ms = Math.max(0, (end ? Date.parse(end) : now) - Date.parse(start));
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60); const r = s % 60;
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export interface TimelineEntry { at: string; kind: 'deploy' | 'rollback' | 'approval'; label: string; status: string; deploymentId: string | null; detail: string | null }
/** Release history: runs (deploy/rollback), approval decisions — newest first. */
export function releaseTimeline(d: Pick<ReleaseDetail, 'deployments' | 'approvals'>): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const x of d.deployments) {
    out.push({ at: x.createdAt, kind: x.kind, label: `${x.kind === 'rollback' ? 'Rollback' : 'Deploy'} ${x.version} → ${x.environmentName}`, status: x.status, deploymentId: x.deploymentId, detail: x.error });
  }
  for (const a of d.approvals) for (const dec of a.decisions) out.push({ at: dec.decidedAt, kind: 'approval', label: `${dec.decision === 'approved' ? 'Approved' : 'Rejected'} by ${dec.approver} (${a.environmentName})`, status: dec.decision, deploymentId: a.deploymentId, detail: dec.rationale });
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

export const PRODUCTION_METHODS = new Set(['production_smoke', 'canary', 'telemetry']);
/** Evidence of a release: production proof first (G6), then readiness (G5) and supporting runs. */
export function groupEvidence<T extends { method: string; production: boolean; createdAt: string }>(items: T[]): { production: T[]; other: T[] } {
  const sorted = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { production: sorted.filter((e) => e.production || PRODUCTION_METHODS.has(e.method)), other: sorted.filter((e) => !(e.production || PRODUCTION_METHODS.has(e.method))) };
}

export function approvalProgress(a: { requiredApprovals: number; decisions: Array<{ decision: string }>; decision: string | null }): string {
  const ok = a.decisions.filter((d) => d.decision === 'approved').length;
  if (a.decision === 'rejected') return 'rejected';
  if (a.decision === 'expired') return 'expired';
  return `${ok} of ${a.requiredApprovals} approval${a.requiredApprovals === 1 ? '' : 's'}`;
}

export function protectionSummary(p: { requiredApprovers?: number; maxTier?: string; freezeWindows?: unknown[] }, kind: string): string {
  const parts = [`≥ ${Math.max(p.requiredApprovers ?? 0, kind === 'production' ? 2 : 0)} approver(s)${kind === 'production' ? ' (2-person rule)' : ''}`, `tiers ≤ ${p.maxTier ?? 'T4'}`];
  if (p.freezeWindows?.length) parts.push(`${p.freezeWindows.length} freeze window(s)`);
  return parts.join(' · ');
}

/** The log viewer polls while a run is in flight. */
export const logsActive = (status: string) => ['pending', 'awaiting_approval', 'running', 'verifying'].includes(status);
