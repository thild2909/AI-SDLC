'use client';
/**
 * Work list filters that apply as soon as they change (project, risk tier). The stage filter lives in the pipeline rail.
 * Plain GET form underneath, so it still works without JavaScript (the Apply button is shown only then).
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';

const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;

export function WorkListFilters({ projects, projectId, riskTier, status }: {
  projects: { projectId: string; name: string }[]; projectId: string | undefined; riskTier: string | undefined; status: string | undefined;
}) {
  const router = useRouter();
  const path = usePathname();
  const sp = useSearchParams();
  const [pending, start] = useTransition();
  const [js, setJs] = useState(false);
  useEffect(() => setJs(true), []);

  const go = (key: 'projectId' | 'riskTier', value: string) => {
    const next = new URLSearchParams(sp.toString());
    next.delete('cursor'); // a filter change starts from the first page
    if (value) next.set(key, value); else next.delete(key);
    start(() => router.push(`${path}${next.size ? `?${next}` : ''}`));
  };

  return (
    <form method="get" className="flex flex-wrap items-center gap-x-5 gap-y-3" aria-label="Filter work items" aria-busy={pending}>
      {status ? <input type="hidden" name="status" value={status} /> : null}
      <label className="flex items-center gap-2">
        <span className="muted">Project</span>
        <select name="projectId" defaultValue={projectId ?? ''} onChange={(e) => go('projectId', e.target.value)} className="min-w-44">
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
        </select>
      </label>
      <fieldset className="flex items-center gap-2">
        <legend className="muted float-left mr-2 text-sm">Risk</legend>
        <div className="flex rounded-full border border-line p-0.5 dark:border-line-dark">
          {(['', ...TIERS] as const).map((t) => {
            const on = (riskTier ?? '') === t;
            return (
              <label key={t || 'any'} className={`cursor-pointer rounded-full px-2.5 py-1 text-[13px] tabular-nums transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-zinc-900 dark:has-[:focus-visible]:outline-zinc-100 ${on ? 'bg-ink text-white dark:bg-white dark:text-ink' : 'text-zinc-600 hover:bg-hover dark:text-zinc-400 dark:hover:bg-hover-dark'}`}>
                <input type="radio" name="riskTier" value={t} defaultChecked={on} className="sr-only" onChange={() => go('riskTier', t)} />
                {t || 'Any'}
              </label>
            );
          })}
        </div>
      </fieldset>
      {pending ? <span className="muted text-xs" role="status">Updating…</span> : null}
      {js ? null : <button className="btn-secondary">Apply</button>}
    </form>
  );
}
