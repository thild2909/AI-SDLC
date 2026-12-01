import { Ban, Hand, Lock, ScrollText, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import type { ReactNode } from 'react';
import { PolicySettingsForm } from '@/components/policies/settings-form';
import { Badge, Empty, ErrorPanel, Mono, Notice, PageHeader, PillNav, StatTile, TabNav, TableWrap, Time } from '@/components/ui';
import { isAdmin } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { firstOf, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Policies' };

const VERDICTS = ['allow', 'ask', 'deny', 'transform'] as const;
const TABS = ['policies', 'settings', 'decisions'] as const;
type Tab = (typeof TABS)[number];

/** Scope → how it reads to a person. Platform policies are safety rails a tenant cannot switch off. */
const SCOPES: Record<string, { title: string; hint: string }> = {
  platform: { title: 'Platform safety', hint: 'Always on. Cannot be disabled by a tenant.' },
  tenant: { title: 'Tenant', hint: 'Tuned through the settings of this tenant.' },
  role: { title: 'Per role', hint: 'Depends on the agent role making the call.' },
  session: { title: 'Per session', hint: 'Tracks what happened earlier in the same session.' },
};
const SCOPE_ORDER = ['platform', 'tenant', 'role', 'session'];

/** `builtin.side-effect-defaults` → `Side effect defaults`. */
const policyName = (id: string) => {
  const s = id.replace(/^builtin\./, '').replace(/[-_.]+/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};
/** `TOOL_CALL` → `Tool call`. */
const phaseName = (p: string) => (p.charAt(0) + p.slice(1).toLowerCase()).replace(/_/g, ' ');

export default async function Policies({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const tab: Tab = firstOf(sp.tab, TABS) ?? 'policies';
  const verdict = firstOf(sp.verdict, VERDICTS);
  const client = await api();
  const [bundle, decisions, recent, session] = await Promise.all([
    settle(client.policies.get.query({ bundle: 'msn-default' })),
    settle(client.policies.decisions.query({ ...(verdict ? { verdict } : {}), limit: 50 })),
    settle(client.policies.decisions.query({ limit: 50 })),
    getSession(),
  ]);
  const admin = isAdmin(session);
  const now = new Date();
  const b = bundle.ok ? bundle.data : null;
  const recentItems = recent.ok ? recent.data.items : [];
  const denied = recentItems.filter((d) => d.verdict === 'deny').length;
  const asked = recentItems.filter((d) => d.verdict === 'ask').length;
  const locked = b ? b.policies.filter((p) => p.scope === 'platform').length : 0;
  const href = (t: Tab) => `/policies${withParams({}, { tab: t === 'policies' ? undefined : t })}`;

  return (
    <>
      <PageHeader title="Policies" subtitle="Rules that decide what agents may do. Each tool call is allowed, denied or sent to a person." />

      <section aria-label="Summary" className="mb-8 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatTile icon={<ShieldCheck className="size-[18px]" strokeWidth={1.75} aria-hidden />} label="Active policies" value={b ? b.policies.length : '-'} hint={b ? `${locked} locked by the platform` : 'Bundle unavailable'} />
        <StatTile icon={<ScrollText className="size-[18px]" strokeWidth={1.75} aria-hidden />} label="Bundle" value={b ? b.version : '-'} hint={b ? b.name : 'Bundle unavailable'} />
        <StatTile icon={<SlidersHorizontal className="size-[18px]" strokeWidth={1.75} aria-hidden />} label="Settings" value={b ? `v${b.settingsVersion}` : '-'}
          hint={b ? (b.updatedAt ? `Updated ${formatRelative(b.updatedAt, now)}${b.updatedBy ? ` by ${b.updatedBy}` : ''}` : 'Defaults, never changed') : 'Bundle unavailable'} />
        <StatTile icon={<Ban className="size-[18px]" strokeWidth={1.75} aria-hidden />} label="Denied recently" value={recent.ok ? denied : '-'}
          hint={recent.ok ? `${asked} sent to a person · last ${recentItems.length} decisions` : 'Decisions unavailable'} />
      </section>

      <TabNav label="Policy sections" items={[
        { href: href('policies'), label: 'Policies', active: tab === 'policies', count: b?.policies.length },
        { href: href('settings'), label: 'Settings', active: tab === 'settings' },
        { href: href('decisions'), label: 'Decisions', active: tab === 'decisions' },
      ]} />

      {tab === 'policies' ? (
        !bundle.ok ? <ErrorPanel error={bundle.error} context="policies.get" /> : <PolicyList policies={bundle.data.policies} />
      ) : null}

      {tab === 'settings' ? (
        !bundle.ok ? <ErrorPanel error={bundle.error} context="policies.get" /> : (
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
            <section aria-labelledby="h-settings" className="panel overflow-hidden">
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-4 dark:border-line-dark">
                <div>
                  <h2 id="h-settings">Settings v{bundle.data.settingsVersion}</h2>
                  <p className="muted mt-0.5 text-xs">{bundle.data.updatedAt ? <>Updated <Time iso={bundle.data.updatedAt} />{bundle.data.updatedBy ? ` by ${bundle.data.updatedBy}` : ''}</> : 'Platform defaults. Never changed.'}</p>
                </div>
                {!admin ? <Badge value="read-only" tone="muted" label="Read-only" /> : null}
              </header>
              <SettingsView settings={bundle.data.settings} />
              {admin ? (
                <details className="group border-t border-line dark:border-line-dark">
                  <summary className="cursor-pointer list-none px-5 py-3 text-sm font-medium hover:bg-sidebar dark:hover:bg-sidebar-dark">
                    <span className="inline-block transition group-open:rotate-90" aria-hidden>›</span> Edit as JSON
                  </summary>
                  <div className="px-5 pb-5"><PolicySettingsForm bundle={bundle.data.name} settings={bundle.data.settings} version={bundle.data.settingsVersion} /></div>
                </details>
              ) : null}
            </section>
            <aside className="space-y-3 text-sm">
              <div className="rounded-xl bg-sidebar p-4 dark:bg-sidebar-dark">
                <p className="font-medium">How settings work</p>
                <ul className="muted mt-2 list-disc space-y-1.5 pl-4 text-xs leading-relaxed">
                  <li>Settings tune the tenant policies. Platform safety rules always stay on.</li>
                  <li>Each save creates a new version. The platform checks the values before applying them.</li>
                  <li>If someone else saved first, reload and try again.</li>
                </ul>
              </div>
              {!admin ? <Notice tone="muted">Editing needs the admin role.</Notice> : null}
              <p className="muted break-all text-xs">Settings hash <Mono>{bundle.data.settingsHash.slice(0, 16)}</Mono></p>
            </aside>
          </div>
        )
      ) : null}

      {tab === 'decisions' ? (
        <section aria-label="Policy decisions" className="space-y-4">
          <PillNav label="Filter by verdict" items={[
            { href: `/policies${withParams({}, { tab: 'decisions' })}`, label: 'All', active: !verdict },
            ...VERDICTS.map((v) => ({ href: `/policies${withParams({}, { tab: 'decisions', verdict: v })}`, label: v.charAt(0).toUpperCase() + v.slice(1), active: verdict === v })),
          ]} />
          {!decisions.ok ? <ErrorPanel error={decisions.error} context="policies.decisions" /> : decisions.data.items.length === 0 ? (
            <Empty>{verdict ? `No “${verdict}” decisions yet.` : 'No decisions yet. They appear as agents call tools.'}</Empty>
          ) : (
            <div className="panel overflow-hidden">
              <TableWrap label="Policy decisions">
                <table className="tbl">
                  <thead><tr><th scope="col" className="pl-5">When</th><th scope="col">Verdict</th><th scope="col">Action</th><th scope="col">Policy</th><th scope="col">Reason</th><th scope="col" className="pr-5 text-right">Risk</th></tr></thead>
                  <tbody>{decisions.data.items.map((d) => (
                    <tr key={d.decisionId}>
                      <td className="whitespace-nowrap pl-5"><time dateTime={d.createdAt} title={formatDateTime(d.createdAt)}>{formatRelative(d.createdAt, now)}</time></td>
                      <td><Badge value={d.verdict} /></td>
                      <td className="max-w-80 text-xs">
                        <span className="mono break-all">{d.action} {d.resource}</span>
                        <span className="muted block">{d.actor} · {phaseName(d.phase)}</span>
                      </td>
                      <td className="text-xs">{d.decidingPolicies.length ? d.decidingPolicies.map(policyName).join(', ') : <span className="muted">Default ({d.decidedBy})</span>}</td>
                      <td className="max-w-96 text-xs">{d.reason || <span className="muted">-</span>}</td>
                      <td className="pr-5 text-right tabular-nums">{d.riskScore}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </TableWrap>
            </div>
          )}
        </section>
      ) : null}
    </>
  );
}

type PolicyRow = { id: string; scope: string; description: string; phases: 'all' | string[]; shellAware: boolean };

function PolicyList({ policies }: { policies: PolicyRow[] }) {
  if (!policies.length) return <Empty>This bundle has no policies.</Empty>;
  const scopes = [...new Set([...SCOPE_ORDER, ...policies.map((p) => p.scope)])].filter((s) => policies.some((p) => p.scope === s));
  return (
    <div className="space-y-8">
      {scopes.map((scope) => {
        const rows = policies.filter((p) => p.scope === scope);
        const meta = SCOPES[scope] ?? { title: scope, hint: '' };
        return (
          <section key={scope} aria-labelledby={`h-scope-${scope}`}>
            <div className="mb-3 flex flex-wrap items-baseline gap-x-2">
              <h2 id={`h-scope-${scope}`} className="text-base">{meta.title}</h2>
              <span className="muted text-sm">{rows.length}</span>
              {meta.hint ? <p className="muted w-full text-xs sm:w-auto sm:before:mr-2 sm:before:content-['·']">{meta.hint}</p> : null}
            </div>
            <ul className="panel divide-y divide-line overflow-hidden dark:divide-line-dark">
              {rows.map((p) => (
                <li key={p.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-5 py-4">
                  <span className="icon-tile size-9" aria-hidden>{scope === 'platform' ? <Lock className="size-4" strokeWidth={1.75} /> : <Hand className="size-4" strokeWidth={1.75} />}</span>
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="text-[15px] font-medium">{policyName(p.id)}</p>
                    <p className="muted mt-0.5 text-sm leading-relaxed">{p.description}</p>
                    <p className="mono muted mt-1">{p.id}</p>
                  </div>
                  <div className="flex flex-wrap gap-1.5 sm:max-w-72 sm:justify-end">
                    {(p.phases === 'all' ? ['All phases'] : p.phases.map(phaseName)).map((ph) => <Chip key={ph}>{ph}</Chip>)}
                    {p.shellAware ? <Chip>Shell aware</Chip> : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const Chip = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex items-center rounded-full bg-bubble px-2.5 py-0.5 text-xs text-zinc-700 dark:bg-bubble-dark dark:text-zinc-300">{children}</span>
);

/** `compoundCommandFloor` → `Compound command floor`. */
const label = (k: string) => {
  const s = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** Readable view of the typed settings: scalars inline, lists as chips, maps as expandable rows. */
function SettingsView({ settings }: { settings: unknown }) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return <div className="p-5"><Empty>No settings.</Empty></div>;
  const entries = Object.entries(settings as Record<string, unknown>);
  if (!entries.length) return <div className="p-5"><Empty>No settings. Platform defaults apply.</Empty></div>;
  return (
    <dl className="divide-y divide-line dark:divide-line-dark">
      {entries.map(([k, v]) => (
        <div key={k} className="grid gap-1 px-5 py-3.5 sm:grid-cols-[14rem_minmax(0,1fr)] sm:gap-4">
          <dt className="text-sm font-medium">{label(k)}<span className="mono muted block font-normal">{k}</span></dt>
          <dd className="min-w-0 text-sm"><SettingValue value={v} /></dd>
        </div>
      ))}
    </dl>
  );
}

function SettingValue({ value }: { value: unknown }): ReactNode {
  if (value === null || value === undefined) return <span className="muted">Not set</span>;
  if (typeof value === 'boolean') return <Badge value={value ? 'on' : 'off'} tone={value ? 'ok' : 'muted'} label={value ? 'On' : 'Off'} />;
  if (typeof value === 'string' || typeof value === 'number') return <span className="mono rounded-md bg-bubble px-1.5 py-0.5 dark:bg-bubble-dark">{String(value)}</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <span className="muted">None</span>;
    return <div className="flex flex-wrap gap-1.5">{value.map((x, i) => <Chip key={i}><span className="font-mono">{typeof x === 'string' ? x : JSON.stringify(x)}</span></Chip>)}</div>;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length) return <span className="muted">None</span>;
  return (
    <details className="group">
      <summary className="cursor-pointer list-none text-sm hover:underline"><span className="inline-block transition group-open:rotate-90" aria-hidden>›</span> {entries.length} {entries.length === 1 ? 'entry' : 'entries'}</summary>
      <dl className="mt-2 space-y-2 border-l border-line pl-3 dark:border-line-dark">
        {entries.map(([k, v]) => (
          <div key={k}><dt className="text-xs font-medium">{k}</dt><dd className="mt-1"><SettingValue value={v} /></dd></div>
        ))}
      </dl>
    </details>
  );
}
