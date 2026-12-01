/**
 * Code & Reviews view logic (pure; shared by server and client components, unit-tested): side-by-side pairing of
 * diff lines, inline thread anchors, list filters from the URL, finding ordering, security-check rows (missing ⇒
 * "not run", never "passed") and the AC × proof-level matrix cells.
 */
import type { RouterInputs, RouterOutputs } from './trpc/types';
import { first, firstOf, type SearchParams } from './params';

export type ReviewList = RouterOutputs['reviews']['list'];
export type ReviewListItem = ReviewList['items'][number];
export type ReviewDetail = RouterOutputs['reviews']['get'];
export type ReviewFile = ReviewDetail['files'][number];
export type ReviewHunk = ReviewFile['hunks'][number];
export type ReviewLine = ReviewHunk['lines'][number];
export type ReviewThread = ReviewDetail['threads'][number];
export type ReviewFinding = ReviewDetail['findings'][number];
export type ReviewTraceability = RouterOutputs['reviews']['traceability'];
export type ReviewSecurity = RouterOutputs['reviews']['security'];
export type ReviewListInput = RouterInputs['reviews']['list'];

export const REVIEW_STATUSES = ['active', 'open', 'changes_requested', 'approved', 'merged', 'closed'] as const;
export type ReviewStatusFilter = (typeof REVIEW_STATUSES)[number];
export const DETAIL_TABS = ['diff', 'findings', 'traceability', 'security', 'activity'] as const;
export type DetailTab = (typeof DETAIL_TABS)[number];
export const SECURITY_METHODS = ['secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync'] as const;
export const GATE_OF_METHOD: Readonly<Record<(typeof SECURITY_METHODS)[number], 'G4' | 'GD'>> = { secret_scan: 'G4', sca: 'G4', sast: 'G4', docs_links: 'GD', api_docs_sync: 'GD' };

/** URL search params → list query (status defaults to active; `mine=1` ⇒ needs my review). */
export function listFilters(sp: SearchParams): { status: ReviewStatusFilter; projectId?: string; needsMyReview: boolean; input: ReviewListInput } {
  const status = firstOf(sp.status, REVIEW_STATUSES) ?? 'active';
  const projectId = first(sp.project)?.trim() || undefined;
  const needsMyReview = first(sp.mine) === '1';
  return { status, ...(projectId ? { projectId } : {}), needsMyReview, input: { status, ...(projectId ? { projectId } : {}), ...(needsMyReview ? { needsMyReview: true } : {}) } };
}

export const detailTab = (sp: SearchParams): DetailTab => firstOf(sp.tab, DETAIL_TABS) ?? 'diff';
export const filePathOf = (f: { newPath: string | null; oldPath: string | null }) => f.newPath ?? f.oldPath ?? '';

export interface SideCell { kind: 'context' | 'add' | 'del'; line: number; text: string }
export interface SplitRow { left: SideCell | null; right: SideCell | null }

/**
 * Side-by-side rows of a hunk: context lines on both sides; a run of deletions is paired index-wise with the run of
 * additions that follows it (the classic split view); leftovers get an empty cell on the other side.
 */
export function splitRows(lines: readonly { kind: 'context' | 'add' | 'del'; text: string; oldLine: number | null; newLine: number | null }[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    if (l.kind === 'context') { rows.push({ left: { kind: 'context', line: l.oldLine ?? 0, text: l.text }, right: { kind: 'context', line: l.newLine ?? 0, text: l.text } }); i++; continue; }
    const dels: SideCell[] = []; const adds: SideCell[] = [];
    while (i < lines.length && lines[i]!.kind === 'del') { const d = lines[i++]!; dels.push({ kind: 'del', line: d.oldLine ?? 0, text: d.text }); }
    while (i < lines.length && lines[i]!.kind === 'add') { const a = lines[i++]!; adds.push({ kind: 'add', line: a.newLine ?? 0, text: a.text }); }
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
  }
  return rows;
}

export const anchorKey = (path: string, side: 'old' | 'new', line: number) => `${path}|${side}|${line}`;
/** Threads indexed by anchor (only threads of the shown revision are inline; others are listed under "outdated"). */
export function threadsByAnchor<T extends { filePath: string; side: 'old' | 'new'; line: number; revision: number }>(threads: readonly T[], revision: number): { inline: Map<string, T[]>; outdated: T[] } {
  const inline = new Map<string, T[]>(); const outdated: T[] = [];
  for (const t of threads) {
    if (t.revision !== revision) { outdated.push(t); continue; }
    const k = anchorKey(t.filePath, t.side, t.line);
    inline.set(k, [...(inline.get(k) ?? []), t]);
  }
  return { inline, outdated };
}

const SEV = ['critical', 'high', 'medium', 'low', 'info'] as const;
export const severityRank = (s: string) => { const i = SEV.indexOf(s as (typeof SEV)[number]); return i < 0 ? SEV.length : i; };
/** Open findings first, then by severity, then file/line. */
export function orderFindings<T extends { status: string; severity: string; filePath: string; line: number | null }>(fs: readonly T[]): T[] {
  return [...fs].sort((a, b) => Number(a.status !== 'open') - Number(b.status !== 'open') || severityRank(a.severity) - severityRank(b.severity)
    || a.filePath.localeCompare(b.filePath) || (a.line ?? 0) - (b.line ?? 0));
}
export function severityCounts(fs: readonly { severity: string; status: string }[]): Record<(typeof SEV)[number], number> {
  const out = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of fs) if (f.status === 'open' && f.severity in out) out[f.severity as keyof typeof out]++;
  return out;
}

/** One row per required method; a method without a recorded check is `not_run` (never shown as passed). */
export function securityRows<C extends { method: string; result: string }>(checks: readonly C[]): { method: (typeof SECURITY_METHODS)[number]; gate: 'G4' | 'GD'; result: string; check: C | null }[] {
  return SECURITY_METHODS.map((method) => {
    const c = checks.find((x) => x.method === method) ?? null;
    return { method, gate: GATE_OF_METHOD[method], result: c?.result ?? 'not_run', check: c };
  });
}

/** Matrix cell label: number of evidence items at that proof level (or "-"). */
export const matrixCell = (cells: Record<string, string[]>, level: string) => (cells[level]?.length ? String(cells[level]!.length) : '-');

export function approvalSummary(a: { state: string; approvers: string[]; missing: number; required: { approvals: number; twoPerson: boolean; humanApproverRole: boolean } }): string {
  if (a.state === 'approved') return `Approved by ${a.approvers.join(', ')}`;
  const rule = a.required.twoPerson ? '2 distinct human approvers (2-person rule)' : a.required.humanApproverRole ? '1 human approver' : '1 approval';
  if (a.state === 'changes_requested') return `Changes requested · needs ${rule}`;
  return `${a.approvers.length}/${a.required.approvals} approvals · needs ${rule}`;
}

/** `human:ann` → `ann`, `agent:reviewer` → `reviewer (agent)`. */
export function principalLabel(ref: string): string {
  const i = ref.indexOf(':');
  if (i < 0) return ref;
  const kind = ref.slice(0, i); const id = ref.slice(i + 1);
  return kind === 'agent' ? `${id} (agent)` : kind === 'github' ? `${id} (GitHub)` : kind === 'system' ? `${id} (system)` : id;
}

/**
 * Review state of a change set in plain words for the list: tone (ok / bad / wait), main text, and the rule that
 * still has to be met. Merged / closed come from the change set status; the rest from the approval record.
 */
export function reviewState(c: { status: string; approval: { state: string; approvers: string[]; required: { approvals: number; twoPerson: boolean; humanApproverRole: boolean } } }): { tone: 'ok' | 'bad' | 'wait'; text: string; detail: string | null } {
  const a = c.approval;
  const rule = a.required.twoPerson ? 'Two different people must approve' : a.required.humanApproverRole ? 'A person with the approver role must approve' : null;
  if (c.status === 'merged') return { tone: 'ok', text: 'Merged', detail: a.approvers.length ? `Approved by ${a.approvers.map(principalLabel).join(', ')}` : null };
  if (c.status === 'closed') return { tone: 'wait', text: 'Closed without merging', detail: null };
  if (a.state === 'approved' || c.status === 'approved') return { tone: 'ok', text: `Approved by ${a.approvers.map(principalLabel).join(', ') || 'reviewer'}`, detail: null };
  if (a.state === 'changes_requested' || c.status === 'changes_requested') return { tone: 'bad', text: 'Changes requested', detail: rule };
  const need = Math.max(a.required.approvals, 1);
  return { tone: 'wait', text: `${a.approvers.length} of ${need} approval${need === 1 ? '' : 's'}`, detail: rule };
}
