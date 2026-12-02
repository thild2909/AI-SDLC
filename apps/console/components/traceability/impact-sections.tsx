/**
 * Server sections of the traceability page for one work item: change impact (Knowledge Graph dependents, or the
 * risk-tier heuristic when the graph has no data — labelled) and direct design → code → module / component links.
 */
import Link from 'next/link';
import { Badge, ErrorPanel, Mono, Notice, Section } from '@/components/ui';
import { settle } from '@/lib/errors';
import {
  AFFECTED_LABEL, buildDesignCodeGraph, buildImpactGraph, shortKey, unlinkedDesigns,
  type DesignCodeView, type ImpactAffected, type ImpactReport,
} from '@/lib/impact';
import { api } from '@/lib/server/trpc';
import { TraceFlowGraph, FLOW_NH, FLOW_NW } from './trace-flow-graph';

const LAYOUT = { nodeWidth: FLOW_NW, nodeHeight: FLOW_NH, gapX: 70, gapY: 14, pad: 20 };
const RADIUS_TONE = { low: 'ok', medium: 'warn', high: 'bad' } as const;

export async function ImpactSection({ workItemId }: { workItemId: string }) {
  const client = await api();
  const res = await settle(client.traceability.impact.query({ workItemId }));
  if (!res.ok) return <Section title="Change impact" id="impact"><ErrorPanel error={res.error} context="traceability.impact" /></Section>;
  const r = res.data as unknown as ImpactReport;
  const graph = r.basis === 'graph' ? buildImpactGraph(r, { layout: LAYOUT }) : null;
  const sets = (Object.keys(AFFECTED_LABEL) as Array<keyof ImpactAffected>).filter((k) => r.affected[k].length);
  return (
    <Section title="Change impact" id="impact" actions={
      <span className="flex flex-wrap items-center gap-1.5">
        <Badge value={r.basis} tone={r.basis === 'graph' ? 'info' : 'muted'} label={r.basis === 'graph' ? 'from knowledge graph' : 'heuristic'} />
        {r.graphBlastRadius ? <Badge value={r.graphBlastRadius} tone={RADIUS_TONE[r.graphBlastRadius]} label={`blast radius ${r.graphBlastRadius}`} /> : null}
      </span>
    }>
      {r.basis === 'heuristic' ? (
        <Notice tone="info" className="mb-3">
          The knowledge graph has no data for this change ({r.reason ?? 'no reason given'}). Approvals use the risk-tier estimate instead.
        </Notice>
      ) : null}
      <p className="muted mb-3 text-sm">
        Seeds: {r.seeds.length ? r.seeds.map((s, n) => <span key={`${s.kind}${s.key}`}>{n ? ', ' : ''}<Mono title={s.key}>{s.label || shortKey(s.key)}</Mono>{s.found ? null : <span className="text-xs"> (not in graph)</span>}</span>) : 'none'}.
      </p>
      {sets.length ? (
        <dl className="mb-4 grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[10rem_minmax(0,1fr)]">
          {sets.map((k) => (
            <div key={k} className="contents">
              <dt className="muted">{AFFECTED_LABEL[k]} ({r.affected[k].length})</dt>
              <dd className="break-words">
                {k === 'workItems'
                  ? r.affected.workItems.map((w, n) => <span key={w}>{n ? ', ' : ''}<Link href={`/work/${encodeURIComponent(w)}`}><Mono>{w}</Mono></Link></span>)
                  : r.affected[k].slice(0, 30).map((x, n) => <span key={x}>{n ? ', ' : ''}<Mono title={x}>{shortKey(x)}</Mono></span>)}
                {k !== 'workItems' && r.affected[k].length > 30 ? <span className="muted"> and {r.affected[k].length - 30} more</span> : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : r.basis === 'graph' ? <p className="mb-3 text-sm">Nothing in the graph depends on what this change touches.</p> : null}
      {graph && graph.nodes.length > 1 ? <TraceFlowGraph graph={graph} label={`Impact graph of ${workItemId}`} /> : null}
    </Section>
  );
}

export async function DesignCodeSection({ workItemId }: { workItemId: string }) {
  const client = await api();
  const res = await settle(client.traceability.designCode.query({ workItemId }));
  if (!res.ok) return <Section title="Design → code" id="design-code"><ErrorPanel error={res.error} context="traceability.designCode" /></Section>;
  const v = res.data as unknown as DesignCodeView;
  const orphans = unlinkedDesigns(v);
  const graph = buildDesignCodeGraph(v, { layout: LAYOUT });
  return (
    <Section title="Design → code" id="design-code">
      {!v.designs.length && !v.changes.length ? <p className="muted text-sm">No design artifacts or merged changes yet.</p> : (
        <>
          <ul className="mb-3 space-y-1 text-sm">
            {v.links.map((l) => {
              const d = v.designs.find((x) => x.evidenceId === l.designEvidenceId);
              const c = v.changes.find((x) => x.ref === l.changeRef);
              return (
                <li key={`${l.designEvidenceId}-${l.changeRef}`}>
                  <Mono>{d?.schema ?? 'design'}</Mono> {d?.title} → {c?.url ? <a href={c.url} target="_blank" rel="noreferrer"><Mono>{c.number ? `PR #${c.number}` : c.sha.slice(0, 10)}</Mono></a> : <Mono>{l.changeRef}</Mono>}{' '}
                  <Badge value={l.basis} tone={l.basis === 'ownership' ? 'ok' : 'muted'} label={l.basis === 'ownership' ? `owns ${l.files.length} changed file(s)` : 'same story'} />
                </li>
              );
            })}
            {orphans.map((d) => <li key={d.evidenceId}><Mono>{d.schema}</Mono> {d.title} <Badge value="gap" tone="warn" label="no linked code change" /></li>)}
            {v.changes.length === 0 ? <li className="muted">No merged pull request yet.</li> : null}
          </ul>
          {graph.nodes.length > 1 ? <TraceFlowGraph graph={graph} label={`Design to code graph of ${workItemId}`} /> : null}
        </>
      )}
    </Section>
  );
}
