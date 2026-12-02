/**
 * Who holds a work item: agent avatars (a role glyph on a tinted disc), the person avatar, and the "Working" /
 * "Needs you" chips of board cards and detail headers. Server- and client-safe.
 */
import { Activity, Bot, ClipboardList, Code2, FlaskConical, Layers, Palette, Rocket, Search, ShieldCheck, Sparkles, UserRound, Users, type LucideIcon } from 'lucide-react';
import { stageOwner, type StageOwner } from '@/lib/work';

const ROLE_LOOK: Record<string, { Icon: LucideIcon; tint: string }> = {
  product: { Icon: Sparkles, tint: 'bg-violet-500/12 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300' },
  ba: { Icon: Search, tint: 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300' },
  planner: { Icon: ClipboardList, tint: 'bg-indigo-500/12 text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300' },
  supervisor: { Icon: Users, tint: 'bg-zinc-500/12 text-zinc-700 dark:bg-white/10 dark:text-zinc-200' },
  developer: { Icon: Code2, tint: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300' },
  frontend: { Icon: Code2, tint: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300' },
  backend: { Icon: Code2, tint: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300' },
  qa: { Icon: FlaskConical, tint: 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300' },
  verifier: { Icon: ShieldCheck, tint: 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300' },
  release: { Icon: Rocket, tint: 'bg-brand-500/12 text-brand-700 dark:bg-brand-400/15 dark:text-brand-300' },
  devops: { Icon: Rocket, tint: 'bg-brand-500/12 text-brand-700 dark:bg-brand-400/15 dark:text-brand-300' },
  architect: { Icon: Layers, tint: 'bg-teal-500/12 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300' },
  database: { Icon: Layers, tint: 'bg-teal-500/12 text-teal-700 dark:bg-teal-400/15 dark:text-teal-300' },
  designer: { Icon: Palette, tint: 'bg-pink-500/12 text-pink-700 dark:bg-pink-400/15 dark:text-pink-300' },
  monitoring: { Icon: Activity, tint: 'bg-rose-500/12 text-rose-700 dark:bg-rose-400/15 dark:text-rose-300' },
  security: { Icon: ShieldCheck, tint: 'bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-300' },
  test_planner: { Icon: FlaskConical, tint: 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300' },
  reviewer: { Icon: Search, tint: 'bg-sky-500/12 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300' },
};

export function AgentAvatar({ role, person = false, size = 'sm', title }: { role?: string | null | undefined; person?: boolean; size?: 'xs' | 'sm' | 'md'; title?: string }) {
  const look = person ? { Icon: UserRound, tint: 'bg-orange-500/12 text-orange-700 dark:bg-orange-400/15 dark:text-orange-300' } : ROLE_LOOK[role ?? ''] ?? { Icon: Bot, tint: 'bg-zinc-500/12 text-zinc-700 dark:bg-white/10 dark:text-zinc-200' };
  const box = size === 'md' ? 'size-6' : size === 'xs' ? 'size-4' : 'size-5';
  const icon = size === 'md' ? 'size-3.5' : size === 'xs' ? 'size-2.5' : 'size-3';
  return (
    <span className={`grid shrink-0 place-items-center rounded-full ${box} ${look.tint}`} title={title} aria-hidden={title ? undefined : true}>
      <look.Icon className={icon} strokeWidth={2.2} aria-hidden />
    </span>
  );
}

/** Avatar + name of whoever holds a stage. */
export function OwnerChip({ owner, size = 'sm', className = '' }: { owner: StageOwner; size?: 'xs' | 'sm'; className?: string }) {
  if (owner.kind === 'none') return null;
  return (
    <span className={`inline-flex min-w-0 items-center gap-1.5 ${className}`}>
      <AgentAvatar role={owner.kind === 'agent' ? owner.role : null} person={owner.kind === 'person'} size={size === 'xs' ? 'xs' : 'sm'} />
      <span className="truncate">{owner.label}</span>
    </span>
  );
}

/** "Working" (an agent holds it, with a soft pulse) or "Needs you" (a person must act). Nothing when finished. */
export function HolderBadge({ status, withName = false, waiting = false }: { status: string; withName?: boolean; /** a person has an open Inbox item on it */ waiting?: boolean }) {
  const owner = stageOwner(status);
  const o = waiting && owner.kind !== 'person' ? { ...owner, kind: 'person' as const, label: 'Approver' } : owner;
  if (o.kind === 'agent') {
    return (
      <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-brand-600/[0.07] pr-1.5 pl-0.5 text-micro font-medium text-brand-700 dark:bg-brand-400/15 dark:text-brand-300">
        <AgentAvatar role={o.role} size="xs" />
        <span className="relative flex size-1.5"><span className="absolute inline-flex size-full animate-ping rounded-full bg-brand-500 opacity-60" /><span className="relative inline-flex size-1.5 rounded-full bg-brand-500" /></span>
        {withName ? `${o.label} is working` : 'Working'}
      </span>
    );
  }
  if (o.kind === 'person') {
    return <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-orange-500/10 px-1.5 text-micro font-medium text-orange-700 dark:bg-orange-400/15 dark:text-orange-300"><UserRound className="size-3" aria-hidden />{withName ? `Waiting on ${o.label === 'You' ? 'you' : 'an approver'}` : 'Needs you'}</span>;
  }
  return null;
}
