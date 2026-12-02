import Link from 'next/link';
import { ItemActions, NewVersionForm } from '@/components/knowledge/forms';
import { BackLink, Badge, DataBlock, Empty, ErrorPanel, KeyValues, Mono, Notice, PageHeader, Section, Time } from '@/components/ui';
import { hasRole } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { TENANT_WIDE_KBS, humanize, type Kb } from '@/lib/knowledge';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Knowledge item' };

const refLink = (ref: string) => (ref.startsWith('ki:') ? <Link href={`/knowledge/items/${encodeURIComponent(ref.slice(3))}`}><Mono>{ref}</Mono></Link>
  : ref.startsWith('wi:') ? <Link href={`/work/${encodeURIComponent(ref.slice(3))}`}><Mono>{ref}</Mono></Link> : <Mono>{ref}</Mono>);

export default async function KnowledgeItem({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const [r, session] = await Promise.all([settle(client.knowledge.items.get.query({ id: decodeURIComponent(id) })), getSession()]);
  if (!r.ok) return (<><BackLink href="/knowledge?tab=items" label="Knowledge items" /><ErrorPanel error={r.error} context="knowledge.items.get" /></>);
  const { item, versions, relations } = r.data;
  const current = versions.find((v) => v.version === item.currentVersion) ?? versions[0];
  const tenantWide = TENANT_WIDE_KBS.includes(item.kb as Kb);
  const canEdit = tenantWide ? hasRole(session, 'lead', 'admin') : hasRole(session, 'member', 'lead', 'approver', 'admin');
  const canApprove = hasRole(session, 'lead', 'approver', 'admin');
  const canRetire = hasRole(session, 'lead', 'admin');

  return (
    <>
      <BackLink href="/knowledge?tab=items" label="Knowledge items" />
      <PageHeader title={item.title} subtitle={<><Mono>{item.itemKey}</Mono> · {humanize(item.itemType)} · {humanize(item.kb)} / {humanize(item.sdlcDomain)}{item.projectId ? ` · ${item.projectId}` : ''}</>}
        actions={<Badge value={item.status} />} />
      {item.createdBy === 'system:stage-gate' && item.status === 'proposed' ? <Notice tone="info">Proposed by a stage gate from <Mono>{item.sourceRef ?? '-'}</Mono>. A person reviews and approves it.</Notice> : null}
      {item.status === 'draft' && item.createdBy === 'system:stage-gate' ? <Notice tone="warn">Draft created by a stage gate for a person to complete. Fill in the content, save it as proposed, then approve.</Notice> : null}

      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="space-y-6">
          <Section id="h-current" title={`Current version v${item.currentVersion}`}>
            {current ? (
              <div className="space-y-3">
                <p className="muted text-xs">{current.changeNote || 'No change note'} · {current.createdBy} · <Time iso={current.createdAt} /></p>
                <DataBlock value={current.content} label="Content" />
                <details><summary className="cursor-pointer text-sm">Retrieval text</summary><pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap text-xs">{current.body}</pre></details>
              </div>
            ) : <Empty>No versions.</Empty>}
          </Section>
          {canEdit && item.status !== 'retired' ? (
            <Section id="h-new-version" title="New version">
              <NewVersionForm itemId={item.itemId} currentVersion={item.currentVersion} title={item.title} content={current?.content ?? {}} />
            </Section>
          ) : null}
          <Section id="h-history" title="Version history">
            <ol className="space-y-2">{versions.map((v) => (
              <li key={v.version} className="rounded-lg border border-line px-3 py-2 text-sm dark:border-line-dark">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>v{v.version}</strong>
                  {item.approvedVersion === v.version ? <Badge value="approved" /> : null}
                  <span className="muted text-xs">{v.createdBy} · <Time iso={v.createdAt} /></span>
                </div>
                <p className="text-xs">{v.changeNote || <span className="muted">No change note</span>}</p>
                <p className="muted text-xs">hash <Mono>{v.contentHash.slice(0, 16)}</Mono>{v.sourceEvent ? <> · event <Mono>{v.sourceEvent}</Mono></> : null}</p>
                {v.version !== item.currentVersion ? <details><summary className="cursor-pointer text-xs">Content</summary><DataBlock value={v.content} /></details> : null}
              </li>
            ))}</ol>
          </Section>
        </div>
        <aside className="space-y-6">
          <Section id="h-actions" title="Review">
            <ItemActions itemId={item.itemId} currentVersion={item.currentVersion} approvedVersion={item.approvedVersion} status={item.status} canApprove={canApprove} canRetire={canRetire} />
          </Section>
          <Section id="h-facts" title="Details">
            <KeyValues items={[
              ['Approved', item.approvedVersion ? <>v{item.approvedVersion} by {item.approvedBy} · <Time iso={item.approvedAt} /></> : '-'],
              ['Source', item.sourceRef ? <Mono>{item.sourceRef}</Mono> : '-'],
              ['Classification', item.classification],
              ['Access roles', item.accessRoles.length ? item.accessRoles.join(', ') : 'domain matrix only'],
              ['Tags', item.tags.length ? item.tags.join(', ') : '-'],
              ['Created', <>{item.createdBy} · <Time iso={item.createdAt} /></>],
            ]} />
          </Section>
          <Section id="h-relations" title="Relations">
            {relations.outgoing.length + relations.incoming.length === 0 ? <Empty>No relations.</Empty> : (
              <ul className="space-y-1.5 text-xs">
                {relations.outgoing.map((x) => <li key={`o${x.toRef}${x.relation}`}>this <em>{humanize(x.relation)}</em> {refLink(x.toRef)}</li>)}
                {relations.incoming.map((x) => <li key={`i${x.fromRef}${x.relation}`}>{refLink(x.fromRef)} <em>{humanize(x.relation)}</em> this</li>)}
              </ul>
            )}
          </Section>
        </aside>
      </div>
    </>
  );
}
