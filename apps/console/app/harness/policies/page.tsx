import Link from 'next/link';
import { Badge, ErrorPanel, KeyValues, Level, Mono, Section, TableWrap } from '@/components/ui';
import { settle } from '@/lib/errors';
import { APPROVAL_LABEL, ROW_GROUP_LABEL, approvalTone, verdictTone } from '@/lib/harness';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Harness · tool policies' };

export default async function HarnessPolicies() {
  const client = await api();
  const [matrix, points] = await Promise.all([settle(client.harness.policyMatrix.query()), settle(client.harness.approvalPoints.query()) ]);
  return (
    <div className="space-y-6">
      <Section id="h-matrix" title="Tool policies per risk tier" actions={<Link href="/policies" className="text-sm">Policy bundle & settings →</Link>}>
        {!matrix.ok ? <ErrorPanel error={matrix.error} context="harness.policyMatrix" /> : (
          <div className="space-y-3">
            <p className="muted text-sm">Computed by running the code-defined policies of bundle <Mono>{matrix.data.bundleVersion}</Mono> with your tenant&apos;s settings at each tier&apos;s maximum autonomy. <em>Abstain</em> = this policy does not decide; other policies and the default verdict (<strong>{matrix.data.limits.defaultVerdict}</strong>) apply. Shell commands are additionally analysed by the Rust guard; the strictest verdict wins.</p>
            <TableWrap label="Tool policy matrix">
              <table className="tbl">
                <thead><tr><th scope="col">Tool call / effect</th>{matrix.data.tiers.map((t) => <th key={t.tier} scope="col"><Level value={t.tier} /> <span className="normal-case">≤ {t.maxAutonomy}</span></th>)}</tr></thead>
                <tbody>
                  {Object.keys(ROW_GROUP_LABEL).flatMap((g) => {
                    const rows = matrix.data.rows.filter((r) => r.group === g);
                    if (!rows.length) return [];
                    return [
                      <tr key={`g-${g}`}><th colSpan={matrix.data.tiers.length + 1} scope="colgroup" className="bg-zinc-50 dark:bg-zinc-800/50">{ROW_GROUP_LABEL[g]}</th></tr>,
                      ...rows.map((r) => (
                        <tr key={r.key}>
                          <th scope="row" className="text-left text-sm font-medium normal-case tracking-normal">{r.label}</th>
                          {r.cells.map((c) => <td key={c.tier} title={`${c.policyId}: ${c.reason}`}><Badge value={c.verdict} tone={verdictTone(c.verdict)} label={c.verdict} /><span className="sr-only"> — {c.reason}</span></td>)}
                        </tr>
                      )),
                    ];
                  })}
                </tbody>
              </table>
            </TableWrap>
            <div className="grid gap-4 lg:grid-cols-3">
              <div className="card">
                <h3 className="mb-2">Transforms</h3>
                {matrix.data.transforms.map((t) => <p key={t.policyId} className="text-sm"><Badge value={t.enabled ? 'transform' : 'disabled'} tone={t.enabled ? 'info' : 'muted'} label={t.enabled ? 'transform' : 'off'} /> <Mono>{t.policyId}</Mono> on {t.phases.join(', ')}<span className="muted block text-xs">{t.description}</span></p>)}
              </div>
              <div className="card">
                <h3 className="mb-2">Limits</h3>
                <KeyValues items={[
                  ['Max tool calls / session', matrix.data.limits.maxToolCallsPerSession], ['Session risk ask threshold', matrix.data.limits.sessionRiskAskThreshold],
                  ['Budget ask at', `${matrix.data.limits.budgetAskAtPct}%`], ['Compound command floor', matrix.data.limits.compoundCommandFloor ?? 'none'],
                ]} />
              </div>
              <div className="card">
                <h3 className="mb-2">Egress</h3>
                <p className="text-sm">Cloud metadata endpoints are always denied; after a secret was seen in a session, new egress needs approval.</p>
                <ul className="mono mt-2 max-h-40 space-y-0.5 overflow-y-auto">{matrix.data.egress.allowRules.map((r) => <li key={r}>{r}</li>)}</ul>
              </div>
            </div>
            <details className="card">
              <summary className="cursor-pointer text-sm font-semibold">Capabilities per agent role (intent anchoring: outside ⇒ ask)</summary>
              <TableWrap label="Role capabilities">
                <table className="tbl mt-2"><tbody>{Object.entries(matrix.data.roleCapabilities).map(([role, caps]) => <tr key={role}><th scope="row" className="text-left">{role}</th><td className="mono">{caps.join(' ')}</td></tr>)}</tbody></table>
              </TableWrap>
            </details>
          </div>
        )}
      </Section>

      <Section id="h-approvals" title="Human approval points">
        {!points.ok ? <ErrorPanel error={points.error} context="harness.approvalPoints" /> : (
          <div className="space-y-3">
            <p className="muted text-sm">Where the Inbox requires a human decision, per risk tier. <em>Rule</em> = decided automatically by a typed rule; <em>2 humans</em> = two distinct approvers; <em>n/a</em> = not applicable or denied outright.</p>
            <TableWrap label="Approval points">
              <table className="tbl">
                <thead><tr><th scope="col">Decision point</th>{(['T0', 'T1', 'T2', 'T3', 'T4'] as const).map((t) => <th key={t} scope="col"><Level value={t} /></th>)}<th scope="col">Source</th></tr></thead>
                <tbody>{points.data.points.map((p) => (
                  <tr key={p.key}>
                    <th scope="row" className="text-left text-sm font-medium normal-case tracking-normal">{p.label}<span className="muted block text-xs font-normal">{p.detail}</span></th>
                    {(['T0', 'T1', 'T2', 'T3', 'T4'] as const).map((t) => <td key={t}><Badge value={p.tiers[t]} tone={approvalTone(p.tiers[t])} label={APPROVAL_LABEL[p.tiers[t]] ?? p.tiers[t]} /></td>)}
                    <td className="mono">{p.source}</td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          </div>
        )}
      </Section>
    </div>
  );
}
