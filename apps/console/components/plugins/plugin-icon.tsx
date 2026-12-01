/** Plugin icon tile: a generic glyph on a soft colour per family (no third-party logos). */
import { Bot, Gauge, GitBranch, GitMerge, Inbox, ListTodo, MessageSquare, Server, SquareKanban, Workflow, ScrollText, type LucideIcon } from 'lucide-react';
import type { PluginIconKey } from '@/lib/plugins';

const ICONS: Record<PluginIconKey, { Icon: LucideIcon; tone: string }> = {
  work: { Icon: ListTodo, tone: 'bg-sky-50 text-sky-700 dark:bg-sky-950 dark:text-sky-300' },
  agents: { Icon: Bot, tone: 'bg-violet-50 text-violet-700 dark:bg-violet-950 dark:text-violet-300' },
  inbox: { Icon: Inbox, tone: 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300' },
  kpis: { Icon: Gauge, tone: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300' },
  git: { Icon: GitBranch, tone: 'bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-100' },
  gitlab: { Icon: GitMerge, tone: 'bg-orange-50 text-orange-700 dark:bg-orange-950 dark:text-orange-300' },
  ci: { Icon: Workflow, tone: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300' },
  jira: { Icon: SquareKanban, tone: 'bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300' },
  slack: { Icon: MessageSquare, tone: 'bg-fuchsia-50 text-fuchsia-700 dark:bg-fuchsia-950 dark:text-fuchsia-300' },
  mcp: { Icon: Server, tone: 'bg-teal-50 text-teal-700 dark:bg-teal-950 dark:text-teal-300' },
  skill: { Icon: ScrollText, tone: 'bg-pink-50 text-pink-700 dark:bg-pink-950 dark:text-pink-300' },
};

export function PluginIcon({ icon, size = 'md' }: { icon: PluginIconKey; size?: 'sm' | 'md' | 'lg' }) {
  const { Icon, tone } = ICONS[icon];
  const box = size === 'lg' ? 'size-12 rounded-xl' : size === 'sm' ? 'size-5 rounded-md' : 'size-8 rounded-lg';
  const glyph = size === 'lg' ? 'size-6' : size === 'sm' ? 'size-3.5' : 'size-[18px]';
  return <span className={`grid shrink-0 place-items-center ${box} ${tone}`} aria-hidden><Icon className={glyph} strokeWidth={1.75} /></span>;
}
