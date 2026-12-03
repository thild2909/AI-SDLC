import {
  AlertTriangle, ArrowRight, CheckCircle2, ChevronRight, CircleDollarSign, Clock, FolderKanban, Gauge, Hand, Loader2, type LucideIcon,
  MessageCircleQuestion, ShieldAlert, TrendingUp,
} from 'lucide-react';
import Link from 'next/link';
import { HomePrompt } from '@/components/home-prompt';
import { canManageProjects } from '@/lib/auth';
import { ErrorPanel, Level } from '@/components/ui';
import { settle, type Result } from '@/lib/errors';
import { formatDateTime, formatRate, formatRelative, formatUsd, humanize, slaState } from '@/lib/format';
import { readSettings } from '@/lib/server/console-settings';
import { webSearchUnavailable } from '@/lib/settings-assistant';
import { api } from '@/lib/server/trpc';
import { getSession } from '@/lib/server/session';
import type { InboxItem, KpiReport, WorkItemRow } from '@/lib/trpc/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Overview' };

const RUNNING = new Set(['discovery', 'specified', 'planned', 'in_progress', 'verifying', 'releasing']);
const NEEDS_HUMAN = new Set(['clarifying', 'awaiting_approval']);
const FAILED = new Set(['rolled_back', 'rejected']);

export default async function Overview() {
  const session = await getSession();
  const client = await api();
  const to = new Date(); const from = new Date(to.getTime() - 7 * 86_400_000);
  const [projects, work, inbox, kpi, settings] = await Promise.all([
    settle(client.projects.list.query()),
    settle(client.workItems.list.query({ limit: 100 })),
    settle(client.inbox.list.query({ status: 'open', limit: 50 })),
    settle(client.metrics.kpi.query({ scope: 'tenant', from: from.toISOString(), to: to.toISOString() })),
    readSettings(),
  ]);
  const hour = new Date().getHours();
  const name = session?.subject && session.subject !== 'unknown' ? `, ${session.subject.split(/[@.]/)[0]}` : '';
  const greeting = `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}${name}`;
  const items = work.ok ? work.data.items : [];
  const open = inbox.ok ? inbox.data.items : [];
  const projectNames = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name] as const) : []);
  const now = new Date();

  return (
    <div className="space-y-10">
      <section className="px-0 pb-2 pt-6 sm:pt-10 md:pt-16">
        <HomePrompt owner={`${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`} projects={projects.ok ? projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name })) : []} greeting={greeting} webSearchUnavailable={webSearchUnavailable(settings.assistant.provider, process.env)} canCreateProjects={canManageProjects(session)} />
      </section>

      <section aria-labelledby="h-pulse">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 id="h-pulse" className="text-lg">Engineering pulse <span className="muted text-sm font-normal">· last 7 days</span></h2>
          <Link href="/analytics" className="inline-flex items-center gap-1 text-sm">Analytics <ArrowRight className="size-3.5" aria-hidden /></Link>
        </div>
        <Widgets projects={projects.ok ? projects.data.items.filter((p) => p.status === 'active' || !p.status).length : null} items={work.ok ? items : null} open={inbox.ok ? open : null} kpi={kpi} />
      </section>

      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <section aria-labelledby="h-ai" className="panel overflow-hidden">
          <PanelHeader id="h-ai" title="What the AI is doing" subtitle="Live state of agent-driven work" href="/workspace" linkLabel="Open workspace" />
          {!work.ok ? <div className="p-5"><ErrorPanel error={work.error} context="workItems.list" /></div> : <AiActivity items={items} projectNames={projectNames} now={now} />}
        </section>
        <section aria-labelledby="h-att" className="panel overflow-hidden">
          <PanelHeader id="h-att" title="Needs your attention" subtitle="Decisions only a human can make" href="/inbox" linkLabel="Inbox"
            count={inbox.ok && open.length ? open.length : undefined} />
          {!inbox.ok ? <div className="p-5"><ErrorPanel error={inbox.error} context="inbox.list" /></div> : <Attention items={open} now={now} />}
        </section>
      </div>
    </div>
  );
}

function Widgets({ projects, items, open, kpi }: { projects: number | null; items: WorkItemRow[] | null; open: InboxItem[] | null; kpi: Result<KpiReport> }) {
  const k = kpi.ok ? kpi.data.kpis : null;
  const done = items?.filter((w) => w.status === 'done').length ?? null;
  const total = items?.filter((w) => w.status !== 'cancelled').length ?? null;
  const running = items?.filter((w) => RUNNING.has(w.status)).length ?? null;
  const approvals = open?.filter((i) => i.kind === 'approval').length ?? null;
  const risks = open === null || items === null ? null : open.filter((i) => i.kind === 'escalation').length + items.filter((w) => FAILED.has(w.status)).length;
  const tiles: { label: string; value: string; sub: string; Icon: LucideIcon; href: string }[] = [
    { label: 'Active projects', value: fmt(projects), sub: 'in this tenant', Icon: FolderKanban, href: '/projects' },
    { label: 'Work in progress', value: fmt(running), sub: 'agents working on these', Icon: Loader2, href: '/work?status=in_progress' },
    { label: 'Tasks verified', value: k ? `${k.verifiedTasks}/${k.tasks}` : '-', sub: k ? `${k.claimedTasks} claimed done by agents` : 'KPIs unavailable', Icon: CheckCircle2, href: '/analytics' },
    { label: 'Pending approvals', value: fmt(approvals), sub: open ? `${open.length} open inbox items` : 'inbox unavailable', Icon: Hand, href: '/inbox' },
    { label: 'Cost / verified task', value: k ? formatUsd(k.costPerVerifiedTaskUsd) : '-', sub: 'LLM + sandbox + CI', Icon: CircleDollarSign, href: '/analytics' },
    { label: 'Quality (verified success)', value: k ? formatRate(k.verifiedSuccessRate) : '-', sub: k ? `claimed ${formatRate(k.taskCompletionRate)}` : 'KPIs unavailable', Icon: Gauge, href: '/analytics' },
    { label: 'Delivery progress', value: done !== null && total ? `${Math.round((done / total) * 100)}%` : '-', sub: done !== null && total !== null ? `${done} of ${total} work items done` : 'work items unavailable', Icon: TrendingUp, href: '/work' },
    { label: 'Risk alerts', value: fmt(risks), sub: 'escalations + rollbacks/rejections', Icon: ShieldAlert, href: '/inbox?kind=escalation' },
  ];
  return (
    <ul className="grid grid-cols-1 gap-px overflow-hidden rounded-2xl border border-line bg-line min-[420px]:grid-cols-2 xl:grid-cols-4 dark:border-line-dark dark:bg-line-dark">
      {tiles.map((t) => (
        <li key={t.label} className="bg-canvas dark:bg-canvas-dark">
          <Link href={t.href} className="group flex h-full flex-col gap-2 p-4 text-inherit no-underline transition-colors hover:bg-zinc-50 hover:no-underline dark:hover:bg-white/[0.025]">
            <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">
              <t.Icon className="size-3.5 shrink-0" strokeWidth={2} aria-hidden /><span className="truncate">{t.label}</span>
            </span>
            <span className="block font-sans text-[28px] leading-8 font-semibold tabular-nums tracking-[-0.02em]">{t.value}</span>
            <span className="muted block truncate text-xs">{t.sub}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

const fmt = (n: number | null) => (n === null ? '-' : String(n));

function PanelHeader({ id, title, subtitle, href, linkLabel, count }: { id: string; title: string; subtitle: string; href: string; linkLabel: string; count?: number | undefined }) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-5 dark:border-line-dark">
      <div className="min-w-0">
        <h2 id={id} className="flex items-center gap-2">
          {title}
          {count ? <span className="rounded-md bg-amber-500 px-1.5 text-xs leading-5 font-semibold tabular-nums text-white dark:bg-amber-400 dark:text-ink">{count}</span> : null}
        </h2>
        <p className="muted mt-0.5 text-xs">{subtitle}</p>
      </div>
      <Link href={href} className="btn-ghost shrink-0 !py-1 text-brand-700 dark:text-brand-300">
        {linkLabel} <ArrowRight className="size-3.5" aria-hidden />
      </Link>
    </div>
  );
}

function RelTime({ iso, now }: { iso: string | null | undefined; now: Date }) {
  if (!iso) return <span>-</span>;
  return <time dateTime={iso} title={formatDateTime(iso)} className="whitespace-nowrap">{formatRelative(iso, now)}</time>;
}

const shortId = (id: string) => `#${id.replace(/^[a-z]+_/, '').slice(-6)}`;

type Group = { key: string; title: string; Icon: LucideIcon; rows: WorkItemRow[]; empty: string; accent: string; chip: string; dot: string };

function AiActivity({ items, projectNames, now }: { items: WorkItemRow[]; projectNames: Map<string, string>; now: Date }) {
  const byRecent = (a: WorkItemRow, b: WorkItemRow) => b.updatedAt.localeCompare(a.updatedAt);
  const groups: Group[] = [
    { key: 'human', title: 'Waiting for you', Icon: Hand, rows: items.filter((w) => NEEDS_HUMAN.has(w.status)).sort(byRecent), empty: 'Nothing is blocked on people.',
      accent: 'text-amber-600 dark:text-amber-400', chip: 'bg-amber-50 ring-amber-200 dark:bg-amber-950/40 dark:ring-amber-900', dot: 'bg-amber-500' },
    { key: 'running', title: 'Running', Icon: Loader2, rows: items.filter((w) => RUNNING.has(w.status)).sort(byRecent), empty: 'No agents running right now.',
      accent: 'text-brand-700 dark:text-brand-300', chip: 'bg-brand-50 ring-brand-200 dark:bg-brand-950/40 dark:ring-brand-900', dot: 'bg-brand-500' },
    { key: 'failed', title: 'Failed / rolled back', Icon: AlertTriangle, rows: items.filter((w) => FAILED.has(w.status)).sort(byRecent), empty: 'No failures.',
      accent: 'text-red-600 dark:text-red-400', chip: 'bg-red-50 ring-red-200 dark:bg-red-950/40 dark:ring-red-900', dot: 'bg-red-500' },
  ];
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  return (
    <div>
      {/* Summary strip: counts per state + proportion bar. */}
      <div className="px-4 pt-4 sm:px-5">
        <ul className="grid grid-cols-3 gap-2">
          {groups.map((g) => (
            <li key={g.key} className={`min-w-0 rounded-lg px-3 py-2 ring-1 ring-inset ${g.rows.length ? g.chip : 'bg-zinc-50 ring-line dark:bg-white/[0.02] dark:ring-line-dark'}`}>
              <span className={`flex min-w-0 items-center gap-1.5 truncate text-xs font-medium ${g.rows.length ? g.accent : 'muted'}`}>
                <g.Icon className={`size-3.5 ${g.key === 'running' && g.rows.length ? 'animate-spin [animation-duration:2.5s]' : ''}`} aria-hidden />{g.title}
              </span>
              <span className={`block font-sans text-xl font-semibold tabular-nums ${g.rows.length ? '' : 'muted'}`}>{g.rows.length}</span>
            </li>
          ))}
        </ul>
        {total ? (
          <div className="mt-3 flex h-1.5 overflow-hidden rounded-full bg-bubble dark:bg-bubble-dark" aria-hidden>
            {groups.map((g) => g.rows.length ? <span key={g.key} className={g.dot} style={{ width: `${(g.rows.length / total) * 100}%` }} /> : null)}
          </div>
        ) : null}
      </div>

      {total === 0 ? (
        <p className="muted m-4 rounded-lg border border-dashed border-zinc-300 p-6 text-center text-sm sm:m-5 dark:border-line-dark">The AI is idle. Start something from the prompt above.</p>
      ) : (
        <div className="space-y-4 px-4 pb-5 pt-4 sm:px-5">
          {groups.map((g) => g.rows.length === 0 ? null : (
            <div key={g.key}>
              <h3 className={`mb-1 text-[13px] font-medium ${g.accent}`}>{g.title}</h3>
              <ul className="-mx-2">
                {g.rows.slice(0, 5).map((w) => <ActivityRow key={w.workItemId} w={w} g={g} project={projectNames.get(w.projectId)} now={now} />)}
              </ul>
              {g.rows.length > 5 ? <Link href="/work" className="ml-2 mt-1 inline-block text-xs">+{g.rows.length - 5} more</Link> : null}
            </div>
          ))}
          {groups.filter((g) => g.rows.length === 0).map((g) => (
            <p key={g.key} className="muted flex items-center gap-1.5 text-xs">
              <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />{g.empty}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function ActivityRow({ w, g, project, now }: { w: WorkItemRow; g: Group; project: string | undefined; now: Date }) {
  return (
    <li>
      <Link href={`/work/${encodeURIComponent(w.workItemId)}`}
        className="group flex items-center gap-3 rounded-lg px-2 py-2 text-inherit no-underline transition hover:bg-zinc-50 hover:no-underline dark:hover:bg-white/[0.03]">
        <span className="relative flex size-2 shrink-0" aria-hidden>
          {g.key === 'running' ? <span className={`absolute inline-flex size-full animate-ping rounded-full opacity-60 ${g.dot}`} /> : null}
          <span className={`relative inline-flex size-2 rounded-full ${g.dot}`} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-1 text-sm font-medium group-hover:underline">{w.title}</span>
          <span className="muted flex flex-wrap items-center gap-x-1.5 text-xs">
            {project ? <><span className="max-w-[12rem] truncate">{project}</span><span aria-hidden>·</span></> : null}
            <span className="font-mono">{shortId(w.workItemId)}</span><span aria-hidden>·</span>
            <span>{humanize(w.kind)}</span><span aria-hidden>·</span>
            <RelTime iso={w.updatedAt} now={now} />
          </span>
        </span>
        <span className="hidden text-xs font-medium sm:inline">
          <span className="sr-only">Status: </span><span className={g.accent}>{humanize(w.status)}</span>
        </span>
        <Level value={w.riskTier} title="Risk tier" />
        <ChevronRight className="size-4 shrink-0 text-zinc-300 transition group-hover:translate-x-0.5 group-hover:text-zinc-500 dark:text-zinc-600" aria-hidden />
      </Link>
    </li>
  );
}

const KIND_META: Record<string, { label: string; Icon: LucideIcon; icon: string }> = {
  escalation: { label: 'Escalations', Icon: ShieldAlert, icon: 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300' },
  approval: { label: 'Approvals', Icon: Hand, icon: 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300' },
  question: { label: 'Questions', Icon: MessageCircleQuestion, icon: 'bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300' },
};
const SLA_TONE = { bad: 'text-red-700 dark:text-red-300 font-semibold', warn: 'text-amber-700 dark:text-amber-300 font-medium', muted: 'muted' } as const;

function Attention({ items, now }: { items: InboxItem[]; now: Date }) {
  if (!items.length) {
    return (
      <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
        <span className="grid size-10 place-items-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"><CheckCircle2 className="size-5" aria-hidden /></span>
        <p className="text-sm font-medium">All clear</p>
        <p className="muted text-xs">No open questions, approvals or escalations.</p>
      </div>
    );
  }
  const order: Record<string, number> = { escalation: 0, approval: 1, question: 2 };
  // Collapse repeats (same kind + message) into one row with a count; keep the most urgent SLA.
  const groups = new Map<string, { item: InboxItem; text: string; count: number }>();
  for (const i of items) {
    const text = i.title.replace(/^(escalation|approval|question)\s*:\s*/i, '');
    const key = `${i.kind}|${text}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { item: i, text, count: 1 });
    else { g.count++; if (i.slaDueAt < g.item.slaDueAt) g.item = i; }
  }
  const rows = [...groups.values()].sort((a, b) => (order[a.item.kind] ?? 3) - (order[b.item.kind] ?? 3) || a.item.slaDueAt.localeCompare(b.item.slaDueAt));
  const kinds = Object.keys(KIND_META).map((k) => ({ k, n: items.filter((i) => i.kind === k).length }));
  const shown = rows.slice(0, 6);
  return (
    <div>
      <nav aria-label="Inbox by kind" className="flex flex-wrap gap-1.5 px-4 pt-4 sm:px-5">
        {kinds.map(({ k, n }) => (
          <Link key={k} href={`/inbox?kind=${k}`}
            className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs no-underline ring-1 ring-inset hover:no-underline ${n ? 'font-medium text-inherit ring-zinc-300 hover:bg-zinc-50 dark:ring-line-dark dark:hover:bg-hover-dark' : 'muted ring-line dark:ring-line-dark'}`}>
            {KIND_META[k]!.label}<span className="tabular-nums">{n}</span>
          </Link>
        ))}
      </nav>
      <ul className="space-y-1 px-3 pb-3 pt-3">
        {shown.map(({ item: i, text, count }) => {
          const meta = KIND_META[i.kind] ?? KIND_META.question!;
          const sla = slaState(i.slaDueAt, now);
          return (
            <li key={i.inboxItemId}>
              <Link href={`/inbox?kind=${i.kind}`} className="group flex gap-3 rounded-lg p-2 text-inherit no-underline transition hover:bg-zinc-50 hover:no-underline dark:hover:bg-white/[0.03]">
                <span className={`grid size-8 shrink-0 place-items-center rounded-lg ${meta.icon}`}><meta.Icon className="size-4" aria-hidden /><span className="sr-only">{i.kind}</span></span>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-sm leading-snug" title={i.title}>{text}</span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs">
                    <span className={`inline-flex items-center gap-1 ${SLA_TONE[sla.tone]}`}><Clock className="size-3" aria-hidden />
                      <time dateTime={i.slaDueAt} title={`SLA ${formatDateTime(i.slaDueAt)}`}>{sla.label}</time></span>
                    {i.workItemId ? <><span className="muted" aria-hidden>·</span><span className="muted font-mono">{shortId(i.workItemId)}</span></> : null}
                    {count > 1 ? <><span className="muted" aria-hidden>·</span><span className="rounded bg-bubble px-1.5 font-medium tabular-nums dark:bg-bubble-dark">×{count}</span></> : null}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {rows.length > shown.length ? (
        <Link href="/inbox" className="block border-t border-line px-5 py-2.5 text-center text-sm font-medium no-underline hover:bg-zinc-50 dark:border-line-dark dark:hover:bg-white/[0.03]">
          View all {items.length} in inbox
        </Link>
      ) : null}
    </div>
  );
}
