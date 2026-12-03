/**
 * Workspace conversation history (left panel of /workspace): search and date grouping over the browser's stored
 * conversations (components/workspace/store.ts). Pure, so it is unit-tested without a DOM.
 */

/** The fields of a stored conversation the history needs. */
export interface HistoryThread {
  id: string;
  title: string;
  updatedAt: number;
  projectId?: string | undefined;
  messages: { role: 'user' | 'assistant'; text: string; streaming?: boolean | undefined; variant?: 'note' | undefined }[];
}

export interface HistoryItem {
  id: string;
  title: string;
  updatedAt: number;
  projectId?: string | undefined;
  streaming: boolean;
  /** Search hit inside the messages (not the title): a short excerpt around it. */
  snippet?: string | undefined;
}

export type HistoryBucket = 'today' | 'yesterday' | 'week' | 'month' | 'older';
export const BUCKET_LABELS: Record<HistoryBucket, string> = {
  today: 'Today', yesterday: 'Yesterday', week: 'Previous 7 days', month: 'Previous 30 days', older: 'Older',
};
export interface HistoryGroup { bucket: HistoryBucket; label: string; items: HistoryItem[] }

const DAY = 24 * 60 * 60 * 1000;

/** Local-calendar bucket of `at` relative to `now` (Today = since local midnight). */
export function bucketOf(at: number, now: number): HistoryBucket {
  const d = new Date(now);
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (at >= midnight) return 'today';
  if (at >= midnight - DAY) return 'yesterday';
  if (at >= midnight - 7 * DAY) return 'week';
  if (at >= midnight - 30 * DAY) return 'month';
  return 'older';
}

/** Case- and accent-insensitive (Vietnamese "Thiết kế" matches "thiet ke"). */
export function fold(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
}

function excerpt(text: string, at: number, len: number, width = 60): string {
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(text.length, at + len + width);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/**
 * The conversations matching `query` (every word must appear in the title or in a message), newest first.
 * `projectId`: `undefined` = all, `''` = only conversations outside any project, otherwise that project's.
 */
export function filterHistory(threads: readonly HistoryThread[], query = '', projectId?: string): HistoryItem[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const out: HistoryItem[] = [];
  for (const t of threads) {
    if (projectId !== undefined && (t.projectId ?? '') !== projectId) continue;
    const title = t.title || 'Untitled';
    const item: HistoryItem = { id: t.id, title, updatedAt: t.updatedAt, projectId: t.projectId || undefined, streaming: t.messages.some((m) => m.streaming) };
    if (words.length) {
      const ft = fold(title);
      const texts = t.messages.filter((m) => m.variant !== 'note' && m.text).map((m) => m.text);
      const folded = texts.map(fold);
      if (!words.every((w) => ft.includes(w) || folded.some((f) => f.includes(w)))) continue;
      // Title already shows the hit: no snippet. Otherwise show where the first word missing from the title occurs.
      const w = words.find((x) => !ft.includes(x));
      if (w) {
        const i = folded.findIndex((f) => f.includes(w));
        // fold() keeps lengths for NFC Latin text, so the folded index points at the same place in the original.
        if (i >= 0) item.snippet = excerpt(texts[i]!, folded[i]!.indexOf(w), w.length);
      }
    }
    out.push(item);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Items grouped under Today / Yesterday / Previous 7 days / Previous 30 days / Older (empty groups omitted). */
export function groupHistory(items: readonly HistoryItem[], now = Date.now()): HistoryGroup[] {
  const order: HistoryBucket[] = ['today', 'yesterday', 'week', 'month', 'older'];
  const map = new Map<HistoryBucket, HistoryItem[]>();
  for (const it of items) {
    const b = bucketOf(it.updatedAt, now);
    map.set(b, [...(map.get(b) ?? []), it]);
  }
  return order.filter((b) => map.has(b)).map((b) => ({ bucket: b, label: BUCKET_LABELS[b], items: map.get(b)! }));
}

/** A typed conversation name: trimmed, single line, bounded; empty → null (keep the old title). */
export function cleanTitle(raw: string, max = 120): string | null {
  const t = raw.replace(/\s+/g, ' ').trim().slice(0, max);
  return t || null;
}
