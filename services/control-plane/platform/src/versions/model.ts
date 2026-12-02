/**
 * Artifact versioning (migration 0059) — pure functions, no I/O.
 *  - Design outputs of the harness (`design-note@1`, `ui-spec@1`, `data-model@1`, carried by `harness_completion`
 *    evidence) are versioned per design key `<workItemId>:<schema>`: identical canonical content maps to the existing
 *    version, new content becomes version N+1 that supersedes N.
 *  - A release baseline (`release-baseline@1`) is the immutable snapshot of the spec, architecture, design and release
 *    versions in force when a release went out, hashed over its canonical JSON.
 */
import { canonicalJson, sha256 } from '../common/util.js';
import { DESIGN_SCHEMAS } from '../traceability/projection.js';

export type DesignSchema = 'design-note@1' | 'ui-spec@1' | 'data-model@1';
export const isDesignSchema = (s: string): s is DesignSchema => Object.prototype.hasOwnProperty.call(DESIGN_SCHEMAS, s);

/** Design evidence not yet mapped to a version (harness_completion evidence of a task). */
export interface DesignCandidate { evidenceId: string; projectId: string | null; taskId: string; workItemId: string; summary: string; createdAt: string }

export interface DesignContent { schema: DesignSchema; contentHash: string; truncated: boolean }

export interface DesignVersionRecord {
  designKey: string; version: number; schema: DesignSchema; projectId: string | null; workItemId: string; taskId: string; evidenceId: string;
  contentHash: string; truncated: boolean; supersedesVersion: number | null; createdAt: string;
}

export const designKey = (workItemId: string, schema: DesignSchema) => `${workItemId}:${schema}`;

/**
 * Canonical content of a design output. The harness stores the completion data as JSON in the evidence summary
 * (truncated at 2000 chars): parseable → hash of the canonical `design_artifact` (key order / whitespace independent);
 * truncated → hash of the summary text, flagged `truncated` so a reader knows the hash covers a prefix only.
 */
export function designContent(summary: string): DesignContent | null {
  try {
    const d = JSON.parse(summary) as Record<string, unknown>;
    const schema = typeof d.output_schema === 'string' ? d.output_schema : '';
    if (!isDesignSchema(schema)) return null;
    return { schema, contentHash: sha256(canonicalJson({ schema, artifact: d.design_artifact ?? null })), truncated: false };
  } catch {
    const schema = /"output_schema"\s*:\s*"([a-z-]+@\d+)"/.exec(summary)?.[1] ?? '';
    if (!isDesignSchema(schema)) return null;
    return { schema, contentHash: sha256(`${schema}\n${summary}`), truncated: true };
  }
}

/** What recording a design candidate does given the existing versions of its key (ascending or not). */
export type DesignPlan =
  | { kind: 'existing'; version: number }
  | { kind: 'new'; version: number; supersedesVersion: number | null };

export function planDesignVersion(existing: ReadonlyArray<Pick<DesignVersionRecord, 'version' | 'contentHash'>>, contentHash: string): DesignPlan {
  const same = existing.find((v) => v.contentHash === contentHash);
  if (same) return { kind: 'existing', version: same.version };
  const latest = existing.reduce((m, v) => Math.max(m, v.version), 0);
  return { kind: 'new', version: latest + 1, supersedesVersion: latest > 0 ? latest : null };
}

/** Current (highest) version per design key. */
export function currentDesigns(all: readonly DesignVersionRecord[]): DesignVersionRecord[] {
  const by = new Map<string, DesignVersionRecord>();
  for (const v of all) { const c = by.get(v.designKey); if (!c || v.version > c.version) by.set(v.designKey, v); }
  return [...by.values()].sort((a, b) => a.designKey.localeCompare(b.designKey));
}

/** Versions of one key with their supersedes chain resolved (newest first). */
export function designHistory(all: readonly DesignVersionRecord[]): Array<{ designKey: string; schema: DesignSchema; workItemId: string; current: number; versions: DesignVersionRecord[] }> {
  const by = new Map<string, DesignVersionRecord[]>();
  for (const v of all) by.set(v.designKey, [...(by.get(v.designKey) ?? []), v]);
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, vs]) => {
    const versions = [...vs].sort((a, b) => b.version - a.version);
    return { designKey: key, schema: versions[0]!.schema, workItemId: versions[0]!.workItemId, current: versions[0]!.version, versions };
  });
}

// ------------------------------------------------------------------ release baseline
export interface BaselineFacts {
  release: { releaseId: string; projectId: string; version: string; revision: number; status: string; maxTier: string; artifacts: Array<{ name: string; digest: string }>; releasedAt: string | null };
  items: Array<{ workItemId: string; title: string; riskTier: string }>;
  /** Spec versions of the items: approved platform spec versions, or the latest projected requirements version (traceability). */
  specs: Array<{ workItemId: string; specId: string; version: number; status: string; contentHash: string | null; source: 'platform_spec' | 'spec_requirements' }>;
  architecture: Array<{ documentId: string; title: string; version: number; contentHash: string; status: string }>;
  designs: DesignVersionRecord[];
}

export interface ReleaseBaselineSnapshot {
  schema: 'release-baseline@1';
  release: BaselineFacts['release'];
  workItems: Array<{
    workItemId: string; title: string; riskTier: string;
    spec: { specId: string; version: number; status: string; contentHash: string | null; source: string } | null;
    designs: Array<{ designKey: string; schema: DesignSchema; version: number; contentHash: string; evidenceId: string; truncated: boolean }>;
  }>;
  architecture: BaselineFacts['architecture'];
  /** What the baseline could not pin (no spec version for a work item, no architecture document in force …). */
  gaps: string[];
}

const SPEC_RANK: Record<string, number> = { approved: 3, superseded: 2, in_review: 1, proposed: 1, draft: 0, rejected: -1 };

export function buildBaseline(f: BaselineFacts): { snapshot: ReleaseBaselineSnapshot; snapshotHash: string } {
  const designs = currentDesigns(f.designs);
  const gaps: string[] = [];
  const workItems = [...f.items].sort((a, b) => a.workItemId.localeCompare(b.workItemId)).map((wi) => {
    // the approved spec version wins; otherwise the newest version of the best status
    const spec = f.specs.filter((s) => s.workItemId === wi.workItemId)
      .sort((a, b) => (SPEC_RANK[b.status] ?? 0) - (SPEC_RANK[a.status] ?? 0) || b.version - a.version)[0] ?? null;
    if (!spec) gaps.push(`work item ${wi.workItemId} has no spec version`);
    else if (spec.status !== 'approved') gaps.push(`work item ${wi.workItemId}: spec ${spec.specId} v${spec.version} is ${spec.status}, not approved`);
    return {
      workItemId: wi.workItemId, title: wi.title, riskTier: wi.riskTier,
      spec: spec ? { specId: spec.specId, version: spec.version, status: spec.status, contentHash: spec.contentHash, source: spec.source } : null,
      designs: designs.filter((d) => d.workItemId === wi.workItemId)
        .map((d) => ({ designKey: d.designKey, schema: d.schema, version: d.version, contentHash: d.contentHash, evidenceId: d.evidenceId, truncated: d.truncated })),
    };
  });
  const architecture = [...f.architecture].sort((a, b) => a.documentId.localeCompare(b.documentId));
  if (!architecture.length) gaps.push(`project ${f.release.projectId} has no architecture document version in force`);
  const release = { ...f.release, artifacts: [...f.release.artifacts].sort((a, b) => a.name.localeCompare(b.name)) };
  const snapshot: ReleaseBaselineSnapshot = { schema: 'release-baseline@1', release, workItems, architecture, gaps };
  return { snapshot, snapshotHash: sha256(canonicalJson(snapshot)) };
}

export interface ReleaseBaselineRecord {
  baselineId: string; releaseId: string; projectId: string; releaseVersion: string; releaseRevision: number; deploymentId: string | null;
  snapshot: ReleaseBaselineSnapshot; snapshotHash: string; capturedBy: string; capturedAt: string;
}

/** Integrity check of a stored baseline: the snapshot still hashes to the recorded hash. */
export const verifyBaseline = (b: Pick<ReleaseBaselineRecord, 'snapshot' | 'snapshotHash'>) => sha256(canonicalJson(b.snapshot)) === b.snapshotHash;
