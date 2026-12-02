/** Pure helpers for the product backlog pages (server- and client-safe). Mirrors platform src/backlog/*. */

export const LEVELS = ['epic', 'feature', 'story'] as const;
export type Level = (typeof LEVELS)[number];
export const PRIORITIES = ['must', 'should', 'could', 'wont'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const SOURCE_KINDS = ['document', 'email', 'meeting_notes', 'other'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const LEVEL_LABEL: Record<Level, string> = { epic: 'Epic', feature: 'Feature', story: 'Story' };
export const PRIORITY_LABEL: Record<Priority, string> = { must: 'Must', should: 'Should', could: 'Could', wont: "Won't" };
export const SOURCE_KIND_LABEL: Record<SourceKind, string> = { document: 'Document', email: 'E-mail', meeting_notes: 'Meeting notes', other: 'Other' };
export const ROLLUP_LABEL: Record<string, string> = { empty: 'No stories yet', not_started: 'Not started', in_progress: 'In progress', done: 'Done', closed: 'Closed' };

/** Allowed parent levels (platform ALLOWED_PARENT_LEVELS). */
export const PARENT_LEVELS: Record<Level, readonly Level[]> = { epic: [], feature: ['epic'], story: ['epic', 'feature'] };
export const isContainer = (level: string | null | undefined) => level === 'epic' || level === 'feature';

const RANK: Record<string, number> = { must: 0, should: 1, could: 2, wont: 3 };

export type BacklogSort = 'priority' | 'value' | 'created' | 'status';
export const BACKLOG_SORTS: readonly BacklogSort[] = ['priority', 'value', 'created', 'status'];

export interface SortableItem { workItemId: string; priority: string | null; valueScore: number | null; createdAt: string; status: string }

/** Backlog order (platform compareBacklog): MoSCoW, then value score (high first), then oldest. */
export function comparePriority(a: SortableItem, b: SortableItem): number {
  const pa = a.priority ? (RANK[a.priority] ?? 4) : 4; const pb = b.priority ? (RANK[b.priority] ?? 4) : 4;
  if (pa !== pb) return pa - pb;
  const va = a.valueScore ?? -1; const vb = b.valueScore ?? -1;
  if (va !== vb) return vb - va;
  return a.createdAt.localeCompare(b.createdAt) || a.workItemId.localeCompare(b.workItemId);
}

export function comparator(sort: BacklogSort): (a: SortableItem, b: SortableItem) => number {
  switch (sort) {
    case 'value': return (a, b) => (b.valueScore ?? -1) - (a.valueScore ?? -1) || comparePriority(a, b);
    case 'created': return (a, b) => b.createdAt.localeCompare(a.createdAt) || a.workItemId.localeCompare(b.workItemId);
    case 'status': return (a, b) => a.status.localeCompare(b.status) || comparePriority(a, b);
    default: return comparePriority;
  }
}

export interface TreeNode<I extends SortableItem = SortableItem> { item: I; level: string; dependsOn: string[]; rollup: unknown; children: TreeNode<I>[] }

/** Re-sorts every level of a backlog tree (immutable). */
export function sortTree<N extends TreeNode>(nodes: readonly N[], sort: BacklogSort): N[] {
  const cmp = comparator(sort);
  return [...nodes].sort((a, b) => cmp(a.item, b.item)).map((n) => ({ ...n, children: sortTree(n.children as N[], sort) }));
}

/** Depth-first flattening with depth (tree tables, parent pickers). */
export function flattenTree<N extends TreeNode>(nodes: readonly N[], depth = 0): Array<{ node: N; depth: number }> {
  return nodes.flatMap((n) => [{ node: n, depth }, ...flattenTree(n.children as N[], depth + 1)]);
}

/** Every story under a set of nodes (PRD view). */
export function storiesOf<N extends TreeNode>(nodes: readonly N[]): N[] {
  return flattenTree(nodes).map((x) => x.node).filter((n) => n.level === 'story');
}

// ---------------------------------------------------------------- requirement attachments (platform backlog/extract.ts)
export const ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024;
export const ATTACHMENTS_PER_CREATE = 5;
export const ATTACHMENT_EXTENSIONS = ['txt', 'text', 'log', 'md', 'markdown', 'csv', 'vtt', 'html', 'htm', 'eml', 'pdf', 'docx'] as const;
/** Types the platform stores without text: the console server extracts them (unpdf / mammoth) and sends the text along. */
export const CONSOLE_EXTRACTED = ['pdf', 'docx'] as const;
export const ATTACHMENT_ACCEPT = ATTACHMENT_EXTENSIONS.map((e) => `.${e}`).join(',');

export const extensionOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
export const needsConsoleExtraction = (name: string) => (CONSOLE_EXTRACTED as readonly string[]).includes(extensionOf(name));

/** Client-side check before upload (the platform re-validates content type and magic bytes). Null when acceptable. */
export function attachmentProblem(file: { name: string; size: number }): string | null {
  if (!(ATTACHMENT_EXTENSIONS as readonly string[]).includes(extensionOf(file.name))) return `${file.name}: file type not allowed (${ATTACHMENT_EXTENSIONS.join(', ')})`;
  if (file.size === 0) return `${file.name}: file is empty`;
  if (file.size > ATTACHMENT_MAX_BYTES) return `${file.name}: larger than ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB`;
  return null;
}

/** Default source kind from the file name. */
export const defaultSourceKind = (name: string): SourceKind => (extensionOf(name) === 'eml' ? 'email' : /notes|minutes|transcript|meeting/i.test(name) || extensionOf(name) === 'vtt' ? 'meeting_notes' : 'document');

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** ArrayBuffer → base64 (browser and Node; chunked to stay below argument limits). */
export function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
