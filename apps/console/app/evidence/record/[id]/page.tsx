import { notFound } from 'next/navigation';
import { BackLink, Badge, DataBlock, ErrorPanel, KeyValues, Mono, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Evidence record' };

export default async function EvidenceRecord({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await settle((await api()).evidence.get.query({ id }));
  if (!r.ok) {
    if (r.error.code === 'NOT_FOUND') notFound();
    return <><BackLink href="/evidence" label="Evidence" /><PageHeader title="Evidence" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={r.error} context="evidence.get" /></>;
  }
  const e = r.data;
  return (
    <>
      <BackLink href="/evidence" label="Evidence" />
      <PageHeader title={`${e.operation} · ${e.method}`} subtitle={<><Mono>{e.evidenceId}</Mono> v{e.evidenceVersion}</>} />
      <div className="space-y-6">
        <Section id="h-e" title="Record">
          <KeyValues items={[
            ['Result', <Badge key="r" value={e.result} />],
            ['Integrity', <span key="i"><Badge value={e.integrity.ok ? 'valid' : 'invalid'} /> <span className="text-xs">{e.integrity.reasons.join('; ')}</span></span>],
            ['Confidence / authority', `${e.confidence} / ${e.authority}`],
            ['Subject', `${e.subject.kind}:${e.subject.id}`],
            ['Producer', `${e.producer.principal}${e.producer.agentRunId ? ` · run ${e.producer.agentRunId}` : ''}`],
            ['Environment', `${e.environment.commit ?? '-'} · ${e.environment.runner ?? '-'} · attestation ${e.environment.sandboxAttestation ?? 'none'}`],
            ['Coverage', e.coverage ? `${e.coverage.status} (${e.coverage.examined ?? '?'} / ${e.coverage.total ?? '?'})` : '-'],
            ['Untrusted content', e.carriesUntrustedContent ? 'yes' : 'no'],
            ['Created', <Time key="c" iso={e.createdAt} />],
          ]} />
          {e.summary ? <div className="mt-4"><DataBlock label="Summary" value={e.summary} /></div> : null}
          {e.limitations.length ? <ul className="mt-3 list-disc pl-5 text-sm">{e.limitations.map((l, i) => <li key={i}><span className="mono">{l.code}</span> {l.message}</li>)}</ul> : null}
        </Section>
        <Section id="h-b" title="Bindings">
          <TableWrap label="Bindings">
            <table className="tbl">
              <thead><tr><th scope="col">Target</th><th scope="col">Role</th><th scope="col">Bound</th><th scope="col">Withdrawn</th></tr></thead>
              <tbody>{e.bindings.map((b, i) => (
                <tr key={i}><td className="mono">{b.targetKind}:{b.targetId}</td><td>{b.role}</td><td><Time iso={b.boundAt} /></td><td>{b.withdrawnAt ? <><Time iso={b.withdrawnAt} /> {b.withdrawnReason}</> : '-'}</td></tr>
              ))}</tbody>
            </table>
          </TableWrap>
        </Section>
        <Section id="h-a" title="Artifacts">
          <ul className="space-y-1 text-sm">{e.artifacts.map((a) => <li key={a.sha256}><Badge value={a.role} tone="info" /> <Mono>{a.sha256}</Mono> {a.contentType ?? ''}</li>)}</ul>
          {e.params && Object.keys(e.params).length ? <div className="mt-3"><DataBlock label="Params" value={e.params} /></div> : null}
        </Section>
      </div>
    </>
  );
}
