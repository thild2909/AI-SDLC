/** Inbox triage logic (pure; unit-tested in test/inbox.test.ts). */
export const INBOX_KINDS = ['question', 'approval', 'escalation'] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];
export const INBOX_STATUSES = ['open', 'decided', 'expired', 'cancelled'] as const;
export type InboxStatus = (typeof INBOX_STATUSES)[number];

export const KIND_LABEL: Record<InboxKind, string> = { question: 'Question', approval: 'Approval', escalation: 'Escalation' };
export const KIND_PLURAL: Record<InboxKind, string> = { question: 'Questions', approval: 'Approvals', escalation: 'Escalations' };
export const STATUS_LABEL: Record<InboxStatus, string> = { open: 'Waiting', decided: 'Decided', expired: 'Expired', cancelled: 'Cancelled' };

interface Orderable { inboxItemId: string; status: string; slaDueAt: string; createdAt: string; escalationLevel: number }

/**
 * Queue order. Open items: escalated first, then by deadline (overdue = earliest deadline = first).
 * Closed items: most recent first.
 */
export function orderInbox<T extends Orderable>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const ao = a.status === 'open'; const bo = b.status === 'open';
    if (ao !== bo) return ao ? -1 : 1;
    if (ao) return b.escalationLevel - a.escalationLevel || a.slaDueAt.localeCompare(b.slaDueAt) || a.inboxItemId.localeCompare(b.inboxItemId);
    return b.createdAt.localeCompare(a.createdAt) || a.inboxItemId.localeCompare(b.inboxItemId);
  });
}

export interface InboxCounts { total: number; overdue: number; byKind: Record<InboxKind, number> }
/** Counts of open items (overdue = deadline passed at `now`). */
export function inboxCounts(items: ReadonlyArray<{ kind: string; status: string; slaDueAt: string }>, now: Date = new Date()): InboxCounts {
  const byKind: Record<InboxKind, number> = { question: 0, approval: 0, escalation: 0 };
  let total = 0; let overdue = 0;
  for (const i of items) {
    if (i.status !== 'open') continue;
    total += 1;
    if (i.kind in byKind) byKind[i.kind as InboxKind] += 1;
    if (new Date(i.slaDueAt).getTime() <= now.getTime()) overdue += 1;
  }
  return { total, overdue, byKind };
}

/** Item to show in the detail pane: the requested one if it is in the list, otherwise the first in queue order. */
export function pickSelected<T extends { inboxItemId: string }>(ordered: readonly T[], requested: string | null | undefined): T | null {
  return (requested ? ordered.find((i) => i.inboxItemId === requested) : undefined) ?? ordered[0] ?? null;
}
