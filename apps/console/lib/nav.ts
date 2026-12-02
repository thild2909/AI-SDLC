/**
 * Main navigation (Claude-style sidebar, components/nav.tsx): a short unlabelled primary list, then two collapsible
 * groups (Engineering · AI Operations). Groups with `placement: 'account'` are not in the sidebar: they open from the
 * account menu (components/user-menu.tsx). Every link is still RBAC-filtered (lib/permissions `visibleNav`).
 * `status` marks modules whose platform API does not exist yet: they render a roadmap page, never fake data.
 */
export type NavIcon =
  | 'home' | 'inbox' | 'workspace' | 'projects' | 'work' | 'architecture' | 'reviews' | 'testing' | 'deployments'
  | 'agents' | 'memory' | 'aiops' | 'policies' | 'audit' | 'analytics' | 'evidence' | 'admin'
  | 'settings' | 'models' | 'plugins';

export interface NavLink { href: string; label: string; icon: NavIcon; status?: 'preview' }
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
    id: 'eng', label: 'Engineering', links: [
      { href: '/analytics', label: 'Analytics', icon: 'analytics' },
      { href: '/architecture', label: 'Architecture', icon: 'architecture' },
      { href: '/reviews', label: 'Code & Reviews', icon: 'reviews' },
      { href: '/testing', label: 'Testing & QA', icon: 'testing' },
      { href: '/deployments', label: 'Deployments', icon: 'deployments' },
      { href: '/monitoring', label: 'Monitoring', icon: 'analytics' },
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

/** Workspace mode: Supervised = AI proposes, a human confirms every write; Autonomous = AI acts within platform policy. */
export type AgentMode = 'supervised' | 'autonomous';
export const parseMode = (v: string | null | undefined): AgentMode => (v === 'autonomous' ? 'autonomous' : 'supervised');
