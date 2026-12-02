import Link from 'next/link';
import { PromptLogSettingsForm } from '@/components/context-models/prompt-log-settings';
import { Forbidden } from '@/components/forbidden';
import { Badge, BackLink, Empty, ErrorPanel, KeyValues, Mono, Notice, PageHeader, Panel, TableWrap, Time } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { first, withParams, type SearchParams } from '@/lib/params';
import { can, routeRequirement } from '@/lib/permissions';
import { PROMPT_LOG_FILTERS, promptLogQuery, type PromptLogDetail, type PromptLogPage, type PromptLogSettings } from '@/lib/prompt-logs';
import { GatewayError, gatewayConnection, promptLogApi } from '@/lib/server/prompt-logs';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Prompt logs' };

const FILTER_LABELS: Record<(typeof PROMPT_LOG_FILTERS)[number], string> = { taskId: 'Task', runId: 'Run', traceId: 'Trace', requestId: 'Request', projectId: 'Project' };
const LOG_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

function gatewayProblem(e: unknown, what: string) {
  if (e instanceof GatewayError && e.status === 503) return <Notice tone="warn"><strong>Model gateway not connected.</strong> {e.message}.</Notice>;
  if (e instanceof GatewayError) return <Notice tone="bad">{what}: {e.message} (HTTP {e.status})</Notice>;
  return <ErrorPanel error={describeError(e)} context={what} />;
}

/**
 * Model gateway prompt/completion log (opt-in per tenant, off by default; never for zero-data-retention tenants).
 * Entries are stored redacted (secrets + PII), truncated and sealed; opening one decrypts it on the gateway. Admins only:
 * the console checks the platform-verified session, the gateway admin API only accepts the console's service token.
 */
export default async function PromptLogs({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const session = await getVerifiedSession();
  const header = <PageHeader title="Prompt logs" subtitle="Redacted prompts and completions of model calls, when the tenant has opted in." actions={<Link className="btn-secondary" href="/context-models?tab=models">Context &amp; Models</Link>} />;
  if (!can(session, 'models.promptlogs.read')) return <>{header}<Forbidden title="Admins only" need={routeRequirement('/context-models/prompt-logs')} roles={session?.roles} /></>;
  const conn = gatewayConnection();
  if (conn.state !== 'configured') return <>{header}<Notice tone="warn"><strong>Model gateway not connected.</strong> {conn.reason}.</Notice></>;
  const id = first(sp.id);
  if (id && LOG_ID_RE.test(id)) return <>{header}<Entry id={id} session={session} back={withParams(sp, { id: undefined })} /></>;
  const flat = Object.fromEntries(Object.entries(sp).map(([k, v]) => [k, first(v)]));
  const q = promptLogQuery(flat);

  let settings: PromptLogSettings | null = null; let settingsError: unknown = null;
  let page: PromptLogPage | null = null; let listError: unknown = null;
  await Promise.all([
    promptLogApi.settings(session).then((s) => { settings = s; }, (e: unknown) => { settingsError = e; }),
    promptLogApi.list(session, q).then((p) => { page = p; }, (e: unknown) => { listError = e; }),
  ]);
  const s = settings as PromptLogSettings | null; const p = page as PromptLogPage | null;
  return (
    <>
      {header}
      <div className="space-y-6">
        <Panel id="h-settings" title="Logging for this tenant"
          description="Off by default. Logged content is redacted again (secrets + PII) regardless of the tenant's model-call redaction, truncated, encrypted and purged after the retention period."
          actions={s ? <><Badge value={s.active ? 'active' : 'inactive'} tone={s.active ? 'ok' : 'muted'} />{s.source ? <Badge value={`source: ${s.source}`} tone="info" /> : null}</> : null}>
          {settingsError ? gatewayProblem(settingsError, 'Prompt log settings') : !s ? <Notice tone="warn">This model gateway build has no prompt log settings API yet.</Notice> : <>
            {s.blockedReason ? <Notice tone="warn" className="mb-3">Logging is blocked: <Mono>{s.blockedReason}</Mono> (zero-data-retention tenants are never logged).</Notice> : null}
            <PromptLogSettingsForm initial={{ enabled: s.enabled, sampleRate: s.sampleRate ?? 1, maxChars: s.maxChars ?? 20000, retentionDays: s.retentionDays ?? 7 }} />
            {s.updatedBy ? <p className="muted mt-2 text-xs">Last changed by {s.updatedBy} <Time iso={s.updatedAt} /></p> : null}
          </>}
        </Panel>

        <form className="flex flex-wrap items-end gap-3" aria-label="Filter prompt logs">
          {PROMPT_LOG_FILTERS.map((f) => <label key={f} className="flex flex-col gap-1 text-xs">{FILTER_LABELS[f]} <input name={f} defaultValue={q[f]} maxLength={200} className="w-40" /></label>)}
          <button className="btn-secondary">Filter</button>
        </form>

        <Panel id="h-logs" title="Calls" flush description="Newest first. Open an entry to read the redacted conversation.">
          {listError ? <div className="p-5">{gatewayProblem(listError, 'Prompt log list')}</div>
            : !p ? <div className="p-5"><Notice tone="warn">This model gateway build does not serve prompt logs yet (<code className="mono">GET /admin/prompt-logs</code>).</Notice></div>
              : p.items.length === 0 ? <div className="p-5"><Empty>No logged calls{Object.keys(q).length ? ' match these filters' : ''}. Logging must be enabled for the tenant.</Empty></div> : (
                <TableWrap label="Prompt log entries"><table className="tbl">
                  <thead><tr><th scope="col">When</th><th scope="col">Model</th><th scope="col">Status</th><th scope="col">Attribution</th><th scope="col" className="text-right">Prompt / completion chars</th><th scope="col">Flags</th></tr></thead>
                  <tbody>{p.items.map((r) => (
                    <tr key={r.logId}>
                      <td><Link href={`/context-models/prompt-logs${withParams(sp, { id: r.logId })}`}><Time iso={r.createdAt} /></Link><span className="muted block text-xs">{r.endpoint}{r.stream ? ' · stream' : ''}</span></td>
                      <td className="text-xs">{r.requestedModel}{r.deployment ? <span className="muted block">{r.deployment}</span> : null}</td>
                      <td><Badge value={r.status} /></td>
                      <td className="text-xs">{r.agentRole ? <span className="block">{r.agentRole}</span> : null}{r.taskId ? <Link href={`/context-models/prompt-logs${withParams({}, { taskId: r.taskId })}`} className="block"><Mono>{r.taskId}</Mono></Link> : null}{!r.agentRole && !r.taskId ? <span className="muted">-</span> : null}</td>
                      <td className="text-right tabular-nums text-xs">{r.promptChars.toLocaleString()} / {r.completionChars.toLocaleString()}</td>
                      <td className="text-xs">{r.truncated ? <Badge value="truncated" tone="warn" /> : null} {r.redactions ? <Badge value={`${r.redactions} redacted`} tone="info" /> : null}</td>
                    </tr>
                  ))}</tbody>
                </table></TableWrap>
              )}
          {p?.nextBefore ? <div className="border-t border-line p-3 text-right dark:border-line-dark"><Link className="btn-secondary" href={`/context-models/prompt-logs${withParams(sp, { before: p.nextBefore, id: undefined })}`}>Older</Link></div> : null}
        </Panel>
      </div>
    </>
  );
}

async function Entry({ id, session, back }: { id: string; session: Awaited<ReturnType<typeof getVerifiedSession>>; back: string }) {
  let d: PromptLogDetail | null;
  try { d = await promptLogApi.get(session, id); } catch (e) {
    if (e instanceof GatewayError && e.status === 404) d = null; else return gatewayProblem(e, 'Prompt log entry');
  }
  const backLink = <BackLink href={`/context-models/prompt-logs${back}`} label="Prompt logs" />;
  if (!d) return <>{backLink}<Empty>Entry {id} not found (expired entries are purged).</Empty></>;
  const m = d.meta;
  return (
    <div className="space-y-6">
      {backLink}
      <Panel id="h-entry" title={<Mono>{m.requestId}</Mono>} description={`${m.endpoint} · ${m.requestedModel}`} actions={<Badge value={m.status} />}>
        <KeyValues items={[
          ['Logged', <Time key="c" iso={m.createdAt} />], ['Expires', <Time key="e" iso={m.expiresAt} />], ['Deployment', m.deployment ?? '-'],
          ['Agent role', m.agentRole ?? '-'], ['Task', m.taskId ? <Mono key="t">{m.taskId}</Mono> : '-'], ['Run', m.runId ? <Mono key="r">{m.runId}</Mono> : '-'],
          ['Project', m.projectId ?? '-'], ['Trace', m.traceId ? <Mono key="tr">{m.traceId}</Mono> : '-'],
          ['Size', `${m.promptChars.toLocaleString()} prompt / ${m.completionChars.toLocaleString()} completion characters${m.truncated ? ' (truncated)' : ''}`],
          ['Redactions', String(m.redactions)],
        ]} />
      </Panel>
      <Notice tone="info">Logged content is untrusted data (prompts can contain tool and web output). It is shown as plain text and never interpreted.</Notice>
      <Panel id="h-conv" title="Conversation">
        <ol className="space-y-3">
          {d.system ? <li><p className="eyebrow mb-1">system</p><pre className="max-h-80 overflow-auto rounded-lg border border-line bg-zinc-50 p-3 font-mono text-xs whitespace-pre-wrap break-words dark:border-line-dark dark:bg-page-dark">{d.system}</pre></li> : null}
          {d.messages.map((msg, i) => (
            <li key={i}>
              <p className="eyebrow mb-1">{msg.role}{msg.omitted.length ? <span className="muted normal-case"> · omitted: {msg.omitted.join(', ')}</span> : null}</p>
              <pre className="max-h-80 overflow-auto rounded-lg border border-line bg-zinc-50 p-3 font-mono text-xs whitespace-pre-wrap break-words dark:border-line-dark dark:bg-page-dark">{msg.text}</pre>
            </li>
          ))}
          {d.messages.length === 0 && !d.system ? <Empty>No request messages stored.</Empty> : null}
        </ol>
      </Panel>
      <Panel id="h-completion" title="Completion">
        {d.completion === null ? <Empty>No completion stored (failed call, or the stream produced no text).</Empty>
          : <pre className="max-h-[32rem] overflow-auto rounded-lg border border-line bg-zinc-50 p-3 font-mono text-xs whitespace-pre-wrap break-words dark:border-line-dark dark:bg-page-dark">{d.completion}</pre>}
      </Panel>
    </div>
  );
}
