import { PolicySettingsForm } from '@/components/policies/settings-form';
import { Badge, DataBlock, Empty, ErrorPanel, KeyValues, Mono, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { isAdmin } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { firstOf, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Policies' };

const VERDICTS = ['allow', 'ask', 'deny', 'transform'] as const;

export default async function Policies({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const verdict = firstOf(sp.verdict, VERDICTS);
  const client = await api();
  const [bundle, decisions, session] = await Promise.all([
    settle(client.policies.get.query({ bundle: 'msn-default' })),
    settle(client.policies.decisions.query({ ...(verdict ? { verdict } : {}), limit: 50 })),
    getSession(),
  ]);
  const admin = isAdmin(session);
  return (
    <>
      <PageHeader title="Policies" subtitle="Policies are typed code (no YAML). Tenants tune typed parameters only; platform-scope safety policies cannot be disabled." />
      <div className="space-y-6">
        {!bundle.ok ? <ErrorPanel error={bundle.error} context="policies.get" /> : (
          <>
            <Section id="h-bundle" title={`Bundle ${bundle.data.name}`}>
              <KeyValues items={[
                ['Version', `${bundle.data.version} (${bundle.data.bundleVersion})`],
                ['Settings version', bundle.data.settingsVersion],
                ['Settings hash', <Mono key="h">{bundle.data.settingsHash}</Mono>],
                ['Last updated', bundle.data.updatedAt ? <span key="u"><Time iso={bundle.data.updatedAt} /> by {bundle.data.updatedBy}</span> : 'defaults (never changed)'],
              ]} />
              <h3 className="mb-2 mt-4">Policies ({bundle.data.policies.length})</h3>
              <TableWrap label="Policies">
                <table className="tbl">
                  <thead><tr><th scope="col">Id</th><th scope="col">Scope</th><th scope="col">Phases</th><th scope="col">Description</th></tr></thead>
                  <tbody>{bundle.data.policies.map((p) => (
                    <tr key={p.id}>
                      <td className="mono">{p.id}{p.shellAware ? <div><Badge value="info" tone="info" label="shell-aware" /></div> : null}</td>
                      <td><Badge value={p.scope} tone={p.scope === 'platform' ? 'bad' : 'muted'} label={humanize(p.scope)} /></td>
                      <td className="text-xs">{p.phases === 'all' ? 'all' : p.phases.join(', ')}</td>
                      <td className="text-sm">{p.description}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </TableWrap>
            </Section>
            <Section id="h-settings" title="Settings (typed parameters)">
              {admin ? <PolicySettingsForm bundle={bundle.data.name} settings={bundle.data.settings} version={bundle.data.settingsVersion} /> : (
                <div className="space-y-3"><Notice tone="muted">Read-only — editing requires the admin role.</Notice><DataBlock value={bundle.data.settings} /></div>
              )}
            </Section>
          </>
        )}
        <Section id="h-dec" title="Recent decisions" actions={
          <form className="flex items-end gap-2"><label className="flex flex-col gap-1">Verdict
            <select name="verdict" defaultValue={verdict ?? ''}><option value="">All</option>{VERDICTS.map((v) => <option key={v}>{v}</option>)}</select></label>
            <button className="btn-secondary">Filter</button></form>
        }>
          {!decisions.ok ? <ErrorPanel error={decisions.error} context="policies.decisions" /> : decisions.data.items.length === 0 ? <Empty>No decisions recorded.</Empty> : (
            <TableWrap label="Policy decisions">
              <table className="tbl">
                <thead><tr><th scope="col">When</th><th scope="col">Verdict</th><th scope="col">Phase</th><th scope="col">Actor → resource</th><th scope="col">Deciding policies</th><th scope="col">Reason</th><th scope="col">Risk</th></tr></thead>
                <tbody>{decisions.data.items.map((d) => (
                  <tr key={d.decisionId}>
                    <td><Time iso={d.createdAt} /></td>
                    <td><Badge value={d.verdict} /> <span className="muted text-xs">{d.decidedBy}</span></td>
                    <td className="mono">{d.phase}</td>
                    <td className="text-xs"><span className="mono">{d.actor}</span> → <span className="mono break-all">{d.action} {d.resource}</span></td>
                    <td className="mono">{d.decidingPolicies.join(', ') || '—'}</td>
                    <td className="text-xs">{d.reason}</td>
                    <td className="tabular-nums">{d.riskScore}</td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          )}
        </Section>
      </div>
    </>
  );
}
