/**
 * Client of msn.ai.v1.IntelligenceService for the platform's AI proposals (Python intelligence service):
 *   - AnalyzeIncident  — Monitoring Agent root-cause hypotheses on top of the deterministic RCA (monitoring/rca.ts);
 *   - DecomposeBacklog — Product Agent decomposition of an epic / feature into proposed children (backlog).
 * Both run as agent runs of their role on the AI side (persona + memory, budget, `agent_run` evidence) and return a
 * proposal only: nothing here acts on it. Callers treat every failure as "no AI proposal" (best effort).
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { LOADER_OPTIONS, serviceCtor, unary } from '../grpc/proto.js';

export interface AiScope { tenantId: string; projectId: string; principal: string }
export type DecidedBy = 'model' | 'rule';

export interface IncidentAnalysisInput {
  scope: AiScope; incidentId: string; title: string; severity: string; classification: string; environment?: string; suspectedRelease?: string; firstSeenAt?: string;
  signals: Array<{ name: string; kind?: string; source?: string; message?: string; observedAt?: string; value?: number | null; severity?: string | null; labels?: Record<string, string> }>;
  changes: Array<{ ref: string; workItemId?: string; title?: string; riskTier?: string; headCommit?: string | null; files?: string[]; diffSummary?: string }>;
  deterministic: {
    suspectedCause: string; confidence: number; recommendedAction: string; suspectedReleaseId?: string | null; suspectedDeploymentId?: string | null;
    suspectedWorkItemIds: string[]; evidence: Array<{ kind: string; ref: string | null; summary: string }>;
  } | null;
}
export interface IncidentHypothesis { id: string; statement: string; confidence: number; evidenceRefs: string[]; suspectedWorkItemId: string | null; suspectedChangeRef: string | null; category: string }
export interface IncidentAnalysisResult { hypotheses: IncidentHypothesis[]; recommendedAction: 'rollback' | 'hotfix' | 'investigate'; decidedBy: DecidedBy; agentRunId: string; summary: string; notes: string[] }

export interface DecomposeInput {
  scope: AiScope; workItemId: string; kind: 'epic' | 'feature'; title: string; description: string; attachmentTexts: string[];
  childKind?: 'feature' | 'story'; maxItems?: number; existingChildren: string[];
}
export interface BacklogProposalItem {
  ref: string; kind: 'feature' | 'story'; title: string; description: string; priority: 'must' | 'should' | 'could' | 'wont'; valueScore: number;
  acceptanceCriteria: string[]; dependsOn: string[]; rationale: string;
}
export interface DecomposeResult { items: BacklogProposalItem[]; decidedBy: DecidedBy; agentRunId: string; notes: string[] }

export interface IntelligenceAi {
  analyzeIncident(i: IncidentAnalysisInput): Promise<IncidentAnalysisResult>;
  decomposeBacklog(i: DecomposeInput): Promise<DecomposeResult>;
  close?(): void;
}

const ACTIONS = new Set(['rollback', 'hotfix', 'investigate']);
const PRIORITIES = new Set(['must', 'should', 'could', 'wont']);
const decided = (v: unknown): DecidedBy => (v === 'DECIDED_BY_MODEL' || v === 2 ? 'model' : 'rule');
const clamp01 = (n: unknown) => Math.max(0, Math.min(1, Number(n) || 0));

interface RawAnalysis { hypotheses?: Array<{ id: string; statement: string; confidence: number; evidenceRefs?: string[]; suspectedWorkItemId?: string; suspectedChangeRef?: string; category?: string }>; recommendedAction?: string; decidedBy?: string | number; agentRunId?: string; summary?: string; notes?: string[] }
interface RawDecomposition { items?: Array<{ ref: string; kind: string; title: string; description?: string; priority?: string; valueScore?: number; acceptanceCriteria?: string[]; dependsOn?: string[]; rationale?: string }>; decidedBy?: string | number; agentRunId?: string; notes?: string[] }

export function fromProtoAnalysis(r: RawAnalysis): IncidentAnalysisResult {
  return {
    hypotheses: (r.hypotheses ?? []).slice(0, 10).map((h) => ({ id: h.id, statement: String(h.statement ?? '').slice(0, 1000), confidence: clamp01(h.confidence), evidenceRefs: (h.evidenceRefs ?? []).slice(0, 20),
      suspectedWorkItemId: h.suspectedWorkItemId || null, suspectedChangeRef: h.suspectedChangeRef || null, category: h.category || 'unknown' })),
    recommendedAction: (ACTIONS.has(String(r.recommendedAction)) ? r.recommendedAction : 'investigate') as IncidentAnalysisResult['recommendedAction'],
    decidedBy: decided(r.decidedBy), agentRunId: r.agentRunId ?? '', summary: String(r.summary ?? '').slice(0, 1000), notes: (r.notes ?? []).slice(0, 20),
  };
}
export function fromProtoDecomposition(r: RawDecomposition, childKind: 'feature' | 'story'): DecomposeResult {
  return {
    items: (r.items ?? []).slice(0, 50).map((p) => ({
      ref: p.ref, kind: (p.kind === 'feature' || p.kind === 'story' ? p.kind : childKind), title: String(p.title ?? '').slice(0, 500), description: String(p.description ?? '').slice(0, 19_000),
      priority: (PRIORITIES.has(String(p.priority)) ? p.priority : 'should') as BacklogProposalItem['priority'], valueScore: clamp01(p.valueScore),
      acceptanceCriteria: (p.acceptanceCriteria ?? []).slice(0, 10), dependsOn: p.dependsOn ?? [], rationale: String(p.rationale ?? '').slice(0, 1000),
    })),
    decidedBy: decided(r.decidedBy), agentRunId: r.agentRunId ?? '', notes: (r.notes ?? []).slice(0, 30),
  };
}

export class GrpcIntelligenceClient implements IntelligenceAi {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlines: { monitoringMs: number; backlogMs: number } = { monitoringMs: 60_000, backlogMs: 120_000 }, credentials = grpc.credentials.createInsecure()) {
    const files = ['msn/common/v1/common.proto', 'msn/ai/v1/ai.proto'];
    for (const f of files) if (!existsSync(resolve(protoDir, f))) throw new Error(`proto file ${f} not found under ${protoDir} (set MSN_PROTO_DIR)`);
    const def = protoLoader.loadSync(files, { ...LOADER_OPTIONS, includeDirs: [protoDir] });
    const Ctor = serviceCtor(grpc.loadPackageDefinition(def), 'msn.ai.v1.IntelligenceService');
    this.client = new Ctor(addr, credentials);
  }
  private scope(s: AiScope, role: string) { return { tenantId: s.tenantId, projectId: s.projectId, principal: s.principal, role }; }
  async analyzeIncident(i: IncidentAnalysisInput): Promise<IncidentAnalysisResult> {
    const d = i.deterministic;
    const r = await unary<object, RawAnalysis>(this.client, 'AnalyzeIncident', {
      scope: this.scope(i.scope, 'AGENT_ROLE_MONITORING'), incidentId: i.incidentId, title: i.title, severity: i.severity, classification: i.classification,
      environment: i.environment ?? '', suspectedRelease: i.suspectedRelease ?? '', firstSeenAt: i.firstSeenAt ?? '',
      signals: i.signals.slice(0, 50).map((s) => ({ name: s.name, kind: s.kind ?? '', source: s.source ?? '', message: (s.message ?? '').slice(0, 2000), observedAt: s.observedAt ?? '', value: s.value ?? 0, severity: s.severity ?? '', labels: s.labels ?? {} })),
      changes: i.changes.slice(0, 30).map((c) => ({ ref: c.ref, workItemId: c.workItemId ?? '', title: c.title ?? '', riskTier: c.riskTier ?? '', headCommit: c.headCommit ?? '', files: (c.files ?? []).slice(0, 100), diffSummary: (c.diffSummary ?? '').slice(0, 4000) })),
      ...(d ? { deterministic: { suspectedCause: d.suspectedCause, confidence: d.confidence, recommendedAction: d.recommendedAction, suspectedReleaseId: d.suspectedReleaseId ?? '', suspectedDeploymentId: d.suspectedDeploymentId ?? '',
        suspectedWorkItemIds: d.suspectedWorkItemIds, evidence: d.evidence.map((e) => ({ kind: e.kind, ref: e.ref ?? '', summary: e.summary })) } } : {}),
    }, this.deadlines.monitoringMs);
    return fromProtoAnalysis(r);
  }
  async decomposeBacklog(i: DecomposeInput): Promise<DecomposeResult> {
    const childKind = i.childKind ?? (i.kind === 'epic' ? 'feature' : 'story');
    const r = await unary<object, RawDecomposition>(this.client, 'DecomposeBacklog', {
      scope: this.scope(i.scope, 'AGENT_ROLE_PRODUCT'), workItemId: i.workItemId, kind: i.kind, title: i.title, description: i.description,
      attachmentTexts: i.attachmentTexts, childKind, maxItems: i.maxItems ?? 0, existingChildren: i.existingChildren,
    }, this.deadlines.backlogMs);
    return fromProtoDecomposition(r, childKind);
  }
  close() { this.client.close(); }
}

/** Test double: scripted results, records calls. */
export class FakeIntelligenceAi implements IntelligenceAi {
  calls: Array<{ method: string; input: unknown }> = [];
  failWith?: Error;
  analysis: IncidentAnalysisResult = { hypotheses: [], recommendedAction: 'investigate', decidedBy: 'rule', agentRunId: 'ar_fake', summary: '', notes: [] };
  decomposition?: DecomposeResult;
  async analyzeIncident(i: IncidentAnalysisInput) {
    this.calls.push({ method: 'AnalyzeIncident', input: i });
    if (this.failWith) throw this.failWith;
    return structuredClone(this.analysis);
  }
  async decomposeBacklog(i: DecomposeInput) {
    this.calls.push({ method: 'DecomposeBacklog', input: i });
    if (this.failWith) throw this.failWith;
    if (this.decomposition) return structuredClone(this.decomposition);
    const kind = i.childKind ?? (i.kind === 'epic' ? 'feature' : 'story');
    const lines = i.description.split('\n').map((l) => /^\s*[-*]\s+(.+)$/.exec(l)?.[1]).filter((x): x is string => !!x);
    return {
      items: lines.map((t, n) => ({ ref: `P-${n + 1}`, kind, title: t, description: '', priority: 'should' as const, valueScore: 0.6, acceptanceCriteria: [`Given ${t}, when used, then it works`], dependsOn: n ? [`P-${n}`] : [], rationale: 'fake' })),
      decidedBy: 'rule' as const, agentRunId: 'ar_fake', notes: [],
    };
  }
}
