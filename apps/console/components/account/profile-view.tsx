'use client';
/**
 * Profile (ChatGPT-style): avatar, name, handle, roles; activity stats; a year of activity as a day heatmap, weekly
 * bars or a cumulative line; what the user works on. Data: `admin.me` + `admin.myActivity` (events the caller authored
 * in the tenant event log). Nothing is invented: an empty log shows zeros and an empty grid.
 */
import { Pencil, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { BarList, LineChart } from '@/components/charts';
import { QueryState } from '@/components/admin/shared';
import { primaryRole, UserAvatar } from '@/components/user-menu';
import { Section } from '@/components/ui';
import { trpc } from '@/lib/trpc/react';

const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const KIND_LABEL: Record<string, string> = {
  admin: 'Administration', approval: 'Approvals', task: 'Tasks', work_item: 'Work items', plan: 'Plans', evidence: 'Evidence',
  inbox: 'Inbox', review: 'Code reviews', deployment: 'Deployments', release: 'Releases', arch: 'Architecture', memory: 'Memory',
  policy: 'Policies', tool: 'Tools', verification: 'Verification', harness: 'Harness', spec: 'Specs',
};

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const parse = (d: string) => Date.parse(`${d}T00:00:00Z`);

export function ProfileView() {
  const tz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined;
  const me = trpc.admin.me.useQuery();
  const act = trpc.admin.myActivity.useQuery({ days: 365, ...(tz ? { tz } : {}) });
  return (
    <div className="mx-auto max-w-3xl space-y-10">
      <div className="flex justify-end gap-1">
        <Link href="/account#h-profile" className="btn-ghost inline-flex items-center gap-1.5 no-underline"><Pencil className="size-4" aria-hidden />Edit</Link>
        <Link href="/account" className="btn-ghost inline-flex items-center gap-1.5 no-underline"><ShieldCheck className="size-4" aria-hidden />Security</Link>
      </div>
      <QueryState q={me} label="admin.me">
        {(m) => (
          <header className="flex flex-col items-center text-center">
            <UserAvatar name={m.displayName} size="xl" />
            <h1 className="mt-4 text-2xl font-semibold">{m.displayName}</h1>
            <p className="muted mt-1">@{(m.email ?? m.subject).replace(/@.*/, '')}</p>
            <ul className="mt-3 flex flex-wrap justify-center gap-1.5" aria-label="Roles">
              {(m.roles.length ? m.roles : ['no roles']).map((r) => <li key={r} className={`chip text-xs ${r === primaryRole(m.roles) ? 'font-medium' : ''}`}>{r}</li>)}
            </ul>
          </header>
        )}
      </QueryState>

      <QueryState q={act} label="admin.myActivity">
        {(a) => (
          <>
            <dl className="grid grid-cols-2 rounded-2xl border border-line py-3 text-center sm:grid-cols-4 dark:border-line-dark">
              <Stat value={a.lifetime.toLocaleString('en-US')} label="Lifetime actions" />
              <Stat value={a.busiestDay ? a.busiestDay.count.toLocaleString('en-US') : '0'} label="Most in one day" title={a.busiestDay?.date} />
              <Stat value={`${a.longestStreak} ${a.longestStreak === 1 ? 'day' : 'days'}`} label="Longest streak" />
              <Stat value={`${a.currentStreak} ${a.currentStreak === 1 ? 'day' : 'days'}`} label="Current streak" />
            </dl>
            <Activity daily={a.daily} today={a.today} />
            <Section id="h-focus" title="What you work on"
              actions={a.byKind.length ? <span className="text-caption text-zinc-500 tabular-nums dark:text-zinc-400">{a.byKind.length} areas · {a.lifetime.toLocaleString('en-US')} actions</span> : null}>
              {a.byKind.length === 0 ? <p className="muted text-body">Nothing yet: approvals, tasks, reviews and other actions you take appear here.</p> : (() => {
                // bars relative to the busiest area (so small areas stay readable), sorted biggest first
                const top = Math.max(1, ...a.byKind.map((k) => k.count));
                const rows = [...a.byKind].sort((x, y) => y.count - x.count).map((k) => {
                  const label = KIND_LABEL[k.kind] ?? k.kind.replace(/[_.-]+/g, ' ');
                  return { label: label.charAt(0).toUpperCase() + label.slice(1), value: k.count, share: k.count / top };
                });
                return <BarList label="Actions by area" rows={rows} format={(v) => v.toLocaleString('en-US')} />;
              })()}
            </Section>
            <p className="muted text-center text-xs">
              Counts every event you authored in this organization&apos;s audit log{a.firstAt ? <> since {new Date(a.firstAt).toLocaleDateString('en-US')}</> : null}. Days follow {a.timeZone}.
            </p>
          </>
        )}
      </QueryState>
    </div>
  );
}

function Stat({ value, label, title }: { value: string; label: string; title?: string | undefined }) {
  return (
    <div className="px-2 py-1 sm:border-l sm:border-line sm:first:border-l-0 dark:sm:border-line-dark" title={title}>
      <dd className="text-base font-medium">{value}</dd>
      <dt className="muted text-sm">{label}</dt>
    </div>
  );
}

type View = 'daily' | 'weekly' | 'cumulative';

function Activity({ daily, today }: { daily: { date: string; count: number }[]; today: string }) {
  const [view, setView] = useState<View>('daily');
  const data = useMemo(() => {
    const byDay = new Map(daily.map((d) => [d.date, d.count]));
    const end = parse(today);
    const start = end - 364 * DAY - new Date(end - 364 * DAY).getUTCDay() * DAY; // a Sunday, 53 columns
    const days: { date: string; count: number }[] = [];
    for (let t = start; t <= end; t += DAY) days.push({ date: iso(t), count: byDay.get(iso(t)) ?? 0 });
    const weeks: { date: string; count: number }[][] = [];
    days.forEach((d, i) => { (weeks[Math.floor(i / 7)] ??= []).push(d); });
    const max = Math.max(0, ...days.map((d) => d.count));
    return { days, weeks, max };
  }, [daily, today]);

  return (
    <Section id="h-activity" title="Activity" actions={
      <div role="tablist" aria-label="Activity view" className="flex gap-3 text-sm">
        {(['daily', 'weekly', 'cumulative'] as const).map((v) => (
          <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)}
            className={view === v ? 'font-medium text-ink dark:text-white' : 'text-zinc-500 hover:text-ink dark:hover:text-white'}>
            {v === 'daily' ? 'Daily' : v === 'weekly' ? 'Weekly' : 'Cumulative'}
          </button>
        ))}
      </div>
    }>
      {view === 'daily' ? <Heatmap weeks={data.weeks} max={data.max} />
        : view === 'weekly' ? <WeeklyBars weeks={data.weeks} />
          : <Cumulative days={data.days} />}
    </Section>
  );
}

const LEVELS = ['bg-zinc-100 dark:bg-zinc-800', 'bg-pink-200 dark:bg-pink-900', 'bg-pink-300 dark:bg-pink-700', 'bg-pink-400 dark:bg-pink-500', 'bg-pink-600 dark:bg-pink-300'];
const level = (n: number, max: number) => (n <= 0 || max <= 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)));

function Heatmap({ weeks, max }: { weeks: { date: string; count: number }[][]; max: number }) {
  const total = weeks.flat().reduce((s, d) => s + d.count, 0);
  return (
    <figure aria-label={`${total} actions in the last year`}>
      <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }}>
        {weeks.map((w, col) => w.map((d) => (
          <span key={d.date} className={`block aspect-square rounded-[2px] ${LEVELS[level(d.count, max)]}`}
            style={{ gridColumn: col + 1, gridRow: new Date(parse(d.date)).getUTCDay() + 1 }} title={`${d.date}: ${d.count} action${d.count === 1 ? '' : 's'}`} />
        )))}
      </div>
      <div className="relative mt-1 h-4 text-[11px] text-zinc-500" aria-hidden>
        {weeks.map((w, i) => {
          const m = new Date(parse(w[0]!.date)).getUTCMonth();
          const prev = i > 0 ? new Date(parse(weeks[i - 1]![0]!.date)).getUTCMonth() : m;
          return m !== prev ? <span key={w[0]!.date} className="absolute" style={{ left: `${(i / weeks.length) * 100}%` }}>{MONTHS[m]}</span> : null;
        })}
      </div>
      <figcaption className="mt-2 flex items-center justify-end gap-1 text-[11px] text-zinc-500">
        Less {LEVELS.map((c) => <span key={c} className={`block size-[10px] rounded-[2px] ${c}`} aria-hidden />)} More
      </figcaption>
    </figure>
  );
}

function WeeklyBars({ weeks }: { weeks: { date: string; count: number }[][] }) {
  const totals = weeks.map((w) => ({ date: w[0]!.date, count: w.reduce((s, d) => s + d.count, 0) }));
  const max = Math.max(1, ...totals.map((t) => t.count));
  return (
    <figure aria-label="Actions per week">
      <div className="flex h-40 items-end gap-[3px]">
        {totals.map((t) => (
          <span key={t.date} className="flex-1 rounded-t-[3px] bg-pink-400/80 dark:bg-pink-500/80" style={{ height: `${t.count ? Math.max(3, (t.count / max) * 100) : 0}%` }}
            title={`Week of ${t.date}: ${t.count} action${t.count === 1 ? '' : 's'}`} />
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-zinc-500" aria-hidden><span>{totals[0]?.date}</span><span>max {max}/week</span><span>this week</span></div>
    </figure>
  );
}

function Cumulative({ days }: { days: { date: string; count: number }[] }) {
  let run = 0;
  const values = days.map((d) => (run += d.count));
  return (
    <LineChart ariaLabel="Cumulative actions over the last year" labels={days.map((d) => d.date)} format={(v) => Math.round(v).toLocaleString('en-US')}
      series={[{ name: 'Cumulative actions', values, stroke: 'stroke-pink-500 dark:stroke-pink-400', swatch: 'fill-pink-500 bg-pink-500' }]} />
  );
}
