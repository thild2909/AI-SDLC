'use client';
/** API tokens / service accounts: create (token shown once), scopes, expiry, last used, revoke. */
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Mono, Section, TableWrap, Time } from '@/components/ui';
import { ROLE_OPTIONS, tokenTone } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import { ConfirmButton, QueryState, ShownOnce } from './shared';

export function TokensTab() {
  const utils = trpc.useUtils();
  const tokens = trpc.admin.tokens.list.useQuery();
  const users = trpc.admin.users.list.useQuery();
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null);
  const [owner, setOwner] = useState<'new' | string>('new');
  const create = trpc.admin.tokens.create.useMutation({ onSuccess: (r) => { setShown({ name: r.name, token: r.token }); void utils.admin.tokens.list.invalidate(); void utils.admin.users.list.invalidate(); } });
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

  return (
    <div className="space-y-6">
      <Section id="h-newtoken" title="Create an API token">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="Create API token">
          <label className="flex flex-col gap-1">Token name <input name="name" required maxLength={120} placeholder="ci-pipeline" /></label>
          <label className="flex flex-col gap-1">Owner
            <select value={owner} onChange={(e) => setOwner(e.target.value)}>
              <option value="new">New service account…</option>
              {(users.data?.items ?? []).filter((u) => u.status === 'active').map((u) => <option key={u.userId} value={u.userId}>{u.displayName}{u.kind === 'service_account' ? ' (service account)' : ''}</option>)}
            </select>
          </label>
          {owner === 'new' ? <label className="flex flex-col gap-1">Service account name <input name="serviceAccountName" required maxLength={120} placeholder="CI bot" /></label> : null}
          <label className="flex flex-col gap-1">Expires
            <select name="expires" defaultValue="90"><option value="7">in 7 days</option><option value="30">in 30 days</option><option value="90">in 90 days</option><option value="365">in 1 year</option><option value="never">never</option></select>
          </label>
          <fieldset className="sm:col-span-2">
            <legend className="mb-1 text-sm">Scopes (roles; effective scopes never exceed the owner&apos;s roles)</legend>
            <div className="flex flex-wrap gap-3">{ROLE_OPTIONS.map((r) => <label key={r} className="inline-flex items-center gap-1 text-sm"><input type="checkbox" name={`scope-${r}`} defaultChecked={r === 'member'} />{r}</label>)}</div>
          </fieldset>
          <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={create.isPending}>Create token</button><MutationStatus error={create.error} pending={create.isPending} /></div>
        </form>
        {shown ? <div className="mt-3"><ShownOnce label={`API token “${shown.name}” (use as Authorization: Bearer …)`} value={shown.token} onDismiss={() => setShown(null)} /></div> : null}
      </Section>
      <Section id="h-tokens" title="Tokens">
        <MutationStatus error={revoke.error} pending={revoke.isPending} />
        <QueryState q={tokens} label="admin.tokens.list">
          {(d) => d.items.length === 0 ? <Empty>No API tokens.</Empty> : (
            <TableWrap label="API tokens">
              <table className="tbl">
                <thead><tr><th scope="col">Name</th><th scope="col">Owner</th><th scope="col">Scopes</th><th scope="col">Status</th><th scope="col">Expires</th><th scope="col">Last used</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{d.items.map((t) => (
                  <tr key={t.tokenId}>
                    <td><div className="font-medium">{t.name}</div><Mono>{t.displayPrefix}</Mono></td>
                    <td className="text-sm">{t.ownerName}<div className="muted text-xs">{t.ownerKind === 'service_account' ? 'service account' : 'user'}</div></td>
                    <td className="text-xs">{t.scopes.join(', ')}</td>
                    <td><Badge value={t.status} tone={tokenTone(t.status)} /></td>
                    <td>{t.expiresAt ? <Time iso={t.expiresAt} /> : <span className="muted">never</span>}</td>
                    <td><Time iso={t.lastUsedAt} /></td>
                    <td className="text-right">{t.status === 'active' ? <ConfirmButton label="Revoke" confirmLabel="Revoke now" onConfirm={() => revoke.mutate({ id: t.tokenId })} /> : null}</td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          )}
        </QueryState>
      </Section>
    </div>
  );
}
