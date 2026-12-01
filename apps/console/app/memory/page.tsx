import { Badge, Empty, ErrorPanel, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { first, type SearchParams } from '@/lib/params';
import { AiNotConnectedError, MEMORY_STATUSES, aiConnection, memoryApi, type AiConnection } from '@/lib/server/ai';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Memory' };

/** Memory admin (docs/07). Talks to the Python AI service through a typed stub; shows an explicit not-connected state. */
export default async function Memory({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const conn = await aiConnection();
  return (
    <>
      <PageHeader title="Memory admin" subtitle="What agents remember, how memories are admitted and when they are forgotten." />
      <ConnectionBanner conn={conn} />
      {conn.state === 'connected' ? <MemoryBrowser q={first(sp.q)} status={first(sp.status)} /> : (
        <div className="mt-6 space-y-6 opacity-70" aria-disabled="true">
          <Section id="h-search" title="Search memories"><Empty>Unavailable until the AI service is connected.</Empty></Section>
          <Section id="h-metrics" title="Memory evaluation (docs/07 §11)"><Empty>Retrieval precision@k, accuracy, staleness, utility and isolation violations will appear here.</Empty></Section>
        </div>
      )}
    </>
  );
}

function ConnectionBanner({ conn }: { conn: AiConnection }) {
  if (conn.state === 'connected') return <Notice tone="ok">Connected to {conn.url}</Notice>;
  if (conn.state === 'not_configured') return <Notice tone="warn"><strong>Not connected.</strong> {conn.reason}. Set <code className="mono">MSN_AI_URL</code> on the console server to the AI service HTTP API (local stack: <code className="mono">http://localhost:8090</code>). This is separate from the model settings under /settings.</Notice>;
  return <Notice tone="bad"><strong>Not connected.</strong> {conn.url} is unreachable ({conn.reason}).</Notice>;
}

async function MemoryBrowser({ q, status }: { q: string | undefined; status: string | undefined }) {
  try {
    const [list, metrics] = await Promise.all([memoryApi.search({ ...(q ? { q } : {}), ...(status ? { status } : {}), limit: 50 }), memoryApi.metrics().catch(() => null)]);
    return (
      <div className="mt-6 space-y-6">
        <form className="flex flex-wrap items-end gap-3" aria-label="Search memories">
          <label className="flex flex-col gap-1">Query <input name="q" defaultValue={q} /></label>
          <label className="flex flex-col gap-1">Status <select name="status" defaultValue={status ?? ''}><option value="">All</option>{MEMORY_STATUSES.map((s) => <option key={s}>{s}</option>)}</select></label>
          <button className="btn-secondary">Search</button>
        </form>
        {metrics ? <p className="text-sm">Precision@k {metrics.precisionAtK ?? '-'} · accuracy {metrics.accuracy ?? '-'} · staleness {metrics.staleness ?? '-'} · utility {metrics.utility ?? '-'} · isolation violations {metrics.isolationViolations ?? '-'}</p> : null}
        {list.items.length === 0 ? <Empty>No memories match.</Empty> : (
          <div className="card"><TableWrap label="Memories"><table className="tbl">
            <thead><tr><th scope="col">Subject</th><th scope="col">Domain / form</th><th scope="col">Status</th><th scope="col">Trust</th><th scope="col">Scope</th><th scope="col">Valid from</th></tr></thead>
            <tbody>{list.items.map((m) => (
              <tr key={`${m.memoryId}@${m.version}`}><td>{m.subject} <span className="mono muted">{m.memoryId} v{m.version}</span></td><td>{m.domain} / {m.form}</td><td><Badge value={m.lifecycleStatus} /></td><td>{m.trustLevel}</td><td>{m.scope}{m.projectId ? ` · ${m.projectId}` : ''}</td><td><Time iso={m.validFrom} /></td></tr>
            ))}</tbody>
          </table></TableWrap></div>
        )}
      </div>
    );
  } catch (e) {
    if (e instanceof AiNotConnectedError) return <div className="mt-6"><ConnectionBanner conn={e.connection} /></div>;
    return <div className="mt-6"><ErrorPanel error={describeError(e)} context="AI memory API" /></div>;
  }
}
