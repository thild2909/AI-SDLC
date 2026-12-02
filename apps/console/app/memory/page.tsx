import { Brain, CircleDashed, Search } from 'lucide-react';
import Link from 'next/link';
import { ModuleHeader } from '@/components/module-page';
import { Badge, ErrorPanel, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { AiNotConnectedError, MEMORY_STATUSES, aiConnection, memoryApi, type AiConnection, type MemoryMetrics, type MemorySummary } from '@/lib/server/ai';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Memory' };

/** What memory goes through, left to right (docs/07): admitted as a candidate, then proven, then approved for reuse. */
const LIFECYCLE = [
  { id: 'candidate', label: 'Candidate', detail: 'Proposed by an agent run' },
  { id: 'observed', label: 'Observed', detail: 'Seen again in later runs' },
  { id: 'validated', label: 'Validated', detail: 'Checked against evidence' },
  { id: 'approved', label: 'Approved', detail: 'Injected into prompts' },
] as const;

/** Memory admin (docs/07). Talks to the Python AI service through a typed stub; shows an explicit not-connected state. */
export default async function Memory({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const conn = await aiConnection();
  return (
    <>
      <ModuleHeader layer="Knowledge" title="Memory" Icon={Brain}
        subtitle="What agents remember between runs: how a memory is admitted, proven and approved for reuse, and when it is forgotten." />
      {conn.state === 'connected' ? <MemoryBrowser q={first(sp.q)} status={first(sp.status)} /> : <Disconnected conn={conn} />}
    </>
  );
}

function Disconnected({ conn }: { conn: Exclude<AiConnection, { state: 'connected' }> }) {
  return (
    <div className="space-y-6">
      <section role="status" className="flex flex-col items-center rounded-xl border border-dashed border-line px-6 py-12 text-center dark:border-line-dark">
        <span className="grid size-11 place-items-center rounded-full bg-zinc-100 text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400"><CircleDashed className="size-5" aria-hidden /></span>
        <p className="mt-4 text-title-sm font-semibold">{conn.state === 'not_configured' ? 'The AI service is not connected' : 'The AI service is unreachable'}</p>
        <p className="mt-1 max-w-lg text-body text-zinc-600 dark:text-zinc-400">
          {conn.state === 'not_configured'
            ? <>Memories live in the AI service. Set <code className="mono">MSN_AI_URL</code> on the console server to its HTTP API (local stack: <code className="mono">http://localhost:8090</code>). {conn.reason}.</>
            : <><code className="mono">{conn.url}</code> did not answer ({conn.reason}). Memories show here again once it is back.</>}
        </p>
        <p className="mt-3 text-caption text-zinc-500 dark:text-zinc-400">This is separate from the model settings under <Link href="/settings">Settings</Link>.</p>
      </section>
      <Lifecycle counts={null} />
    </div>
  );
}

/** The 4 admission steps as a connected strip, each with how many memories sit in it (when known). */
function Lifecycle({ counts, active }: { counts: Map<string, number> | null; active?: string | undefined }) {
  return (
    <section aria-label="Memory lifecycle">
      <h2 className="mb-2 text-body font-semibold">How a memory is admitted</h2>
      <ol className="grid gap-2 sm:grid-cols-4">
        {LIFECYCLE.map((s, i) => {
          const on = active === s.id;
          const body = (
            <>
              <span className="flex items-center gap-2">
                <span className={`grid size-5 place-items-center rounded-full text-micro font-semibold tabular-nums ${s.id === 'approved' ? 'bg-emerald-600/10 text-emerald-700 dark:text-emerald-300' : 'bg-zinc-100 text-zinc-600 dark:bg-white/10 dark:text-zinc-300'}`}>{i + 1}</span>
                <span className="text-label font-medium text-ink dark:text-zinc-100">{s.label}</span>
                {counts ? <span className="ml-auto text-label font-semibold tabular-nums text-ink dark:text-zinc-100">{counts.get(s.id) ?? 0}</span> : null}
              </span>
              <span className="mt-1 block pl-7 text-caption text-zinc-500 dark:text-zinc-400">{s.detail}</span>
            </>
          );
          const cls = `block h-full rounded-lg border px-3 py-2.5 no-underline transition-colors hover:no-underline ${on ? 'border-brand-400 bg-brand-600/[0.04] ring-2 ring-brand-500/20 dark:border-brand-500' : 'border-line bg-canvas dark:border-line-dark dark:bg-canvas-dark'}`;
          return (
            <li key={s.id}>
              {counts ? <Link href={on ? '/memory' : `/memory?status=${s.id}`} aria-current={on ? 'true' : undefined} className={`${cls} ${on ? '' : 'hover:border-zinc-300 dark:hover:border-zinc-600'}`}>{body}</Link> : <div className={`${cls} opacity-70`}>{body}</div>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

async function MemoryBrowser({ q, status }: { q: string | undefined; status: string | undefined }) {
  try {
    const [list, all, metrics] = await Promise.all([
      memoryApi.search({ ...(q ? { q } : {}), ...(status ? { status } : {}), limit: 50 }),
      q || status ? memoryApi.search({ limit: 200 }).catch(() => null) : Promise.resolve(null),
      memoryApi.metrics().catch(() => null),
    ]);
    const sample = (all ?? list).items;
    const counts = new Map<string, number>();
    for (const m of sample) counts.set(m.lifecycleStatus, (counts.get(m.lifecycleStatus) ?? 0) + 1);
    return (
      <div className="space-y-6">
        {metrics ? <Metrics m={metrics} /> : null}
        <Lifecycle counts={counts} active={status} />

        <section aria-labelledby="h-mem">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h2 id="h-mem" className="text-body font-semibold">Memories <span className="font-normal text-zinc-500 tabular-nums">{list.items.length}{list.nextCursor ? '+' : ''}</span></h2>
            <form className="flex flex-wrap items-center gap-2" aria-label="Search memories" action="/memory">
              <label className="relative">
                <span className="sr-only">Search</span>
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-zinc-400" aria-hidden />
                <input name="q" defaultValue={q} placeholder="Search subjects…" className="!h-8 w-60 !pl-8" />
              </label>
              <label><span className="sr-only">Status</span>
                <select name="status" defaultValue={status ?? ''} className="!h-8"><option value="">Any status</option>{MEMORY_STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</select>
              </label>
              <button className="btn-secondary">Search</button>
              {q || status ? <Link href="/memory" className="btn-ghost">Clear</Link> : null}
            </form>
          </div>
          {list.items.length === 0 ? (
            <p className="rounded-xl border border-dashed border-line px-6 py-10 text-center text-body text-zinc-500 dark:border-line-dark dark:text-zinc-400">
              {q || status ? 'No memories match.' : 'No memories yet. Agents propose them as they finish runs.'}
            </p>
          ) : (
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas dark:divide-line-dark dark:border-line-dark dark:bg-canvas-dark">
              {list.items.map((m) => <MemoryRow key={`${m.memoryId}@${m.version}`} m={m} />)}
            </ul>
          )}
        </section>
      </div>
    );
  } catch (e) {
    if (e instanceof AiNotConnectedError) return <Disconnected conn={e.connection} />;
    return <ErrorPanel error={describeError(e)} context="AI memory API" />;
  }
}

function MemoryRow({ m }: { m: MemorySummary }) {
  const u = m.usage;
  return (
    <li className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-hover/50 dark:hover:bg-hover-dark/50">
      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-zinc-100 text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400"><Brain className="size-3.5" aria-hidden /></span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2">
          <span className="min-w-0 truncate text-body font-medium text-ink dark:text-zinc-100" title={m.subject}>{m.subject}</span>
          <Badge value={m.lifecycleStatus} label={humanize(m.lifecycleStatus)} />
        </p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-caption text-zinc-500 dark:text-zinc-400">
          <span>{humanize(m.domain)} · {humanize(m.form)}</span>
          <span aria-hidden>·</span><span>{m.scope}{m.projectId ? ` (${m.projectId})` : ''}</span>
          <span aria-hidden>·</span><span>trust {m.trustLevel}</span>
          <span aria-hidden>·</span><span className="font-mono">{m.memoryId} v{m.version}</span>
        </p>
      </div>
      <div className="hidden shrink-0 text-right text-caption text-zinc-500 sm:block dark:text-zinc-400">
        {u ? <p className="tabular-nums" title="Times injected · rated helpful · rated wrong"><span className="text-ink dark:text-zinc-200">{u.injected}</span> used · <span className="text-emerald-700 dark:text-emerald-400">{u.helpful}</span> helpful{u.wrong ? <> · <span className="text-red-700 dark:text-red-400">{u.wrong}</span> wrong</> : null}</p> : null}
        <p>valid from <Time iso={m.validFrom} /></p>
      </div>
    </li>
  );
}

const fmtRate = (v: number | null) => (v === null ? '-' : v <= 1 ? `${Math.round(v * 100)}%` : String(v));

function Metrics({ m }: { m: MemoryMetrics }) {
  const items: Array<[string, string, string, boolean]> = [
    ['Precision@k', fmtRate(m.precisionAtK), 'Retrieved memories that were relevant', false],
    ['Accuracy', fmtRate(m.accuracy), 'Memories still true when checked', false],
    ['Staleness', fmtRate(m.staleness), 'Memories past their validity', (m.staleness ?? 0) > 0.2],
    ['Utility', fmtRate(m.utility), 'Injections rated helpful', false],
    ['Isolation violations', m.isolationViolations === null ? '-' : String(m.isolationViolations), 'Memory crossing a tenant or project boundary', (m.isolationViolations ?? 0) > 0],
  ];
  return (
    <section aria-label="Memory evaluation" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-5 dark:border-line-dark dark:bg-line-dark">
      {items.map(([label, value, hint, bad]) => (
        <div key={label} className="bg-canvas px-4 py-3 dark:bg-canvas-dark" title={hint}>
          <p className="text-caption text-zinc-500 dark:text-zinc-400">{label}</p>
          <p className={`mt-0.5 text-title font-semibold tabular-nums ${bad ? 'text-red-700 dark:text-red-400' : 'text-ink dark:text-zinc-50'}`}>{value}</p>
        </div>
      ))}
    </section>
  );
}
