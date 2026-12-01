import {
  AlertTriangle, ArrowRight, CheckCircle2, CircleDollarSign, FolderKanban, Gauge, Hand, Loader2, type LucideIcon, ShieldAlert, TrendingUp,
} from 'lucide-react';
import Link from 'next/link';
import { HomePrompt } from '@/components/home-prompt';
import { Badge, ErrorPanel, Level, Time } from '@/components/ui';
import { settle, type Result } from '@/lib/errors';
import { formatRate, formatUsd, humanize } from '@/lib/format';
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
  const [projects, work, inbox, kpi] = await Promise.all([
    settle(client.projects.list.query()),
    settle(client.workItems.list.query({ limit: 100 })),
    settle(client.inbox.list.query({ status: 'open', limit: 50 })),
    settle(client.metrics.kpi.query({ scope: 'tenant', from: from.toISOString(), to: to.toISOString() })),
  ]);
  const hour = new Date().getHours();
  const name = session?.subject && session.subject !== 'unknown' ? `, ${session.subject.split(/[@.]/)[0]}` : '';
  const greeting = `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}${name}`;
  const items = work.ok ? work.data.items : [];
  const open = inbox.ok ? inbox.data.items : [];

  return (
    <div className="space-y-10">
      <section className="hero-glow -mx-4 -mt-4 rounded-b-[2.5rem] px-4 pb-10 pt-12 md:-mx-8 md:-mt-8 md:px-8 md:pt-20">
        <HomePrompt projects={projects.ok ? projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name })) : []} greeting={greeting} />
      </section>

      <section aria-labelledby="h-pulse">
        <div className="mb-3 flex items-end justify-between">
          <h2 id="h-pulse" className="text-lg">Engineering pulse <span className="muted text-sm font-normal">· last 7 days</span></h2>
          <Link href="/analytics" className="text-sm">Analytics <ArrowRight className="inline size-3.5" aria-hidden /></Link>
        </div>
        <Widgets projects={projects.ok ? projects.data.items.filter((p) => p.status === 'active' || !p.status).length : null} items={work.ok ? items : null} open={inbox.ok ? open : null} kpi={kpi} />
      </section>

      <div className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
        <section aria-labelledby="h-ai" className="panel p-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 id="h-ai">What the AI is doing</h2>
            <Link href="/workspace" className="text-sm">Open workspace</Link>
          </div>
          {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : <AiActivity items={items} />}
        </section>
        <section aria-labelledby="h-att" className="panel p-5">
          <div className="mb-4 flex items-center justify-between">
            <h2 id="h-att">Needs your attention</h2>
            <Link href="/inbox" className="text-sm">Inbox</Link>
          </div>
          {!inbox.ok ? <ErrorPanel error={inbox.error} context="inbox.list" /> : <Attention items={open} />}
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
  const tiles: { label: string; value: string; sub: string; Icon: LucideIcon; tone: string; href: string }[] = [
    { label: 'Active projects', value: fmt(projects), sub: 'in this tenant', Icon: FolderKanban, tone: 'from-sky-500 to-blue-600', href: '/projects' },
    { label: 'Work in progress', value: fmt(running), sub: 'agents working on these', Icon: Loader2, tone: 'from-brand-500 to-indigo-600', href: '/work?status=in_progress' },
    { label: 'Tasks verified', value: k ? `${k.verifiedTasks}/${k.tasks}` : '—', sub: k ? `${k.claimedTasks} claimed done by agents` : 'KPIs unavailable', Icon: CheckCircle2, tone: 'from-emerald-500 to-teal-600', href: '/analytics' },
    { label: 'Pending approvals', value: fmt(approvals), sub: open ? `${open.length} open inbox items` : 'inbox unavailable', Icon: Hand, tone: 'from-amber-500 to-orange-600', href: '/inbox' },
    { label: 'Cost / verified task', value: k ? formatUsd(k.costPerVerifiedTaskUsd) : '—', sub: 'LLM + sandbox + CI', Icon: CircleDollarSign, tone: 'from-zinc-500 to-zinc-700', href: '/analytics' },
    { label: 'Quality (verified success)', value: k ? formatRate(k.verifiedSuccessRate) : '—', sub: k ? `claimed ${formatRate(k.taskCompletionRate)}` : 'KPIs unavailable', Icon: Gauge, tone: 'from-teal-500 to-emerald-600', href: '/analytics' },
    { label: 'Delivery progress', value: done !== null && total ? `${Math.round((done / total) * 100)}%` : '—', sub: done !== null && total !== null ? `${done} of ${total} work items done` : 'work items unavailable', Icon: TrendingUp, tone: 'from-indigo-500 to-violet-600', href: '/work' },
    { label: 'Risk alerts', value: fmt(risks), sub: 'escalations + rollbacks/rejections', Icon: ShieldAlert, tone: 'from-rose-500 to-red-600', href: '/inbox?kind=escalation' },
  ];
  return (
    <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {tiles.map((t) => (
        <li key={t.label}>
          <Link href={t.href} className="panel group flex items-start gap-3 p-4 text-inherit no-underline transition hover:-translate-y-0.5 hover:no-underline hover:shadow-md">
            <span className={`grid size-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br ${t.tone} text-white shadow-sm`}><t.Icon className="size-4" aria-hidden /></span>
            <span className="min-w-0">
              <span className="muted block text-xs font-medium">{t.label}</span>
              <span className="block text-2xl font-semibold tabular-nums tracking-tight">{t.value}</span>
              <span className="muted block truncate text-xs">{t.sub}</span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

const fmt = (n: number | null) => (n === null ? '—' : String(n));

function AiActivity({ items }: { items: WorkItemRow[] }) {
  const groups: { title: string; Icon: LucideIcon; tone: string; rows: WorkItemRow[]; empty: string }[] = [
    { title: 'Running', Icon: Loader2, tone: 'text-sky-600', rows: items.filter((w) => RUNNING.has(w.status)), empty: 'No agents running.' },
    { title: 'Waiting for a human', Icon: Hand, tone: 'text-amber-600', rows: items.filter((w) => NEEDS_HUMAN.has(w.status)), empty: 'Nothing is blocked on people.' },
    { title: 'Failed / rolled back', Icon: AlertTriangle, tone: 'text-red-600', rows: items.filter((w) => FAILED.has(w.status)), empty: 'No failures.' },
  ];
  return (
    <div className="space-y-5">
      {groups.map((g) => (
        <div key={g.title}>
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold"><g.Icon className={`size-3.5 ${g.tone}`} aria-hidden />{g.title} <span className="muted font-normal">({g.rows.length})</span></p>
          {g.rows.length === 0 ? <p className="muted text-xs">{g.empty}</p> : (
            <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {g.rows.slice(0, 5).map((w) => (
                <li key={w.workItemId} className="flex items-center gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="line-clamp-1 text-sm font-medium">{w.title}</Link>
                    <p className="muted text-xs">{humanize(w.kind)} · updated <Time iso={w.updatedAt} /></p>
                  </div>
                  <Level value={w.riskTier} />
                  <Badge value={w.status} />
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

function Attention({ items }: { items: InboxItem[] }) {
  if (!items.length) return <p className="muted rounded-xl border border-dashed border-zinc-300 p-6 text-center text-sm dark:border-zinc-700">All clear — no open questions, approvals or escalations.</p>;
  const order = { escalation: 0, approval: 1, question: 2 } as Record<string, number>;
  return (
    <ul className="space-y-2">
      {[...items].sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3)).slice(0, 8).map((i) => (
        <li key={i.inboxItemId}>
          <Link href={`/inbox?kind=${i.kind}`} className="block rounded-xl border border-zinc-200 p-3 text-inherit no-underline transition hover:border-zinc-300 hover:bg-zinc-50 hover:no-underline dark:border-zinc-800 dark:hover:bg-zinc-800/50">
            <div className="mb-1 flex items-center gap-2">
              <Badge value={i.kind} tone={i.kind === 'escalation' ? 'bad' : i.kind === 'approval' ? 'warn' : 'info'} />
              <span className="muted ml-auto text-xs">SLA <Time iso={i.slaDueAt} /></span>
            </div>
            <p className="line-clamp-2 text-sm">{i.title}</p>
          </Link>
        </li>
      ))}
    </ul>
  );
}
