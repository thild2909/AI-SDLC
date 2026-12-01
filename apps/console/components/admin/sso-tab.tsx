'use client';
/** SSO / OIDC configuration: provider, write-only client secret, claims mapping (JSON, validated by the platform), session policy, test login. */
import { useEffect, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, KeyValues, Panel, Time } from '@/components/ui';
import { buildSsoInput, DEFAULT_CLAIMS_MAPPING, type SsoFormValues } from '@/lib/admin';
import { trpc } from '@/lib/trpc/react';
import { QueryState } from './shared';

export function SsoTab() {
  const utils = trpc.useUtils();
  const q = trpc.admin.sso.get.useQuery();
  const put = trpc.admin.sso.put.useMutation({ onSuccess: () => { void utils.admin.sso.get.invalidate(); setSecret(''); setClear(false); } });
  const cfg = q.data?.config ?? null;
  const [formError, setFormError] = useState<string | null>(null);
  const [secret, setSecret] = useState('');
  const [clear, setClear] = useState(false);
  const [mapping, setMapping] = useState('');
  useEffect(() => { setMapping(JSON.stringify(cfg?.claimsMapping ?? DEFAULT_CLAIMS_MAPPING, null, 2)); }, [cfg?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const v: SsoFormValues = {
      enabled: f.get('enabled') === 'on', issuer: String(f.get('issuer') ?? ''), clientId: String(f.get('clientId') ?? ''), clientSecret: secret, clearSecret: clear,
      scopes: String(f.get('scopes') ?? ''), redirectUris: String(f.get('redirectUris') ?? ''), claimsMapping: mapping, maxAgeMin: String(f.get('maxAgeMin') ?? ''), idleMin: String(f.get('idleMin') ?? ''),
    };
    try { setFormError(null); put.mutate(buildSsoInput(v, cfg ? cfg.version : 0)); } catch (err) { setFormError((err as Error).message); }
  }
  const defaults = q.data?.defaults.sessionPolicy;
  const callback = typeof window === 'undefined' ? '' : `${window.location.origin}/api/auth/callback`;

  return (
    <QueryState q={q} label="admin.sso.get">
      {() => (
        <div className="space-y-6">
          <Panel id="h-sso-status" title="Single sign-on (OIDC)" description="Keycloak, Microsoft Entra ID, Okta and other OIDC providers."
            actions={cfg ? (
              <form method="post" action="/api/admin/sso-test"><button className="btn-secondary" title="Runs the full login round trip with your IdP account. No session is created.">Test login</button></form>
            ) : null}>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-lg bg-sidebar p-3 dark:bg-sidebar-dark">
                <p className="muted text-xs">Status</p>
                <p className="mt-1">{cfg ? <Badge value={cfg.enabled ? 'active' : 'paused'} label={cfg.enabled ? 'Enabled' : 'Disabled'} /> : <Badge value="not_run" label="Not set up" />}</p>
              </div>
              <div className="rounded-lg bg-sidebar p-3 dark:bg-sidebar-dark">
                <p className="muted text-xs">Last test</p>
                <p className="mt-1 text-sm">{cfg?.lastTest ? <><Badge value={cfg.lastTest.ok ? 'passed' : 'failed'} /> <Time iso={cfg.lastTest.at} /></> : 'Never'}</p>
              </div>
              <div className="rounded-lg bg-sidebar p-3 dark:bg-sidebar-dark">
                <p className="muted text-xs">Last change</p>
                <p className="mt-1 text-sm">{cfg ? <><Time iso={cfg.updatedAt} /> <span className="muted">by {cfg.updatedBy} · v{cfg.version}</span></> : '-'}</p>
              </div>
            </div>
            {cfg ? <div className="mt-4"><KeyValues items={[
              ['Issuer', <span key="i" className="mono">{cfg.issuer}</span>],
              ['Client secret', cfg.hasClientSecret ? 'Stored (encrypted, write-only)' : 'None (public client, PKCE only)'],
            ]} /></div> : null}
            {cfg?.lastTest ? <details className="mt-3 text-sm"><summary className="muted cursor-pointer select-none">Last test result</summary><div className="mt-2"><DataBlock value={cfg.lastTest.detail} label="Mapped identity or error" /></div></details> : null}
            <p className="muted mt-4 border-t border-line pt-3 text-xs dark:border-line-dark">Redirect URI to register at your provider: <span className="mono text-ink dark:text-zinc-100">{callback || '<console>/api/auth/callback'}</span></p>
          </Panel>

          <Panel id="h-sso-form" title={cfg ? 'Configuration' : 'Set up an OIDC provider'}>
            <form onSubmit={submit} className="space-y-6" aria-label="SSO configuration" key={cfg?.version ?? 0}>
              <label className="inline-flex items-center gap-2 text-sm font-medium"><input type="checkbox" name="enabled" defaultChecked={cfg?.enabled ?? false} />Enable SSO for this tenant</label>

              <h3 className="eyebrow">Provider</h3>
              <div className="!mt-3 grid gap-4 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-sm">Issuer URL <input name="issuer" type="url" required defaultValue={cfg?.issuer ?? ''} placeholder="https://login.example.com/realms/acme" className="font-mono" /></label>
                <label className="flex flex-col gap-1 text-sm">Client ID <input name="clientId" required defaultValue={cfg?.clientId ?? ''} className="font-mono" /></label>
                <label className="flex flex-col gap-1 text-sm">Client secret
                  <input type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} disabled={clear} placeholder={cfg?.hasClientSecret ? 'Stored. Leave empty to keep it' : 'Optional for public clients'} />
                </label>
                <label className="inline-flex items-center gap-2 self-end pb-2 text-sm"><input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} disabled={!cfg?.hasClientSecret} />Remove the stored secret</label>
                <label className="flex flex-col gap-1 text-sm">Scopes <input name="scopes" defaultValue={(cfg?.scopes ?? ['openid', 'email', 'profile']).join(' ')} className="font-mono" /></label>
                <label className="flex flex-col gap-1 text-sm">Redirect URIs <span className="muted text-xs">One per line</span>
                  <textarea name="redirectUris" rows={2} required defaultValue={(cfg?.redirectUris ?? (callback ? [callback] : [])).join('\n')} className="font-mono text-xs" />
                </label>
              </div>

              <h3 className="eyebrow border-t border-line pt-5 dark:border-line-dark">Sessions</h3>
              <div className="!mt-3 grid gap-4 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-sm">Max session length (minutes) <input name="maxAgeMin" type="number" min={5} required defaultValue={Math.round((cfg?.sessionPolicy.maxAgeSec ?? defaults?.maxAgeSec ?? 43_200) / 60)} /></label>
                <label className="flex flex-col gap-1 text-sm">Sign out after idle (minutes) <input name="idleMin" type="number" min={1} required defaultValue={Math.round((cfg?.sessionPolicy.idleTimeoutSec ?? defaults?.idleTimeoutSec ?? 3600) / 60)} /></label>
              </div>

              <details className="border-t border-line pt-5 dark:border-line-dark" open={!cfg}>
                <summary className="cursor-pointer select-none text-sm font-medium">Claims mapping <span className="muted font-normal">(JSON)</span></summary>
                <label className="relative mt-3 flex flex-col gap-1 text-sm"><span className="sr-only">Claims mapping JSON</span>
                  <textarea rows={14} value={mapping} onChange={(e) => setMapping(e.target.value)} spellCheck={false} className="font-mono text-xs" aria-describedby="sso-map-help" />
                </label>
                <p id="sso-map-help" className="muted mt-2 text-xs">Maps IdP claims to users, teams and roles. Keys: subjectClaim, emailClaim, nameClaim, groupsClaim (dotted paths work, e.g. realm_access.roles), requireEmailVerified, allowedEmailDomains, autoProvision, defaultRoles, groupMappings[{'{'}group, team, roles[{'{'}role, projectId?{'}'}]{'}'}].</p>
              </details>

              {formError ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">{formError}</p> : null}
              <div className="flex items-center gap-3 border-t border-line pt-4 dark:border-line-dark"><button className="btn" disabled={put.isPending}>Save configuration</button><MutationStatus error={put.error} pending={put.isPending} success={put.data ? `Saved (v${put.data.version})` : null} /></div>
            </form>
          </Panel>
        </div>
      )}
    </QueryState>
  );
}
