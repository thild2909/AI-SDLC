'use client';
/** API tokens / service accounts: create (token shown once), scopes, expiry, last used, revoke. */
import { Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Mono, Panel, StatTile, TableWrap, Time } from '@/components/ui';
import { ROLE_OPTIONS, tokenTone } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import { ConfirmButton, Drawer, QueryState, RolePicker, ShownOnce } from './shared';

export function TokensTab() {
  const utils = trpc.useUtils();
  const tokens = trpc.admin.tokens.list.useQuery();
  const users = trpc.admin.users.list.useQuery();
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null);
  const [owner, setOwner] = useState<'new' | string>('new');
  const [creating, setCreating] = useState(false);
  const create = trpc.admin.tokens.create.useMutation({ onSuccess: (r) => { setShown({ name: r.name, token: r.token }); setCreating(false); void utils.admin.tokens.list.invalidate(); void utils.admin.users.list.invalidate(); } });
  const revoke = trpc.admin.tokens.revoke.useMutation({ onSuccess: () => void utils.admin.tokens.list.invalidate() });

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const scopes = ROLE_OPTIONS.filter((r) => f.get(`scope-${r}`) === 'on');
    const days = String(f.get('expires') ?? '90');
    create.mutate({
      name: String(f.get('name') ?? ''), scopes, expiresInDays: days === 'never' ? null : Number(days),
      ...(owner === 'new' ? { serviceAccountName: String(f.get('serviceAccountName') ?? '') } : { ownerUserId: owner }),
    });
    e.currentTarget.reset();
  }

  const items = tokens.data?.items ?? [];
  return (
    <div className="space-y-6">
      {tokens.data ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <StatTile label="Active tokens" value={items.filter((t) => t.status === 'active').length} />
          <StatTile label="Expiring in 14 days" value={items.filter((t) => t.status === 'active' && t.expiresAt && Date.parse(t.expiresAt) - Date.now() < 14 * 864e5).length} />
          <StatTile label="Never used" value={items.filter((t) => t.status === 'active' && !t.lastUsedAt).length} />
        </div>
      ) : null}

      <Drawer open={creating} title="New API token" onClose={() => setCreating(false)}>
        <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2" aria-label="Create API token">
          <label className="flex flex-col gap-1 text-sm">Name <input name="name" required maxLength={120} placeholder="ci-pipeline" /></label>
          <label className="flex flex-col gap-1 text-sm">Owner
            <select value={owner} onChange={(e) => setOwner(e.target.value)}>
              <option value="new">New service account…</option>
              {(users.data?.items ?? []).filter((u) => u.status === 'active').map((u) => <option key={u.userId} value={u.userId}>{u.displayName}{u.kind === 'service_account' ? ' (service account)' : ''}</option>)}
            </select>
          </label>
          {owner === 'new' ? <label className="flex flex-col gap-1 text-sm">Service account name <input name="serviceAccountName" required maxLength={120} placeholder="CI bot" /></label> : null}
          <label className="flex flex-col gap-1 text-sm">Expires
            <select name="expires" defaultValue="90"><option value="7">In 7 days</option><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In 1 year</option><option value="never">Never</option></select>
          </label>
          <fieldset className="sm:col-span-2">
            <legend className="mb-2 text-sm">Scopes <span className="muted text-xs">(never more than the owner&apos;s roles)</span></legend>
            <RolePicker name="scope" options={ROLE_OPTIONS} defaults={['member']} />
          </fieldset>
          <div className="flex items-center gap-3 sm:col-span-2"><button className="btn" disabled={create.isPending}>Create token</button><MutationStatus error={create.error} pending={create.isPending} /></div>
        </form>
      </Drawer>
      {shown ? <ShownOnce label={`API token “${shown.name}”. Send it as Authorization: Bearer <token>.`} value={shown.token} onDismiss={() => setShown(null)} /> : null}

      <Panel id="h-tokens" title="Tokens" flush actions={!creating ? <button type="button" className="btn" onClick={() => setCreating(true)}><Plus className="size-4" aria-hidden />New token</button> : null}>
        <div className="px-5 empty:hidden"><MutationStatus error={revoke.error} pending={revoke.isPending} /></div>
        <QueryState q={tokens} label="admin.tokens.list">
          {(d) => d.items.length === 0 ? <div className="p-5"><Empty>No API tokens yet.</Empty></div> : (
            <TableWrap label="API tokens">
              <table className="tbl">
                <thead><tr><th scope="col">Name</th><th scope="col">Owner</th><th scope="col">Scopes</th><th scope="col">Status</th><th scope="col">Expires</th><th scope="col">Last used</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{d.items.map((t) => (
                  <tr key={t.tokenId} className={t.status === 'active' ? '' : 'opacity-60'}>
                    <td><div className="font-medium">{t.name}</div><Mono>{t.displayPrefix}</Mono></td>
                    <td className="text-sm">{t.ownerName}<div className="muted text-xs">{t.ownerKind === 'service_account' ? 'Service account' : 'User'}</div></td>
                    <td><div className="flex flex-wrap gap-1">{t.scopes.map((sc) => <span key={sc} className="rounded-md bg-bubble px-1.5 py-0.5 text-xs dark:bg-bubble-dark">{sc}</span>)}</div></td>
                    <td><Badge value={t.status} tone={tokenTone(t.status)} /></td>
                    <td className="text-xs">{t.expiresAt ? <Time iso={t.expiresAt} /> : <span className="muted">Never</span>}</td>
                    <td className="text-xs">{t.lastUsedAt ? <Time iso={t.lastUsedAt} /> : <span className="muted">Never</span>}</td>
                    <td className="text-right">{t.status === 'active' ? <ConfirmButton label="Revoke" confirmLabel="Revoke now" onConfirm={() => revoke.mutate({ id: t.tokenId })} /> : null}</td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          )}
        </QueryState>
      </Panel>
    </div>
  );
}
