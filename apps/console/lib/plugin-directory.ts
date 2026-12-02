/**
 * Plugin directory: well-known Claude plugin / skill repositories on GitHub (curated, the same entries the Claude
 * plugin directory lists), the categories they belong to, and the logo URLs shown for them. Live GitHub data (stars,
 * last push, license, trending repositories per category) is added by lib/server/github-directory.
 * Installing an entry = adding its repository as a marketplace (scanned + scored), then importing its items.
 * Pure module: shared by the API route and client components.
 */

export type CategoryId =
  | 'ai-agents' | 'apis' | 'automation' | 'code' | 'contacts' | 'databases' | 'design' | 'email' | 'engineering' | 'files'
  | 'finance' | 'logs' | 'marketing' | 'notes' | 'docs' | 'sales' | 'cloud' | 'security' | 'tickets' | 'websites';

export interface Category {
  id: CategoryId;
  label: string;
  /** Words for the GitHub search of trending repositories in this category. */
  search: string;
}

export const CATEGORIES: Category[] = [
  { id: 'ai-agents', label: 'AI models & agents', search: 'agent' },
  { id: 'apis', label: 'APIs', search: 'api' },
  { id: 'automation', label: 'Automation & workflows', search: 'workflow automation' },
  { id: 'code', label: 'Code', search: 'coding' },
  { id: 'contacts', label: 'Contacts & leads', search: 'crm leads' },
  { id: 'databases', label: 'Databases', search: 'database' },
  { id: 'design', label: 'Designs & media', search: 'design' },
  { id: 'email', label: 'Email & messages', search: 'email' },
  { id: 'engineering', label: 'Engineering', search: 'engineering' },
  { id: 'files', label: 'Files & documents', search: 'document' },
  { id: 'finance', label: 'Finances', search: 'finance' },
  { id: 'logs', label: 'Logs & errors', search: 'debugging' },
  { id: 'marketing', label: 'Marketing', search: 'marketing' },
  { id: 'notes', label: 'Notes & memory', search: 'memory' },
  { id: 'docs', label: 'Reference docs', search: 'documentation' },
  { id: 'sales', label: 'Sales', search: 'sales' },
  { id: 'cloud', label: 'Servers & cloud', search: 'cloud deploy' },
  { id: 'security', label: 'Security', search: 'security' },
  { id: 'tickets', label: 'Tickets & tasks', search: 'project management' },
  { id: 'websites', label: 'Websites', search: 'website frontend' },
];
export const CATEGORY_BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

export interface DirectoryEntry {
  /** Stable id: `<owner>/<repo>` or `<owner>/<repo>#<plugin>` for one plugin of a multi-plugin repository. */
  id: string;
  name: string;
  description: string;
  /** What the plugin bundles, as the directory labels it ("Skills", "Connector & skills", …). */
  kind: string;
  repo: string;
  /** Plugin inside a multi-plugin marketplace repository (filters the items shown after install). */
  plugin?: string;
  categories: CategoryId[];
  /** Published by Anthropic or by the vendor of the product it connects to. */
  official: boolean;
  /** Vendor domain for the logo (favicon); the repository owner's GitHub avatar otherwise. */
  domain?: string;
}

const KW = 'anthropics/knowledge-work-plugins';
const OFFICIAL = 'anthropics/claude-plugins-official';
const kw = (plugin: string, name: string, description: string, categories: CategoryId[], kind = 'Connectors & skills'): DirectoryEntry =>
  ({ id: `${KW}#${plugin}`, name, description, kind, repo: KW, plugin, categories, official: true });

export const DIRECTORY: DirectoryEntry[] = [
  { id: 'obra/superpowers', name: 'Superpowers', description: 'Core skills library for Claude Code: TDD, debugging, collaboration patterns and proven techniques', kind: 'Hook & skills', repo: 'obra/superpowers', categories: ['engineering', 'code'], official: true },
  { id: `${OFFICIAL}#frontend-design`, name: 'frontend-design', description: 'Frontend design skill for UI/UX implementation', kind: 'Skill', repo: OFFICIAL, plugin: 'frontend-design', categories: ['design', 'websites', 'code'], official: true },
  { id: 'anthropics/skills', name: 'Anthropic Agent Skills', description: 'Official Agent Skills: Word, PDF, PowerPoint and Excel documents, design, testing and skill authoring', kind: 'Skills', repo: 'anthropics/skills', categories: ['files', 'design', 'docs'], official: true },
  kw('design', 'Design', 'Design critique, design system management, UX writing, accessibility audits, research synthesis and dev handoff', ['design']),
  kw('small-business', 'Small Business', 'Pre-built workflows to run and grow a small business; you approve every step that touches money or customers', ['finance', 'sales', 'automation']),
  kw('marketing', 'Marketing', 'Create content, plan campaigns and analyse performance across channels while keeping the brand voice consistent', ['marketing']),
  kw('engineering', 'Engineering', 'Standups, code review, architecture decisions, incident response and technical documentation', ['engineering', 'tickets', 'logs']),
  { id: 'vercel/vercel-plugin', name: 'Vercel', description: 'Build and deploy web apps and agents', kind: 'Hooks, agents, commands, connector & skills', repo: 'vercel/vercel-plugin', categories: ['cloud', 'websites'], official: true, domain: 'vercel.com' },
  { id: 'remotion-dev/claude-code-plugin', name: 'Remotion', description: 'Programmatic video with React: animations, audio, captions, 3D and best practices', kind: 'Skills', repo: 'remotion-dev/claude-code-plugin', categories: ['design'], official: false, domain: 'remotion.dev' },
  kw('data', 'Data', 'Write SQL, explore datasets, build visualisations and dashboards, and turn raw data into clear stories', ['databases', 'files']),
  { id: 'blader/humanizer', name: 'Humanizer', description: 'Rewrite AI-sounding text so it reads like the writer without changing what it says', kind: 'Skill', repo: 'blader/humanizer', categories: ['marketing', 'files'], official: false },
  { id: 'social-media-skills/skills', name: 'Social Media Skills', description: '106 social media skills: strategy, writing, video, design, platform growth, publishing and analytics', kind: 'Skills', repo: 'social-media-skills/skills', categories: ['marketing'], official: false },
  { id: 'slackapi/slack-skills-plugin', name: 'Slack', description: 'Work in your Slack workspace through the Slack MCP server, with skills to build Slack apps', kind: 'Commands, connector & skills', repo: 'slackapi/slack-skills-plugin', categories: ['email', 'automation'], official: true, domain: 'slack.com' },
  kw('product-management', 'Product Management', 'Write feature specs, plan roadmaps, synthesise user research and keep stakeholders updated', ['tickets', 'docs'], 'Command, connectors & skills'),
  kw('productivity', 'Productivity', 'Manage tasks, plan your day and keep memory of important context, synced with calendar, email and chat', ['notes', 'tickets', 'email']),
  kw('legal', 'Legal', 'Contract review, NDA triage, compliance workflows and precedent research for in-house legal teams', ['files', 'docs']),
  kw('sales', 'Sales', 'Prep calls, research accounts, review pipeline and write the forecast with your CRM, email and calendar', ['sales', 'contacts']),
  { id: 'canva-sdks/canva-skills', name: 'Canva', description: 'Create, edit, resize and brand-check Canva designs with the Canva MCP server', kind: 'Connector & skills', repo: 'canva-sdks/canva-skills', categories: ['design'], official: true, domain: 'canva.com' },
  { id: 'adobe/skills', name: 'Adobe', description: 'Adobe Creative Cloud tools for images, vectors, design and video in multi-step creative workflows', kind: 'Connector & skills', repo: 'adobe/skills', categories: ['design'], official: true, domain: 'adobe.com' },
  { id: 'unity-technologies/unity-agent-plugin', name: 'Unity', description: 'Unity skills for game development, monetisation and performance optimisation', kind: 'Skills', repo: 'unity-technologies/unity-agent-plugin', categories: ['code'], official: true, domain: 'unity.com' },
  { id: 'atlassian/atlassian-mcp-server', name: 'Atlassian MCP', description: 'Jira and Confluence: search and create issues, read documentation, manage sprints', kind: 'Connector & skills', repo: 'atlassian/atlassian-mcp-server', categories: ['tickets', 'docs'], official: true, domain: 'atlassian.com' },
  { id: `${OFFICIAL}#telegram`, name: 'Telegram', description: 'Telegram messaging bridge for Claude Code with built-in access control', kind: 'Local MCP server & skills', repo: OFFICIAL, plugin: 'telegram', categories: ['email'], official: true, domain: 'telegram.org' },
  { id: `${OFFICIAL}#skill-creator`, name: 'skill-creator', description: 'Create and improve skills, run evals and benchmark skill performance', kind: 'Skill', repo: OFFICIAL, plugin: 'skill-creator', categories: ['ai-agents', 'automation'], official: true },
  { id: 'supabase-community/supabase-plugin', name: 'Supabase', description: 'Supabase project management, database, auth, storage and Postgres best practices', kind: 'Connector & skills', repo: 'supabase-community/supabase-plugin', categories: ['databases', 'cloud'], official: true, domain: 'supabase.com' },
  { id: 'marcinsufa/claude-watch-video', name: 'watch-video', description: 'Watch a video file or URL: keyframes with ffmpeg, transcript with Whisper, a Markdown evidence report', kind: 'Skill', repo: 'marcinsufa/claude-watch-video', categories: ['design', 'files'], official: false },
  kw('finance', 'Finance', 'Journal entries, reconciliation, financial statements, variance analysis and month-end close', ['finance']),
  { id: 'ahmedraza28/image-generation-skill', name: 'image-generation', description: 'Model-agnostic prompting guide for modern text-to-image models', kind: 'Skill', repo: 'ahmedraza28/image-generation-skill', categories: ['design', 'ai-agents'], official: false },
  { id: 'wonderwhy-er/desktopcommandermcp', name: 'Desktop Commander', description: 'Terminal commands, process management and file operations across code, PDF, DOCX, Excel and images', kind: 'Local MCP server & skills', repo: 'wonderwhy-er/desktopcommandermcp', categories: ['files', 'automation', 'code'], official: false },
  { id: 'mattpocock/skills', name: 'Skills For Real Engineers', description: 'Grilling, spec and ticket flows, TDD, code review and domain modelling for real engineering', kind: 'Skills', repo: 'mattpocock/skills', categories: ['engineering', 'code'], official: false },
  { id: 'cuellarfr/design-skills', name: 'design-skills', description: 'Ten UX skills: research, critique, accessibility, journey mapping, design systems and UX writing', kind: 'Skills', repo: 'cuellarfr/design-skills', categories: ['design'], official: false },
  { id: 'akramsystems/caveman', name: 'caveman', description: 'Short words, short sentences, no fluff', kind: 'Skill', repo: 'akramsystems/caveman', categories: ['ai-agents'], official: false },
  kw('bio-research', 'Bio Research', 'Literature search, genomics analysis and target prioritisation for early-stage life sciences R&D', ['docs', 'databases']),
  { id: 'ivar-anon/roblox-dev', name: 'roblox-dev', description: 'Roblox / Luau development: safe remotes and DataStores, strict typing, performance and testing patterns', kind: 'Agent & skills', repo: 'ivar-anon/roblox-dev', categories: ['code'], official: false },
  { id: 'i-afaqrashid/claude-animation-studio', name: 'animation-studio', description: 'Hand-drawn animated shorts drawn and scored in code, rendered to a 1080p MP4', kind: 'Skill', repo: 'i-afaqrashid/claude-animation-studio', categories: ['design'], official: false },
  kw('plugin-management', 'Plugin Management', 'Create, customise and manage plugins for your organisation\'s tools and workflows', ['automation', 'ai-agents'], 'Skills'),
  { id: 'stripe/ai', name: 'Stripe', description: 'Stripe development plugin: payments APIs, best practices and the Stripe MCP server', kind: 'Hooks, commands, connector & skills', repo: 'stripe/ai', categories: ['finance', 'apis'], official: true, domain: 'stripe.com' },
  { id: `${OFFICIAL}#claude-code-setup`, name: 'claude-code-setup', description: 'Analyse a codebase and recommend hooks, skills, MCP servers and subagents', kind: 'Skill', repo: OFFICIAL, plugin: 'claude-code-setup', categories: ['automation', 'engineering'], official: true },
  kw('operations', 'Operations', 'Vendor management, process documentation, change management, capacity planning and compliance tracking', ['automation', 'tickets']),
  { id: 'meshy-dev/meshy-3d-agent', name: 'Meshy', description: 'Generate 3D models, textures and images, rig and animate characters with the Meshy AI API', kind: 'Skills', repo: 'meshy-dev/meshy-3d-agent', categories: ['design', 'apis'], official: true, domain: 'meshy.ai' },
  { id: 'figma/mcp-server-guide', name: 'Figma', description: 'Read Figma files, components and design tokens and translate designs into code', kind: 'Connector & skills', repo: 'figma/mcp-server-guide', categories: ['design', 'websites'], official: true, domain: 'figma.com' },
  { id: 'epicgames/unreal-engine-skills-for-claude-code-plugin', name: 'Unreal Engine Skills', description: 'Control Unreal Editor through MCP: actors, blueprints, materials, Niagara, Sequencer and more', kind: 'Hook & skills', repo: 'epicgames/unreal-engine-skills-for-claude-code-plugin', categories: ['code', 'design'], official: true, domain: 'unrealengine.com' },
  { id: 'uxkin/agent', name: 'Website Design', description: 'Design and build websites that look like a real product, with a DESIGN.md and responsive pages', kind: 'Commands, connector & skills', repo: 'uxkin/agent', categories: ['websites', 'design'], official: false },
];

// ------------------------------------------------------------------ logos
/** GitHub avatar of a user or organisation (redirects to avatars.githubusercontent.com). */
export const githubAvatar = (owner: string, size = 64) => `https://github.com/${encodeURIComponent(owner)}.png?size=${size}`;
/** A vendor's site icon (Google favicon service). */
export const siteIcon = (domain: string, size = 64) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${size}`;
export const entryLogo = (e: Pick<DirectoryEntry, 'repo' | 'domain'>) => (e.domain ? siteIcon(e.domain) : githubAvatar(e.repo.split('/')[0]!));
export const repoUrl = (repo: string) => `https://github.com/${repo}`;

// ------------------------------------------------------------------ live GitHub data (filled in by the server)
export interface RepoStats {
  repo: string;
  stars: number;
  pushedAt: string | null;
  license: string | null;
  archived: boolean;
  description: string | null;
  topics: string[];
}

/** A curated entry with its repository's live stats (null when GitHub could not be reached). */
export interface DirectoryItem extends DirectoryEntry { stats: RepoStats | null }

/** A repository found by the GitHub search (trending in a category), shown next to the curated entries. */
export interface TrendingRepo extends RepoStats { name: string; owner: string; createdAt: string | null }

export interface DirectoryAnswer {
  items: DirectoryItem[];
  trending: TrendingRepo[];
  /** Why the trending list is empty or partial (rate limit, network). */
  note: string | null;
  fetchedAt: string;
}

export function entriesIn(category: CategoryId | null, list: DirectoryEntry[] = DIRECTORY): DirectoryEntry[] {
  return category ? list.filter((e) => e.categories.includes(category)) : list;
}

/** Curated entries ranked by stars (unknown last), keeping the directory order otherwise. */
export function rankDirectory<T extends DirectoryEntry & { stats?: RepoStats | null }>(list: T[]): T[] {
  return list.map((e, i) => ({ e, i })).sort((a, b) => (b.e.stats?.stars ?? -1) - (a.e.stats?.stars ?? -1) || a.i - b.i).map((x) => x.e);
}

export function matchesDirectory(e: DirectoryEntry, q: string): boolean {
  const n = q.trim().toLowerCase();
  return !n || `${e.name} ${e.description} ${e.repo} ${e.kind} ${e.categories.map((c) => CATEGORY_BY_ID.get(c)?.label ?? '').join(' ')}`.toLowerCase().includes(n);
}

/** `https://github.com/Owner/Repo(.git)(/…)` → `owner/repo` (lower case), or null. */
export function repoOfUrl(url: string | null | undefined): string | null {
  const m = (url ?? '').match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
  return m ? `${m[1]}/${m[2]!.replace(/\.git$/i, '')}`.toLowerCase() : null;
}

export const formatStars = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
