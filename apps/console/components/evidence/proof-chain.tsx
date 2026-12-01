/**
 * Proof chain of one acceptance criterion: Task → Commit → Test → Evidence → Approval → Release.
 * Solid link = recorded (with count), hollow = missing, amber ring = where the proof currently stops. Links past the
 * stage the work item has reached are drawn faint (not expected yet), so an early work item never looks "broken".
 * Expanding the row lists every id with a link where one exists.
 */
import Link from 'next/link';
import { CHAIN_LINKS, proofChain, shortAcId, type ChainKey, type TraceRowLike } from '@/lib/evidence';

const HREF: Partial<Record<ChainKey, (id: string) => string>> = {
  tasks: (id) => `/evidence/${encodeURIComponent(id)}`,
  evidenceIds: (id) => `/evidence/record/${encodeURIComponent(id)}`,
};

export function ProofChainRow({ row, statement, upTo }: { row: TraceRowLike; statement: string | null; upTo: ChainKey }) {
  const c = proofChain(row, upTo);
  const last = CHAIN_LINKS.findIndex((l) => l.key === upTo);
  const breakLabel = c.breaksAt ? CHAIN_LINKS.find((l) => l.key === c.breaksAt)!.label.toLowerCase() : null;
  return (
    <li className="py-4">
      <details className="group">
        <summary className="grid cursor-pointer list-none gap-x-6 gap-y-3 md:grid-cols-[minmax(0,1fr)_23rem] [&::-webkit-details-marker]:hidden">
          <div className="min-w-0">
            <p className="text-sm">
              <span className="mr-2 font-mono text-xs text-zinc-500 dark:text-zinc-400">{shortAcId(row.acId)}</span>
              {statement ?? <span className="muted">Statement not available</span>}
            </p>
            <p className={`mt-1 text-xs ${row.unexamined ? 'text-amber-700 dark:text-amber-400' : c.breaksAt ? 'text-zinc-500 dark:text-zinc-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
              {row.unexamined ? 'Not examined yet: no check has looked at this criterion.' : breakLabel ? `Proof stops before the ${breakLabel}.` : 'Proven as far as this stage requires.'}
              <span className="ml-2 text-zinc-400 group-open:hidden dark:text-zinc-500">Show details</span>
              <span className="ml-2 hidden text-zinc-400 group-open:inline dark:text-zinc-500">Hide details</span>
            </p>
          </div>
          <ol className="flex items-start" aria-label={`Proof chain for ${shortAcId(row.acId)}`}>
            {c.links.map((l, i) => {
              const expected = i <= last;
              const isBreak = l.key === c.breaksAt;
              return (
                <li key={l.key} className="flex flex-1 flex-col items-center text-center">
                  <div className="flex w-full items-center">
                    <span aria-hidden className={`h-px flex-1 ${i === 0 ? 'opacity-0' : i <= c.reach ? 'bg-zinc-400 dark:bg-zinc-500' : 'bg-zinc-200 dark:bg-zinc-700'}`} />
                    <span className={`grid size-7 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums ${
                      l.present ? 'bg-ink text-white dark:bg-white dark:text-ink'
                        : isBreak ? 'border-2 border-amber-500 text-amber-700 dark:border-amber-400 dark:text-amber-300'
                          : expected ? 'border border-zinc-300 dark:border-zinc-600' : 'border border-dashed border-zinc-200 dark:border-zinc-700'}`}>
                      {l.present ? l.items.length : ''}
                    </span>
                    <span aria-hidden className={`h-px flex-1 ${i === c.links.length - 1 ? 'opacity-0' : i < c.reach ? 'bg-zinc-400 dark:bg-zinc-500' : 'bg-zinc-200 dark:bg-zinc-700'}`} />
                  </div>
                  <span className={`mt-1 text-[11px] ${isBreak ? 'font-medium text-amber-700 dark:text-amber-400' : expected ? 'text-zinc-600 dark:text-zinc-400' : 'text-zinc-400 dark:text-zinc-600'}`}>{l.label}</span>
                  <span className="sr-only">{l.present ? `: ${l.items.length} recorded` : isBreak ? ': missing, proof stops here' : expected ? ': missing' : ': not expected yet'}</span>
                </li>
              );
            })}
          </ol>
        </summary>
        <dl className="mt-3 grid gap-x-6 gap-y-2 border-l border-line pl-4 text-[13px] sm:grid-cols-[6rem_minmax(0,1fr)] dark:border-line-dark">
          {c.links.map((l) => (
            <div key={l.key} className="contents">
              <dt className="text-zinc-500 dark:text-zinc-400">{l.label}</dt>
              <dd className="min-w-0">
                {l.items.length ? (
                  <span className="flex flex-wrap gap-x-3 gap-y-1">
                    {l.items.map((id) => {
                      const text = l.key === 'commits' ? id.slice(0, 10) : id;
                      const href = HREF[l.key]?.(id);
                      return href ? <Link key={id} href={href} className="font-mono text-xs">{text}</Link> : <span key={id} className="font-mono text-xs" title={id}>{text}</span>;
                    })}
                  </span>
                ) : <span className="text-zinc-400 dark:text-zinc-500">none recorded</span>}
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </li>
  );
}
