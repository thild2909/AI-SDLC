/**
 * Wire protocol between `/api/chat` and the AI Workspace (NDJSON, one event per line). Pure: shared by server and client.
 */
import type { AgentMode } from './nav';

/** `document` = office / rich documents and archives: sent as base64, converted to text on the server. */
export type AttachmentKind = 'image' | 'pdf' | 'text' | 'document';

/**
 * A file the user attached to a turn. Only the latest user turn carries content (`data` = base64 for images / PDFs /
 * documents, `text` for text files); earlier turns keep the metadata so the model knows what was shared.
 */
export interface ChatAttachment {
  name: string;
  mediaType: string;
  size: number;
  kind: AttachmentKind;
  data?: string | undefined;
  text?: string | undefined;
}

export interface ChatTurn { role: 'user' | 'assistant'; text: string; attachments?: ChatAttachment[] | undefined }

/** Plugins = groups of platform tools the user can switch on/off from the composer's "+" menu. */
export const PLUGINS = [
  { id: 'work', label: 'Work items', description: 'Read, create and start work items', tools: ['list_work_items', 'get_work_item', 'create_work_item', 'start_work_item'] },
  { id: 'agents', label: 'Agent tasks', description: 'Inspect and steer running agent tasks', tools: ['get_task', 'list_task_events', 'steer_task'] },
  { id: 'inbox', label: 'Approvals & inbox', description: 'Read the inbox, answer clarification questions', tools: ['list_inbox', 'answer_question'] },
  { id: 'kpis', label: 'Delivery KPIs', description: 'Read delivery metrics', tools: ['get_kpis'] },
] as const;
export type PluginId = (typeof PLUGINS)[number]['id'];
export const PLUGIN_IDS = PLUGINS.map((p) => p.id) as readonly PluginId[];
/** Tools that stay available whatever plugins are on (needed to resolve projects). */
export const CORE_TOOLS: readonly string[] = ['list_projects'];

/** Per-request switches from the composer's "+" menu. */
export interface ChatOptions {
  /** Let the model search the web: Claude = provider-side search; other backends = the console's configured engine. */
  webSearch: boolean;
  /** Let the model read the agents' long-term memory (AI service). */
  memory: boolean;
  plugins: PluginId[];
  /** Skill ids (AI service registry) whose instructions the assistant follows; see lib/plugins. */
  skills: string[];
}
export const DEFAULT_CHAT_OPTIONS: ChatOptions = { webSearch: false, memory: true, plugins: [...PLUGIN_IDS], skills: [] };

/** Normalise options from storage / the wire: unknown plugin ids dropped, missing fields defaulted. */
export function normalizeOptions(o: Partial<ChatOptions> | null | undefined): ChatOptions {
  return {
    webSearch: typeof o?.webSearch === 'boolean' ? o.webSearch : DEFAULT_CHAT_OPTIONS.webSearch,
    memory: typeof o?.memory === 'boolean' ? o.memory : DEFAULT_CHAT_OPTIONS.memory,
    plugins: Array.isArray(o?.plugins) ? PLUGIN_IDS.filter((id) => o.plugins!.includes(id)) : [...DEFAULT_CHAT_OPTIONS.plugins],
    skills: Array.isArray(o?.skills) ? [...new Set(o.skills.filter((x): x is string => typeof x === 'string' && /^[a-z0-9][a-z0-9._-]{1,62}(?:\/[a-z0-9][a-z0-9._-]{0,62})?$/.test(x)))].slice(0, 6) : [],
  };
}

/** Names of the platform tools enabled by a set of plugins (core tools always included). */
export function enabledToolNames(plugins: readonly PluginId[]): Set<string> {
  return new Set([...CORE_TOOLS, ...PLUGINS.filter((p) => plugins.includes(p.id)).flatMap((p) => p.tools)]);
}

// ── attachments ──
export const ATTACHMENT_LIMITS = {
  maxFiles: 10,
  imageBytes: 5 * 1024 * 1024, // Messages API per-image limit
  pdfBytes: 7 * 1024 * 1024,
  textBytes: 512 * 1024,
  /** Office documents / archives (converted to text on the server). */
  documentBytes: 7 * 1024 * 1024,
  /** Raw bytes per message: base64 must stay under the 10 MB request body the middleware buffers. */
  totalBytes: 7 * 1024 * 1024,
} as const;
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
/** Text / code / data files sent as UTF-8 text. */
export const TEXT_FILE_RE = /\.(txt|text|md|markdown|mdx|rst|adoc|org|tex|csv|tsv|log|json|jsonl|ndjson|geojson|ya?ml|toml|ini|cfg|conf|properties|env\.example|xml|svg|html?|xhtml|css|scss|sass|less|sql|graphql|gql|proto|sh|bash|zsh|fish|ps1|psm1|bat|cmd|dockerfile|tf|tfvars|hcl|nix|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|ipynb|go|rs|java|kt|kts|cs|fs|vb|c|h|cc|cpp|cxx|hpp|hh|m|mm|rb|php|pl|pm|lua|r|jl|dart|swift|scala|clj|ex|exs|erl|hs|ml|elm|vue|svelte|astro|gradle|cmake|mk|diff|patch|srt|vtt|ics|vcf|eml|bib|lock)$/i;
/** Office / rich documents and archives extracted on the server (see lib/server/document-extract.ts). */
export const DOCUMENT_FILE_RE = /\.(docx|docm|dotx|dotm|xlsx|xlsm|xlsb|xls|xltx|xltm|ods|pptx|pptm|ppsx|ppsm|potx|odt|odp|epub|rtf|zip)$/i;
/** Legacy binary Office formats the converters cannot read reliably. */
const LEGACY_OFFICE_RE = /\.(doc|ppt|pps|pot|dot)$/i;
export const ACCEPT_ATTR = [
  ...IMAGE_TYPES, 'image/*', 'application/pdf', 'text/*',
  '.md,.csv,.tsv,.json,.jsonl,.yaml,.yml,.toml,.ini,.xml,.svg,.html,.sql,.proto,.ts,.tsx,.js,.jsx,.py,.ipynb,.go,.rs,.java,.kt,.cs,.c,.h,.cpp,.rb,.php,.sh,.ps1,.tf,.diff,.patch,.log,.eml',
  '.docx,.docm,.dotx,.xlsx,.xlsm,.xlsb,.xls,.xltx,.ods,.pptx,.pptm,.ppsx,.potx,.odt,.odp,.epub,.rtf,.zip',
].join(',');

/** What we can send to the model for a file, or null when the type is unsupported. */
export function attachmentKind(name: string, mediaType: string): AttachmentKind | null {
  const t = mediaType.toLowerCase();
  if ((IMAGE_TYPES as readonly string[]).includes(t)) return 'image';
  if (t === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  if (DOCUMENT_FILE_RE.test(name)) return 'document';
  if (t.startsWith('text/') || /^application\/(json|xml|x-yaml|yaml|toml|sql|x-sh|javascript|typescript|x-ipynb\+json)$/.test(t) || TEXT_FILE_RE.test(name) || /^(dockerfile|makefile|readme|license|changelog|procfile|gemfile|vagrantfile|jenkinsfile)$/i.test(name)) return 'text';
  return null;
}

/** Why a file type is not accepted, with what to do instead. */
function unsupportedReason(name: string, mediaType: string): string {
  if (LEGACY_OFFICE_RE.test(name)) return `${name}: legacy binary Office format; save it as .docx / .pptx and attach again`;
  if (/^(audio|video)\//i.test(mediaType) || /\.(mp3|wav|m4a|ogg|flac|mp4|mov|avi|mkv|webm)$/i.test(name)) return `${name}: audio / video is not supported by the assistant model; attach a transcript or screenshots`;
  if (/^image\//i.test(mediaType)) return `${name}: this image format cannot be read by the browser; convert it to PNG or JPEG`;
  return `${name}: unsupported file type (supported: images, PDF, Word, Excel, PowerPoint, OpenDocument, RTF, EPUB, ZIP and text/code files)`;
}

/** Validate one attachment's metadata; returns a user-facing error or null. */
export function attachmentError(a: Pick<ChatAttachment, 'name' | 'mediaType' | 'size'>): string | null {
  const kind = attachmentKind(a.name, a.mediaType);
  if (!kind) return unsupportedReason(a.name, a.mediaType);
  const max = kind === 'image' ? ATTACHMENT_LIMITS.imageBytes : kind === 'pdf' ? ATTACHMENT_LIMITS.pdfBytes : kind === 'document' ? ATTACHMENT_LIMITS.documentBytes : ATTACHMENT_LIMITS.textBytes;
  const label = kind === 'text' ? 'text files' : kind === 'pdf' ? 'PDFs' : kind === 'document' ? 'documents' : 'images';
  if (a.size > max) return `${a.name}: too large (${formatBytes(a.size)}, max ${formatBytes(max)} for ${label})`;
  return null;
}

/** Validate a whole set (count, total size, each file). */
export function attachmentsError(list: readonly Pick<ChatAttachment, 'name' | 'mediaType' | 'size'>[]): string | null {
  if (list.length > ATTACHMENT_LIMITS.maxFiles) return `At most ${ATTACHMENT_LIMITS.maxFiles} files per message`;
  for (const a of list) { const e = attachmentError(a); if (e) return e; }
  const total = list.reduce((n, a) => n + a.size, 0);
  if (total > ATTACHMENT_LIMITS.totalBytes) return `Attachments total ${formatBytes(total)}; the limit is ${formatBytes(ATTACHMENT_LIMITS.totalBytes)} per message`;
  return null;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export interface ChatRequest {
  messages: ChatTurn[];
  mode: AgentMode;
  /** Optional focus the user picked in the workspace (sent to the model as context, not as instructions). */
  context?: { projectId?: string | undefined; workItemId?: string | undefined } | undefined;
  options?: ChatOptions | undefined;
}

/** A write action the assistant wants to take. In Supervised mode it waits for the user's confirmation in the UI. */
export type ProposedAction =
  | { kind: 'create_work_item'; input: { projectId: string; kind: string; title: string; description?: string | undefined; riskTier?: string | undefined; autonomy?: string | undefined } }
  | { kind: 'start_work_item'; input: { id: string } }
  | { kind: 'steer_task'; input: { id: string; message: string } }
  | { kind: 'answer_question'; input: { id: string; optionId?: string | undefined; answer?: string | undefined } }
  /** A spec / plan / other approval waiting in the Inbox, decided by the user's click in the chat (never by the AI). */
  | { kind: 'decide_approval'; input: { inboxItemId: string; action: string; packageHash: string; summary: string; tier: string | null; requestedBy: string; details: Record<string, unknown> | null } }
  /** An escalation (e.g. "G1 failed twice"): the user picks one of its options (retry / cancel / replan …) in the chat. */
  | { kind: 'resolve_escalation'; input: { inboxItemId: string; reason: string; options: { id: string; label: string }[]; recommended: string | null } };

/** A question the assistant asks the user in the chat; the answers come back as the next message and the turn continues. */
export interface AskQuestion { id: string; text: string; why?: string | undefined; options?: string[] | undefined; allowOther?: boolean | undefined }

/** Planning: the agent's step list for the user's goal (replaced wholesale on every update_plan call). */
export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'blocked' | 'skipped';
export interface PlanStep { title: string; status: PlanStepStatus; note?: string | undefined }
/** Evaluation: the agent's own verdict on the goal at the end of a turn (report_outcome). */
export type GoalOutcome = 'achieved' | 'partially_achieved' | 'blocked' | 'needs_user' | 'insufficient_evidence';
export const GOAL_OUTCOMES = ['achieved', 'partially_achieved', 'blocked', 'needs_user', 'insufficient_evidence'] as const;
export interface Evaluation {
  outcome: GoalOutcome; summary: string; verified: string[]; openIssues: string[];
  /** Server-side grounding check: entity links in the answer vs this turn's tool results. */
  grounding?: { checked: number; unsupported: string[] } | undefined;
}

export type ChatEvent =
  | { type: 'status'; text: string }
  | { type: 'plan'; goal: string; steps: PlanStep[] }
  | { type: 'ask'; id: string; questions: AskQuestion[]; context?: string | undefined }
  | { type: 'evaluation'; evaluation: Evaluation }
  | { type: 'memory'; action: 'saved' | 'forgotten'; text: string }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; ok: boolean; summary: string }
  | { type: 'proposal'; id: string; action: ProposedAction; rationale: string }
  | { type: 'error'; message: string; code?: string | undefined }
  | { type: 'done'; stopReason: string | null; model: string | null; usage?: { input: number; output: number } | undefined }
  // ── run-level events (lib/server/chat-runs.ts): a turn runs on the server independently of the browser ──
  /** Autonomous mode: the unfinished goal resumes on its own (round `round` of `max`), in the same answer. */
  | { type: 'continuation'; round: number; max: number }
  /** The user pressed Stop: the run was cancelled on the server. Terminal. */
  | { type: 'stopped' }
  /** Keep-alive on the wire only (never stored, carries no `seq`). */
  | { type: 'ping' };

/** A streamed line: run events carry their position in the run (`seq`) so a reconnect resumes exactly after it. */
export type WireEvent = ChatEvent & { seq?: number | undefined };
/** Events after which a run produces nothing more. */
export const isTerminal = (e: ChatEvent): boolean => e.type === 'done' || e.type === 'error' || e.type === 'stopped';
/** Client-chosen run id (lets Stop work even before the first byte of the answer arrived). */
export const RUN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const TOOL_LABELS: Readonly<Record<string, string>> = {
  list_projects: 'List projects',
  list_work_items: 'List work items',
  get_work_item: 'Read work item',
  get_task: 'Read task',
  list_task_events: 'Read task events',
  list_inbox: 'Read approvals & inbox',
  get_kpis: 'Read delivery KPIs',
  create_work_item: 'Create work item',
  start_work_item: 'Start work item',
  steer_task: 'Steer agent task',
  answer_question: 'Answer clarification',
  search_memory: 'Search agent memory',
  read_memory: 'Read memory',
  web_search: 'Search the web',
  update_plan: 'Update plan',
  save_deliverable_document: 'Save document to the SDLC step',
  report_outcome: 'Evaluate result',
  remember: 'Remember for later',
  ask_user: 'Ask you',
  propose_inbox_decision: 'Prepare a decision for you',
  wait_for_progress: 'Wait for the agents',
  decide_inbox_item: 'Decide (autonomous)',
  set_autopilot: 'Turn autopilot on',
  forget: 'Forget a note',
};

export const ACTION_TITLES: Readonly<Record<ProposedAction['kind'], string>> = {
  create_work_item: 'Create work item',
  start_work_item: 'Start work item',
  steer_task: 'Steer running task',
  answer_question: 'Answer clarification question',
  decide_approval: 'Approval decision',
  resolve_escalation: 'Escalation decision',
};

/** Parse an NDJSON chunk stream into events; returns the unconsumed tail. Tolerates partial lines. */
export function parseNdjson(buffer: string): { events: WireEvent[]; rest: string } {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  const events: WireEvent[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try { events.push(JSON.parse(t) as WireEvent); } catch { /* skip malformed line */ }
  }
  return { events, rest };
}

/**
 * Keep the transcript sent to the model bounded: last N turns, alternating roles, starting with a user turn.
 * A user turn with attachments but no text is kept. Attachment content survives only on the final turn.
 */
export function trimHistory(turns: ChatTurn[], max = 30): ChatTurn[] {
  const clean = turns.filter((t) => t.text.trim().length > 0 || (t.role === 'user' && !!t.attachments?.length)).slice(-max);
  while (clean.length && clean[0]!.role !== 'user') clean.shift();
  const out: ChatTurn[] = [];
  for (const t of clean) {
    const last = out[out.length - 1];
    if (last && last.role === t.role) {
      last.text = [last.text, t.text].filter((x) => x.trim()).join('\n\n');
      if (t.attachments?.length) last.attachments = [...(last.attachments ?? []), ...t.attachments];
    } else out.push({ ...t, ...(t.attachments ? { attachments: [...t.attachments] } : {}) });
  }
  // only the latest turn may carry file content to the model
  return out.map((t, i) => (i < out.length - 1 && t.attachments?.length
    ? { ...t, attachments: t.attachments.map(({ data: _d, text: _t, ...meta }) => meta) }
    : t));
}
