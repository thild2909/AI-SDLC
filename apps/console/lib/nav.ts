/**
 * Main navigation (Claude-style sidebar, components/nav.tsx): a short unlabelled primary list, then two collapsible
 * groups (Engineering · AI Operations). Groups with `placement: 'account'` are not in the sidebar: they open from the
 * account menu (components/user-menu.tsx). Every link is still RBAC-filtered (lib/permissions `visibleNav`).
 * `status` marks modules whose platform API does not exist yet: they render a roadmap page, never fake data.
 */
export type NavIcon =
  | 'home' | 'inbox' | 'workspace' | 'projects' | 'work' | 'architecture' | 'reviews' | 'testing' | 'deployments'
  | 'agents' | 'memory' | 'aiops' | 'policies' | 'audit' | 'analytics' | 'evidence' | 'admin'
  | 'settings' | 'models' | 'plugins' | 'sdlc' | 'requirements' | 'planning' | 'uiux' | 'monitoring';

/** `also`: other routes that belong to this entry (the link is highlighted there too), e.g. a step's tool pages. */
export interface NavLink { href: string; label: string; icon: NavIcon; status?: 'preview'; also?: readonly string[] }
export interface NavGroup { id: string; label: string; links: NavLink[]; placement?: 'sidebar' | 'account' }

export const NAV: readonly NavGroup[] = [
  {
    id: 'main', label: '', links: [
      { href: '/', label: 'Overview', icon: 'home' },
      { href: '/workspace', label: 'AI Workspace', icon: 'workspace' },
      { href: '/inbox', label: 'Approvals & Inbox', icon: 'inbox' },
      { href: '/projects', label: 'Projects', icon: 'projects' },
      { href: '/work', label: 'Work Items', icon: 'work' },
    ],
  },
  {
    // The SDLC as 8 connected steps (lib/engineering.ts); each step page links its tool pages, which keep it highlighted.
    id: 'eng', label: 'Engineering', links: [
      { href: '/engineering', label: 'SDLC overview', icon: 'sdlc' },
      { href: '/engineering/requirements', label: '1. Requirements', icon: 'requirements', also: ['/request'] },
      { href: '/engineering/planning', label: '2. Planning & Spec', icon: 'planning', also: ['/backlog'] },
      { href: '/engineering/architecture', label: '3. Architecture', icon: 'architecture', also: ['/architecture'] },
      { href: '/engineering/uiux', label: '4. UI/UX Design', icon: 'uiux' },
      { href: '/engineering/development', label: '5. Development', icon: 'reviews', also: ['/reviews'] },
      { href: '/engineering/testing', label: '6. Testing & QA', icon: 'testing', also: ['/testing'] },
      { href: '/engineering/release', label: '7. Deployment', icon: 'deployments', also: ['/deployments'] },
      { href: '/engineering/monitoring', label: '8. Monitoring', icon: 'monitoring', also: ['/monitoring'] },
      { href: '/analytics', label: 'Analytics', icon: 'analytics' },
    ],
  },
  {
    id: 'ops', label: 'AI Operations', links: [
      { href: '/agents', label: 'Agents', icon: 'agents' },
      { href: '/plugins', label: 'Plugins', icon: 'plugins' },
      { href: '/memory', label: 'Knowledge & Memory', icon: 'memory' },
      { href: '/harness', label: 'Harness', icon: 'aiops' },
      { href: '/context-models', label: 'Context & Models', icon: 'models' },
      { href: '/context-models/prompt-logs', label: 'Prompt logs', icon: 'models' },
      { href: '/learning', label: 'Learning & Evaluation', icon: 'analytics' },
      { href: '/evidence', label: 'Evidence', icon: 'evidence' },
      { href: '/policies', label: 'Policies', icon: 'policies' },
      { href: '/audit', label: 'Audit', icon: 'audit' },
    ],
  },
  {
    id: 'system', label: 'System', placement: 'account', links: [
      { href: '/admin', label: 'Administration', icon: 'admin' },
      { href: '/settings', label: 'Settings', icon: 'settings' },
    ],
  },
];

export const isActive = (path: string, href: string) => (href === '/' ? path === '/' : path === href || path.startsWith(`${href}/`));

/** The link of `links` that owns `path`: the most specific match over each link's href and `also` routes, else null. */
export function activeLink(path: string, links: readonly NavLink[]): string | null {
  let best: { href: string; len: number } | null = null;
  for (const l of links) {
    for (const r of [l.href, ...(l.also ?? [])]) {
      if (isActive(path, r) && (!best || r.length > best.len)) best = { href: l.href, len: r.length };
    }
  }
  return best?.href ?? null;
}

/** Workspace mode: Supervised = AI proposes, a human confirms every write; Autonomous = AI acts within platform policy. */
export type AgentMode = 'supervised' | 'autonomous';
export const parseMode = (v: string | null | undefined): AgentMode => (v === 'autonomous' ? 'autonomous' : 'supervised');
