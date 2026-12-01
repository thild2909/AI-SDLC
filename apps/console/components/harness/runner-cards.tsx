/**
 * Runner status (server-safe): one sentence + a slot-capacity bar, problems called out, and the technical inventory
 * (sandbox drivers, profiles, runtime, hook registry) folded into "Runtime details".
 */
import { runnerIssues, type RunnerHealth } from '@/lib/harness';

const uptimeOf = (sec: number) => (sec >= 86_400 ? `${Math.floor(sec / 86_400)}d ${Math.floor((sec % 86_400) / 3600)}h` : sec >= 3600 ? `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m` : `${Math.floor(sec / 60)}m`);

export function RunnerCards({ h }: { h: RunnerHealth }) {
  const used = h.maxSessions ? Math.min(100, Math.round((h.activeSessions / h.maxSessions) * 100)) : 0;
  const mine = Object.entries(h.tenantSessionsByState).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const mineTotal = mine.reduce((s, [, n]) => s + n, 0);
  const issues = runnerIssues(h);
  return (
    <section aria-labelledby="h-runner" className="mb-10">
      <h2 id="h-runner" className="sr-only">Runner</h2>
      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <p className="max-w-[68ch] text-[15px]">
          <span className={h.draining ? 'font-medium text-amber-700 dark:text-amber-400' : 'font-medium'}>{h.draining ? 'Draining' : 'Serving'}</span>
          {': '}{h.activeSessions} of {h.maxSessions} slots busy{h.backlog ? <>, <span className="text-amber-700 dark:text-amber-400">{h.backlog} waiting for a slot</span></> : ', nothing waiting'}.
          {mineTotal ? <span className="text-zinc-600 dark:text-zinc-400"> {mineTotal} of them belong to your organisation.</span> : null}
        </p>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">Runner {h.runnerId}, harness v{h.harnessVersion}, up {uptimeOf(h.uptimeSec)}</p>
      </div>
      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800" role="meter" aria-valuemin={0} aria-valuemax={h.maxSessions} aria-valuenow={h.activeSessions} aria-label="Session slots in use">
        <div className={`h-full rounded-full ${used >= 90 ? 'bg-amber-500 dark:bg-amber-400' : 'bg-ink dark:bg-white'}`} style={{ width: `${used}%` }} />
      </div>

      {issues.length ? (
        <ul className="mt-4 space-y-1 border-l-[3px] border-amber-500 pl-4 text-sm dark:border-amber-400" aria-label="Runner problems">
          {issues.map((t) => <li key={t}>{t}</li>)}
        </ul>
      ) : null}

      <details className="group mt-4 text-sm">
        <summary className="muted cursor-pointer select-none hover:text-ink dark:hover:text-white">Runtime details: {h.drivers.length} sandbox driver{h.drivers.length === 1 ? '' : 's'}, {h.profiles.length} profile{h.profiles.length === 1 ? '' : 's'}, {h.hooks.length} hook{h.hooks.length === 1 ? '' : 's'}</summary>
        <div className="mt-4 grid gap-8 lg:grid-cols-3">
          <section aria-label="Sandbox drivers">
            <h3 className="mb-2">Sandbox drivers</h3>
            <ul className="space-y-2">{h.drivers.map((d) => (
              <li key={d.name}>
                <p><span className="font-mono text-[13px]">{d.name}</span> <span className={d.healthy ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}>{d.healthy ? 'available' : 'unavailable'}</span></p>
                <p className="muted text-xs">{d.isolation} isolation; accepts {d.allowedIsolation.join(', ')}{d.kernel ? `; ${d.kernel}` : ''}</p>
                {d.detail ? <p className="text-xs text-amber-700 dark:text-amber-400">{d.detail}</p> : null}
              </li>
            ))}</ul>
          </section>
          <section aria-label="Sandbox profiles">
            <h3 className="mb-2">Sandbox profiles</h3>
            <ul className="space-y-2">{h.profiles.map((p) => (
              <li key={p.profileId}>
                <p><span className="font-mono text-[13px]">{p.profileId}</span> <span className={p.attestable ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}>{p.attestable ? 'attestable' : 'refused'}</span></p>
                <p className="muted text-xs">At least {p.minIsolation} isolation, network {p.networkMode}{p.imagePinned ? '' : ', image not pinned'}</p>
                {p.detail ? <p className="muted text-xs">{p.detail}</p> : null}
              </li>
            ))}</ul>
          </section>
          <section aria-label="Runtime">
            <h3 className="mb-2">Runtime</h3>
            <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
              <dt className="muted">Adapters</dt><dd>{h.adapters.join(', ')} <span className="muted">(default {h.defaultAdapter})</span></dd>
              <dt className="muted">State store</dt><dd>{h.store}</dd>
              <dt className="muted">Policy bundle</dt><dd className="font-mono text-xs break-all">{h.policyBundleHash ? h.policyBundleHash.slice(0, 16) : <span className="muted">none</span>}</dd>
              <dt className="muted">Hook profile</dt><dd>{h.hookProfile ?? <span className="muted">none</span>}</dd>
              <dt className="muted">Hook manifest</dt><dd className="font-mono text-xs">{h.hooksManifestDigest ? h.hooksManifestDigest.slice(0, 16) : <span className="muted">none</span>}</dd>
            </dl>
          </section>
        </div>
        {h.hooks.length ? (
          <section aria-label="Hook registry" className="mt-8">
            <h3 className="mb-2">Hooks</h3>
            <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Hooks" tabIndex={0}>
              <table className="w-full min-w-[640px] border-collapse text-sm">
                <thead><tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                  <th scope="col" className="py-2 pr-4 font-medium">Hook</th><th scope="col" className="py-2 pr-4 font-medium">Runs on</th><th scope="col" className="py-2 pr-4 font-medium">If the hook fails</th><th scope="col" className="py-2 pr-4 font-medium">Profile</th><th scope="col" className="py-2 font-medium">Owner</th>
                </tr></thead>
                <tbody>{h.hooks.map((x) => (
                  <tr key={x.id} className={`border-b border-zinc-100 align-top last:border-0 dark:border-zinc-800 ${x.disabled ? 'text-zinc-400 dark:text-zinc-500' : ''}`}>
                    <td className="py-2 pr-4"><span className="font-mono text-[13px]">{x.id}</span> <span className="muted text-xs">v{x.version}{x.protected ? ', protected' : ''}{x.disabled ? ', disabled' : ''}</span></td>
                    <td className="py-2 pr-4 text-xs">{x.events.join(', ')}</td>
                    <td className="py-2 pr-4 text-xs">{x.failMode === 'closed' ? 'Block the action' : 'Let the action through'}</td>
                    <td className="py-2 pr-4 text-xs">{x.profile}</td>
                    <td className="py-2 text-xs">{x.owner}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </section>
        ) : null}
      </details>
    </section>
  );
}
