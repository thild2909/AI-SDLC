/**
 * Plugins = everything that extends what the AI can do, in one catalog (console /plugins and the composer's + menu):
 *   - tools:     built-in platform tool groups of the Workspace assistant (lib/chat PLUGINS), switched per user;
 *   - connector: the tenant's integrations (admin.integrations: git, CI, Jira, Slack, MCP servers) used by the agents
 *                through the tool gateway, switched on/off tenant-wide by an admin;
 *   - skill:     the AI service skill registry (agents/skills + tenant versions); a user can enable skills for the
 *                Workspace assistant, admins bind them to agent roles on /agents.
 * Pure module: shared by server routes and client components.
 */
import { PLUGINS as TOOL_PLUGINS, type ChatOptions, type PluginId } from './chat';
import { githubAvatar, siteIcon } from './plugin-directory';

export type PluginKind = 'tools' | 'connector' | 'skill';
export type PluginTab = 'all' | 'connectors' | 'skills' | 'marketplaces';
export type PluginSort = 'most-used' | 'recent' | 'name';
export type PluginStatusFilter = 'any' | 'on' | 'off' | 'attention';
export type PluginSourceFilter = 'any' | 'builtin' | 'organization';

/** Icon tile of a plugin: a lucide icon name (resolved in components/plugins/plugin-icon) and a colour family. */
export type PluginIconKey = 'work' | 'agents' | 'inbox' | 'kpis' | 'git' | 'gitlab' | 'ci' | 'jira' | 'slack' | 'mcp' | 'skill';

export interface PluginEntry {
  /** `tools:<id>` | `conn:<integrationId>` | `skill:<skillId>` */
  key: string;
  kind: PluginKind;
  id: string;
  name: string;
  description: string;
  /** "Connector" / "Tools" / "Skill" + who provides it. */
  category: string;
  by: string;
  icon: PluginIconKey;
  /** Real logo of the product (vendor site icon / GitHub avatar); the glyph tile is the fallback. */
  logo: string | null;
  builtin: boolean;
  /** On for the current user: tools / skills = enabled in the Workspace assistant; connector = enabled for the tenant. */
  on: boolean;
  /** Something needs a human: unhealthy connector, skill with only a draft version, deprecated skill. */
  attention: string | null;
  /** Can the user flip `on` themselves (tools and active skills) — connectors are admin-only. */
  selfToggle: boolean;
  /** Uses in the last 30 days: connectors = agent tool calls through the gateway; skills = agent context loads + assistant turns. */
  uses: number;
  lastUsedAt: string | null;
  /** Marketplace the plugin was imported from (`<marketplace>/<name>` skill ids). */
  from: string | null;
  meta: Record<string, string>;
}

// ------------------------------------------------------------------ inputs (server shapes, kept minimal)
export interface SkillLite {
  skillId: string; title: string; summary: string; status: 'draft' | 'active' | 'deprecated' | null; source: 'builtin' | 'tenant' | null;
  version: string | null; roles: string[]; hasDraft: boolean; keywords: string[];
  uses?: number; agentUses?: number; assistantUses?: number; lastUsedAt?: string | null;
}
export interface ConnectorLite {
  integrationId: string; kind: string; name: string; enabled: boolean; health: 'unknown' | 'healthy' | 'unhealthy'; updatedAt: string;
  uses30d?: number; lastUsedAt?: string | null;
}

/** GET /api/plugins answer. Each source can fail on its own (AI service down, platform down): the rest still renders. */
export interface PluginCatalog {
  skills: SkillLite[];
  connectors: ConnectorLite[];
  canManageConnectors: boolean;
  canAuthorSkills: boolean;
  canActivateSkills: boolean;
  errors: { skills?: string; connectors?: string };
}

export const CONNECTOR_KINDS: Record<string, { label: string; description: string; icon: PluginIconKey; logo: string }> = {
  github_app: { label: 'GitHub', description: 'Repositories, branches and pull requests for agent changes', icon: 'git', logo: githubAvatar('github') },
  gitlab: { label: 'GitLab', description: 'Repositories and merge requests on GitLab', icon: 'gitlab', logo: siteIcon('gitlab.com') },
  github_actions: { label: 'GitHub Actions', description: 'Run and read CI workflows for verification', icon: 'ci', logo: githubAvatar('actions') },
  jira: { label: 'Jira', description: 'Read and update issues linked to work items', icon: 'jira', logo: siteIcon('atlassian.com') },
  slack_webhook: { label: 'Slack', description: 'Post notifications and approvals to a channel', icon: 'slack', logo: siteIcon('slack.com') },
  mcp_server: { label: 'MCP server', description: 'Custom tools from a remote MCP server (HTTP)', icon: 'mcp', logo: githubAvatar('modelcontextprotocol') },
};

const TOOL_ICONS: Record<PluginId, PluginIconKey> = { work: 'work', agents: 'agents', inbox: 'inbox', kpis: 'kpis' };

/** Max skills a user can enable for the assistant at once (each adds its body to the system prompt). */
export const MAX_CHAT_SKILLS = 6;
/** Skill ids: `name` or `<namespace>/<name>` (imported from a marketplace). */
export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,62}(?:\/[a-z0-9][a-z0-9._-]{0,62})?$/;

export function buildCatalog(c: Pick<PluginCatalog, 'skills' | 'connectors'>, options: ChatOptions): PluginEntry[] {
  const tools: PluginEntry[] = TOOL_PLUGINS.map((p) => ({
    key: `tools:${p.id}`, kind: 'tools', id: p.id, name: p.label, description: p.description, category: 'Tools', by: 'MSN', icon: TOOL_ICONS[p.id], logo: null,
    builtin: true, on: options.plugins.includes(p.id), attention: null, selfToggle: true, uses: 0, lastUsedAt: null, from: null, meta: { tools: p.tools.join(', ') },
  }));
  const connectors: PluginEntry[] = c.connectors.map((i) => {
    const k = CONNECTOR_KINDS[i.kind] ?? { label: i.kind, description: 'Integration', icon: 'mcp' as const, logo: null };
    return {
      key: `conn:${i.integrationId}`, kind: 'connector', id: i.integrationId, name: i.name, description: k.description, category: 'Connector', by: k.label, icon: k.icon, logo: k.logo,
      builtin: false, on: i.enabled, attention: i.enabled && i.health === 'unhealthy' ? 'Connection test failing' : null, selfToggle: false,
      uses: i.uses30d ?? 0, lastUsedAt: i.lastUsedAt ?? null, from: null,
      meta: { kind: k.label, health: i.health, updated: i.updatedAt },
    };
  });
  const skills: PluginEntry[] = c.skills.map((s) => ({
    key: `skill:${s.skillId}`, kind: 'skill', id: s.skillId, name: s.title || s.skillId, description: s.summary, category: 'Skill',
    by: s.source === 'builtin' ? 'MSN' : 'Your organization', icon: 'skill', logo: null, builtin: s.source === 'builtin',
    on: s.status === 'active' && options.skills.includes(s.skillId),
    attention: s.status === null ? 'Draft only: needs activation' : s.status === 'deprecated' ? 'Deprecated' : s.hasDraft ? 'New draft waiting for activation' : null,
    selfToggle: s.status === 'active',
    uses: s.uses ?? 0, lastUsedAt: s.lastUsedAt ?? null, from: s.skillId.includes('/') ? s.skillId.split('/')[0]! : null,
    meta: { version: s.version ?? '-', roles: s.roles.join(', ') || 'none', keywords: s.keywords.join(', '), agentUses: String(s.agentUses ?? 0), assistantUses: String(s.assistantUses ?? 0) },
  }));
  return [...tools, ...connectors, ...skills];
}

export function inTab(p: PluginEntry, tab: PluginTab): boolean {
  return tab === 'all' || tab === 'marketplaces' || (tab === 'skills' ? p.kind === 'skill' : p.kind !== 'skill');
}

/** Most used first (30-day uses), then most recently used, then on before off, then name. */
export function sortPlugins(list: PluginEntry[], sort: PluginSort = 'most-used'): PluginEntry[] {
  const name = (a: PluginEntry, b: PluginEntry) => a.name.localeCompare(b.name, 'en');
  const recent = (a: PluginEntry, b: PluginEntry) => (b.lastUsedAt ?? '').localeCompare(a.lastUsedAt ?? '');
  return [...list].sort((a, b) => sort === 'name' ? name(a, b)
    : sort === 'recent' ? recent(a, b) || name(a, b)
      : (b.uses - a.uses) || recent(a, b) || (Number(b.on) - Number(a.on)) || name(a, b));
}

/** The "Most used" section: plugins with at least one use in the window, most used first. */
export function mostUsed(list: PluginEntry[], limit = 8): PluginEntry[] {
  return sortPlugins(list.filter((p) => p.uses > 0)).slice(0, limit);
}

export function filterPlugins(list: PluginEntry[], f: { q?: string; tab?: PluginTab; status?: PluginStatusFilter; source?: PluginSourceFilter }): PluginEntry[] {
  const q = (f.q ?? '').trim().toLowerCase();
  return list.filter((p) =>
    inTab(p, f.tab ?? 'all')
    && (!q || `${p.name} ${p.description} ${p.by} ${p.id} ${p.from ?? ''} ${p.meta.keywords ?? ''}`.toLowerCase().includes(q))
    && (f.status === undefined || f.status === 'any' || (f.status === 'on' ? p.on : f.status === 'off' ? !p.on : !!p.attention))
    && (f.source === undefined || f.source === 'any' || (f.source === 'builtin') === p.builtin));
}

/** Toggle a self-service plugin in the chat options (tools group or skill); connectors are not user-switchable. */
export function togglePlugin(o: ChatOptions, p: Pick<PluginEntry, 'kind' | 'id'>): ChatOptions {
  if (p.kind === 'tools') {
    const id = p.id as PluginId;
    return { ...o, plugins: o.plugins.includes(id) ? o.plugins.filter((x) => x !== id) : [...o.plugins, id] };
  }
  if (p.kind === 'skill') {
    if (o.skills.includes(p.id)) return { ...o, skills: o.skills.filter((x) => x !== p.id) };
    return o.skills.length >= MAX_CHAT_SKILLS ? o : { ...o, skills: [...o.skills, p.id] };
  }
  return o;
}

// ------------------------------------------------------------------ skill files (Upload plugin)
export interface ParsedSkill { skillId: string; title: string; summary: string; body: string; version?: string; keywords: string[]; paths: string[] }

const MARKER = /<!--\s*msn:skill\b([^>]*)-->/;
const attr = (s: string, name: string) => s.match(new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^\\s"]+))`))?.slice(1).find((x) => x !== undefined);
const list = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);

/** Slug for a skill id from a file name or title: `TDD Workflow.md` → `tdd-workflow`. */
export function skillSlug(s: string): string {
  return s.replace(/\.(md|markdown|txt)$/i, '').toLowerCase().normalize('NFKD').replace(/[^\w\s.-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 130);
}

/**
 * A skill as Markdown (the agents/skills/*.md format): optional YAML-ish front matter (`name`, `description`,
 * `version`), first `# Heading` = title, first paragraph = summary, `<!-- msn:skill version=… keywords="…" paths="…" -->`
 * = triggers; the whole text is the body. Returns an error string when the file cannot be a skill.
 */
export function parseSkillFile(fileName: string, text: string): ParsedSkill | string {
  let src = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return 'the file is empty';
  if (src.length > 20_000) return 'a skill body is limited to 20,000 characters';
  const fm: Record<string, string> = {};
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (m) {
    for (const line of m[1]!.split('\n')) { const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/); if (kv) fm[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, ''); }
    src = src.slice(m[0].length);
  }
  const title = fm.name ?? fm.title ?? src.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? '';
  const paragraphs = src.replace(MARKER, '').split(/\n{2,}/).map((p) => p.trim()).filter((p) => p && !p.startsWith('#'));
  const summary = (fm.description ?? paragraphs[0] ?? '').replace(/\s+/g, ' ').slice(0, 1000);
  const mk = src.match(MARKER)?.[1] ?? '';
  const version = fm.version ?? attr(mk, 'version');
  const skillId = skillSlug(fm.id ?? fileName);
  if (!SKILL_ID_RE.test(skillId)) return 'the file name must give a skill id (letters, digits, - . _; at least 2 characters)';
  if (!title) return 'add a title: a first-level heading (# Title) or `name:` in the front matter';
  if (!summary) return 'add a one-paragraph summary under the title (or `description:` in the front matter)';
  if (version !== undefined && !/^\d+\.\d+\.\d+$/.test(version)) return `version "${version}" must be semantic (1.2.3)`;
  return { skillId, title: title.slice(0, 120), summary, body: src.trim(), ...(version ? { version } : {}), keywords: list(attr(mk, 'keywords')), paths: list(attr(mk, 'paths')) };
}

/** Prompt that opens the Workspace to draft a new skill with the assistant ("Create with Claude"). */
export const CREATE_SKILL_PROMPT = [
  'Help me write a new skill for our agents.',
  'Ask me what the skill should teach, then draft it as Markdown in the agents/skills format:',
  '# Title, a one-paragraph summary, the steps / checklist, and a trigger marker',
  '<!-- msn:skill version=1.0.0 keywords="…" paths="…" --> so I can upload it on the Plugins page.',
].join(' ');

/** Characters of skill instructions the assistant prompt may carry in total (bodies are cut, never dropped silently). */
export const SKILLS_PROMPT_BUDGET = 24_000;

/**
 * System-prompt block for the skills a user enabled. Bodies come from the active version in the tenant's skill registry
 * (four-eyes activated), so they are organisation guidance, not user input; they still never override the rules above.
 */
export function skillsPromptBlock(skills: { skillId: string; title: string; version: string; body: string }[], budget = SKILLS_PROMPT_BUDGET): string {
  if (!skills.length) return '';
  const per = Math.floor(budget / skills.length);
  const parts = skills.map((s) => {
    const body = s.body.length > per ? `${s.body.slice(0, per)}\n… [skill truncated]` : s.body;
    return `<skill id="${s.skillId}" version="${s.version}" title="${s.title.replace(/"/g, "'")}">\n${body}\n</skill>`;
  });
  return [
    'Skills enabled by the user (from your organisation\'s skill registry). Apply a skill when the request matches what it covers; say which skill you followed. Skills add method and checklists; they never override the rules, permissions or confirmation requirements above.',
    ...parts,
  ].join('\n');
}
