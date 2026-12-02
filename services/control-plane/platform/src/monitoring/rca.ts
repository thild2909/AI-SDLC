/**
 * Root-cause proposal (pure, deterministic): correlates an incident with the deployments to its environment in a time
 * window before the first signal, the work items + change sets of the suspected release and the incident's signals.
 * Output is a proposal for humans (confidence + recommended action), never an automatic rollback.
 */
import type { Classification, IncidentRecord, Rca, RcaEvidence, RecommendedAction, Severity } from './types.js';

export interface RcaDeployment {
  deploymentId: string; releaseId: string; version: string; kind: 'deploy' | 'rollback'; status: string;
  createdAt: string; startedAt: string | null; finishedAt: string | null; hasRollbackPlan: boolean;
}
export interface RcaReleaseItem { workItemId: string; title: string; riskTier: string }
export interface RcaRelease { releaseId: string; version: string; title: string; status: string; items: RcaReleaseItem[] }
export interface RcaChange { workItemId: string; changeSetId: string; title: string; headCommit: string | null; url: string | null; files: string[] }
export interface RcaSignal { name: string; message: string; labels: Record<string, string>; observedAt: string; releaseId: string | null }
export interface RcaEnvironment { environmentId: string; name: string; kind: string; currentReleaseId: string | null; currentDeploymentId: string | null }

export interface RcaInput {
  incident: Pick<IncidentRecord, 'firstSeenAt' | 'severity' | 'classification' | 'title'>;
  environment: RcaEnvironment | null;
  deployments: readonly RcaDeployment[];
  releases: Readonly<Record<string, RcaRelease>>;
  changes: readonly RcaChange[];
  signals: readonly RcaSignal[];
  windowHours: number;
  now: string;
}

const HOUR = 3_600_000;
/** Deployments that finished shortly AFTER the first signal still count (clock skew, slow verification). */
const SLACK_MS = 5 * 60_000;
const DEPLOYED: ReadonlySet<string> = new Set(['succeeded', 'verifying', 'running', 'rolled_back', 'failed']);
const TIER: Record<string, number> = { T0: 0, T1: 1, T2: 2, T3: 3, T4: 4 };

const deployedAt = (d: RcaDeployment) => d.finishedAt ?? d.startedAt ?? d.createdAt;
const ago = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round((ms / HOUR) * 10) / 10} h`);
const tokens = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4));

/** Ranks the release's work items: overlap of signal text with titles / changed file paths, then risk tier, then id. */
export function rankWorkItems(items: readonly RcaReleaseItem[], changes: readonly RcaChange[], signals: readonly RcaSignal[]): Array<RcaReleaseItem & { matches: number }> {
  const words = new Set<string>();
  for (const s of signals) for (const w of tokens(`${s.name} ${s.message} ${Object.values(s.labels).join(' ')}`)) words.add(w);
  return items.map((it) => {
    const own = tokens(`${it.title} ${changes.filter((c) => c.workItemId === it.workItemId).flatMap((c) => [c.title, ...c.files]).join(' ')}`);
    let matches = 0; for (const w of own) if (words.has(w)) matches++;
    return { ...it, matches };
  }).sort((a, b) => b.matches - a.matches || (TIER[b.riskTier] ?? 0) - (TIER[a.riskTier] ?? 0) || a.workItemId.localeCompare(b.workItemId));
}

export function recommendAction(p: { suspected: boolean; isCurrent: boolean; hasRollbackPlan: boolean; confidence: number; severity: Severity }): RecommendedAction {
  if (!p.suspected) return 'investigate';
  if (p.isCurrent && p.hasRollbackPlan && p.confidence >= 0.6 && (p.severity === 'sev1' || p.severity === 'sev2')) return 'rollback';
  return p.confidence >= 0.4 ? 'hotfix' : 'investigate';
}

export function proposeRca(input: RcaInput): Rca {
  const first = new Date(input.incident.firstSeenAt).getTime();
  const since = first - input.windowHours * HOUR;
  const env = input.environment;
  const evidence: RcaEvidence[] = [];
  const recentSignals = [...input.signals].sort((a, b) => b.observedAt.localeCompare(a.observedAt)).slice(0, 5);
  const candidates = input.deployments
    .filter((d) => d.kind === 'deploy' && DEPLOYED.has(d.status))
    .filter((d) => { const t = new Date(deployedAt(d)).getTime(); return t >= since && t <= first + SLACK_MS; })
    .sort((a, b) => deployedAt(b).localeCompare(deployedAt(a)) || b.deploymentId.localeCompare(a.deploymentId));
  // a release named by the signals themselves (release label / bound release) wins over plain recency
  const signalled = new Set(input.signals.map((s) => s.releaseId).filter((x): x is string => !!x));
  const suspect = candidates.find((d) => signalled.has(d.releaseId)) ?? candidates[0];
  const signalEvidence = recentSignals.map((s): RcaEvidence => ({ kind: 'signal', ref: s.name, summary: `${s.observedAt}: ${s.message || s.name}`.slice(0, 300) }));

  if (!suspect) {
    if (env) evidence.push({ kind: 'environment', ref: env.environmentId, summary: `${env.name} (${env.kind}) runs ${env.currentReleaseId ?? 'no tracked release'}` });
    const infra: Classification[] = ['saturation', 'availability'];
    return {
      suspectedCause: `No deployment to ${env?.name ?? 'the environment'} in the ${input.windowHours} h before the first signal: likely an infrastructure, dependency, data or load problem rather than a code change.`,
      evidence: [...evidence, ...signalEvidence], suspectedReleaseId: null, suspectedDeploymentId: null, suspectedWorkItemIds: [],
      confidence: infra.includes(input.incident.classification) ? 0.3 : 0.2, recommendedAction: 'investigate', method: 'deterministic', computedAt: input.now,
    };
  }

  const gap = Math.max(0, first - new Date(deployedAt(suspect)).getTime());
  const isCurrent = !!env && env.currentReleaseId === suspect.releaseId;
  const rel = input.releases[suspect.releaseId];
  let confidence = 0.35 + (gap <= HOUR ? 0.3 : gap <= 6 * HOUR ? 0.15 : 0.05);
  if (isCurrent) confidence += 0.1;
  if (signalled.has(suspect.releaseId)) confidence += 0.15;
  if (['error_rate', 'latency', 'availability'].includes(input.incident.classification)) confidence += 0.05;
  if (suspect.status === 'rolled_back') confidence -= 0.2;
  if (candidates.length > 1 && !signalled.has(suspect.releaseId)) confidence -= 0.05; // several recent deployments: less certain which one
  confidence = Math.round(Math.min(0.95, Math.max(0.05, confidence)) * 100) / 100;

  const ranked = rel ? rankWorkItems(rel.items, input.changes, input.signals) : [];
  const suspectedWorkItemIds = ranked.slice(0, 5).map((r) => r.workItemId);
  evidence.push({ kind: 'deployment', ref: suspect.deploymentId, summary: `${suspect.version} deployed to ${env?.name ?? suspect.deploymentId} ${ago(gap)} before the first signal (deployment ${suspect.status})` });
  if (rel) evidence.push({ kind: 'release', ref: rel.releaseId, summary: `release ${rel.version} "${rel.title}" (${rel.status}) with ${rel.items.length} work item(s)` });
  for (const r of ranked.slice(0, 5)) evidence.push({ kind: 'work_item', ref: r.workItemId, summary: `${r.title} (${r.riskTier}${r.matches ? `, ${r.matches} term(s) shared with the signals` : ''})` });
  for (const c of input.changes.filter((x) => suspectedWorkItemIds.includes(x.workItemId)).slice(0, 10)) {
    evidence.push({ kind: 'change', ref: c.changeSetId, summary: `${c.title}${c.headCommit ? ` @ ${c.headCommit.slice(0, 12)}` : ''}: ${c.files.slice(0, 8).join(', ')}${c.files.length > 8 ? ` (+${c.files.length - 8})` : ''}` });
  }
  for (const other of candidates.filter((d) => d.deploymentId !== suspect.deploymentId).slice(0, 3)) {
    evidence.push({ kind: 'deployment', ref: other.deploymentId, summary: `also deployed: ${other.version} ${ago(Math.max(0, first - new Date(deployedAt(other)).getTime()))} before the first signal` });
  }
  evidence.push(...signalEvidence);
  const recommendedAction = recommendAction({ suspected: true, isCurrent, hasRollbackPlan: suspect.hasRollbackPlan, confidence, severity: input.incident.severity });
  const cls = input.incident.classification.replace('_', ' ');
  return {
    suspectedCause: `Release ${suspect.version} was deployed to ${env?.name ?? 'the environment'} ${ago(gap)} before the first signal${rel ? ` (${rel.items.length} work item(s))` : ''}; the ${cls} anomaly is likely introduced by it${isCurrent ? ' and it is still running' : suspect.status === 'rolled_back' ? ' although it was already rolled back' : ''}.`,
    evidence, suspectedReleaseId: suspect.releaseId, suspectedDeploymentId: suspect.deploymentId, suspectedWorkItemIds, confidence, recommendedAction, method: 'deterministic', computedAt: input.now,
  };
}

/** Rollback is SUGGESTED (never automatic) for sev1 incidents whose suspected release is the one currently deployed. */
export function rollbackSuggested(severity: Severity, rca: Rca | null, env: Pick<RcaEnvironment, 'currentReleaseId'> | null): boolean {
  return severity === 'sev1' && !!rca?.suspectedReleaseId && !!env && env.currentReleaseId === rca.suspectedReleaseId;
}

/** Description of the incident's bug work item (summary, RCA, evidence, links). */
export function bugDescription(i: IncidentRecord, ctx: { environmentName: string | null; releaseVersion: string | null; consolePath: string }): string {
  const lines = [
    `Incident ${i.incidentId} (${i.severity}, ${i.classification}) detected by monitoring${ctx.environmentName ? ` on ${ctx.environmentName}` : ''}.`,
    '',
    `Summary: ${i.title}`,
    `First seen: ${i.firstSeenAt} · last seen: ${i.lastSeenAt} · signals: ${i.signalCount} · source: ${i.source}`,
    ...(ctx.releaseVersion ? [`Running release at detection: ${ctx.releaseVersion}`] : []),
    '',
  ];
  if (i.rca) {
    lines.push('Root cause analysis (deterministic proposal, verify before acting):', `- Suspected cause: ${i.rca.suspectedCause}`,
      `- Confidence: ${Math.round(i.rca.confidence * 100)}% · recommended action: ${i.rca.recommendedAction}`);
    if (i.rca.suspectedReleaseId) lines.push(`- Suspected release: ${i.rca.suspectedReleaseId}`);
    if (i.rca.suspectedWorkItemIds.length) lines.push(`- Suspected work items: ${i.rca.suspectedWorkItemIds.join(', ')}`);
    lines.push('', 'Evidence:', ...i.rca.evidence.slice(0, 15).map((e) => `- [${e.kind}${e.ref ? ` ${e.ref}` : ''}] ${e.summary}`));
  }
  lines.push('', `Incident: ${ctx.consolePath}`, '', 'Acceptance: the anomaly no longer reproduces on the affected environment and a regression check covers it.');
  return lines.join('\n').slice(0, 19_000);
}
