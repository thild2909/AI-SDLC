/** Runner health cards (capacity, drivers, sandbox profiles, hooks) from `harness.runner` (server-safe). */
import { Badge, KeyValues, Mono } from '@/components/ui';
import type { RunnerHealth } from '@/lib/harness';

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <div className="card">
      <p className="eyebrow">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {hint ? <p className="muted mt-0.5 text-xs">{hint}</p> : null}
    </div>
  );
}

export function RunnerCards({ h }: { h: RunnerHealth }) {
  const used = h.maxSessions ? Math.round((h.activeSessions / h.maxSessions) * 100) : 0;
  const mine = Object.entries(h.tenantSessionsByState).sort((a, b) => b[1] - a[1]);
  const uptime = h.uptimeSec >= 3600 ? `${Math.floor(h.uptimeSec / 3600)}h ${Math.floor((h.uptimeSec % 3600) / 60)}m` : `${Math.floor(h.uptimeSec / 60)}m`;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Runner" value={h.draining ? 'Draining' : 'Serving'} hint={`${h.runnerId} · v${h.harnessVersion} · up ${uptime}`} />
        <Stat label="Capacity" value={`${h.activeSessions} / ${h.maxSessions}`} hint={`${used}% of slots busy · ${h.freeSlots} free`} />
        <Stat label="Backlog" value={h.backlog} hint="waiting for a slot or a sandbox (KEDA signal)" />
        <Stat label="Your sessions here" value={mine.reduce((s, [, n]) => s + n, 0)} hint={mine.length ? mine.map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(' · ') : 'none loaded on this runner'} />
      </div>
      <div className="grid gap-3 lg:grid-cols-3">
        <div className="card">
          <h3 className="mb-2">Sandbox drivers</h3>
          {h.drivers.map((d) => (
            <div key={d.name} className="space-y-1 text-sm">
              <p><Badge value={d.healthy ? 'healthy' : 'blocked'} tone={d.healthy ? 'ok' : 'bad'} label={d.healthy ? 'healthy' : 'unavailable'} /> <Mono>{d.name}</Mono> · {d.isolation}</p>
              <p className="muted text-xs">accepts {d.allowedIsolation.join(', ')}{d.kernel ? ` · ${d.kernel}` : ''}</p>
              {d.detail ? <p className="text-xs text-amber-800 dark:text-amber-300">{d.detail}</p> : null}
            </div>
          ))}
        </div>
        <div className="card">
          <h3 className="mb-2">Sandbox profiles</h3>
          <ul className="space-y-1.5 text-sm">{h.profiles.map((p) => (
            <li key={p.profileId}>
              <Badge value={p.attestable ? 'ok' : 'blocked'} tone={p.attestable ? 'ok' : 'bad'} label={p.attestable ? 'attestable' : 'refused'} /> <Mono>{p.profileId}</Mono>
              <span className="muted text-xs"> · min {p.minIsolation} · net {p.networkMode}{p.imagePinned ? '' : ' · no pinned image'}</span>
              {p.detail ? <p className="muted text-xs">{p.detail}</p> : null}
            </li>
          ))}</ul>
        </div>
        <div className="card">
          <h3 className="mb-2">Runtime</h3>
          <KeyValues items={[
            ['Adapters', h.adapters.join(', ') + ` (default ${h.defaultAdapter})`],
            ['State store', h.store],
            ['Policy bundle', h.policyBundleHash ? <Mono key="p">{h.policyBundleHash}</Mono> : '-'],
            ['Hooks', `${h.hooks.length} registered · profile ${h.hookProfile ?? '-'}`],
            ['Hook manifest', h.hooksManifestDigest ? <Mono key="m">{h.hooksManifestDigest.slice(0, 16)}</Mono> : '-'],
          ]} />
        </div>
      </div>
      {h.hooks.length ? (
        <details className="card">
          <summary className="cursor-pointer text-sm font-semibold">Hook registry ({h.hooks.length})</summary>
          <div className="-mx-4 mt-2 overflow-x-auto px-4" role="region" aria-label="Hooks" tabIndex={0}>
            <table className="tbl">
              <thead><tr><th scope="col">Hook</th><th scope="col">Events</th><th scope="col">Fail mode</th><th scope="col">Profile</th><th scope="col">Owner</th></tr></thead>
              <tbody>{h.hooks.map((x) => (
                <tr key={x.id}><td><Mono>{x.id}</Mono> <span className="muted text-xs">v{x.version}</span>{x.protected ? <> <Badge value="protected" tone="info" label="protected" /></> : null}{x.disabled ? <> <Badge value="disabled" tone="muted" /></> : null}</td>
                  <td className="text-xs">{x.events.join(', ')}</td><td><Badge value={x.failMode === 'closed' ? 'deny' : 'allow'} label={`fail-${x.failMode}`} /></td><td className="text-xs">{x.profile}</td><td className="text-xs">{x.owner}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </details>
      ) : null}
    </div>
  );
}
