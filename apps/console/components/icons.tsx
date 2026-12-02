import {
  Activity, Bot, Boxes, ClipboardCheck, FileCheck2, FlaskConical, FolderKanban, GitPullRequest, Home, Inbox, LayoutDashboard,
  ListTodo, type LucideIcon, Network, Rocket, ScrollText, Settings2, ShieldCheck, Sparkles, Brain,
} from 'lucide-react';
import { SlidersHorizontal } from 'lucide-react';
import { FileSearch, GitBranch, Layers, ListTree, Palette, Plug } from 'lucide-react';
import type { NavIcon } from '@/lib/nav';

export const NAV_ICONS: Readonly<Record<NavIcon, LucideIcon>> = {
  home: Home, workspace: Sparkles, inbox: Inbox, projects: FolderKanban, analytics: LayoutDashboard, work: ListTodo,
  architecture: Network, reviews: GitPullRequest, testing: FlaskConical, deployments: Rocket, agents: Bot, memory: Brain,
  aiops: Boxes, evidence: FileCheck2, policies: ShieldCheck, audit: ScrollText, admin: Settings2,
  settings: SlidersHorizontal,
  models: Layers,
  plugins: Plug,
  sdlc: GitBranch, requirements: FileSearch, planning: ListTree, uiux: Palette, monitoring: Activity,
};

export { Activity, ClipboardCheck };
