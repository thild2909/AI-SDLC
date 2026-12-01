'use client';
/** SSO / OIDC configuration: provider, write-only client secret, claims mapping (JSON, validated by the platform), session policy, test login. */
import { useEffect, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, KeyValues, Notice, Section, Time } from '@/components/ui';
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
          <Section id="h-sso-status" title="Status">
            <KeyValues items={[
              ['SSO', cfg ? <Badge key="e" value={cfg.enabled ? 'active' : 'paused'} label={cfg.enabled ? 'Enabled' : 'Disabled'} /> : <Badge key="n" value="not_run" label="Not configured" />],
              ['Issuer', cfg?.issuer ?? '—'],
              ['Client secret', cfg ? (cfg.hasClientSecret ? 'stored (encrypted, write-only)' : 'none (public client, PKCE only)') : '—'],
              ['Last updated', cfg ? <span key="u"><Time iso={cfg.updatedAt} /> by {cfg.updatedBy} (v{cfg.version})</span> : '—'],
              ['Last test', cfg?.lastTest ? <span key="t"><Badge value={cfg.lastTest.ok ? 'passed' : 'failed'} /> <Time iso={cfg.lastTest.at} /></span> : 'never'],
            ]} />
            {cfg?.lastTest ? <div className="mt-3"><DataBlock value={cfg.lastTest.detail} label="Last test outcome (mapped identity or error)" /></div> : null}
            {cfg ? (
              <form method="post" action="/api/admin/sso-test" className="mt-3">
                <button className="btn-secondary">Test login</button>
                <span className="muted ml-2 text-xs">Runs the full code + PKCE round trip with your IdP account; no session is created.</span>
              </form>
            ) : null}
          </Section>

          <Section id="h-sso-form" title={cfg ? 'Edit configuration' : 'Configure OIDC provider'}>
            <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="SSO configuration" key={cfg?.version ?? 0}>
              <label className="inline-flex items-center gap-2 sm:col-span-2"><input type="checkbox" name="enabled" defaultChecked={cfg?.enabled ?? false} />Enable SSO sign-in for this tenant</label>
              <label className="flex flex-col gap-1">Issuer URL <input name="issuer" type="url" required defaultValue={cfg?.issuer ?? ''} placeholder="https://login.example.com/realms/acme" className="font-mono" /></label>
              <label className="flex flex-col gap-1">Client id <input name="clientId" required defaultValue={cfg?.clientId ?? ''} className="font-mono" /></label>
              <label className="flex flex-col gap-1">Client secret (write-only)
                <input type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} disabled={clear} placeholder={cfg?.hasClientSecret ? '•••••• stored — leave empty to keep' : 'optional for public clients'} />
              </label>
              <label className="inline-flex items-center gap-2 self-end text-sm"><input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} disabled={!cfg?.hasClientSecret} />Remove the stored secret</label>
              <label className="flex flex-col gap-1">Scopes <input name="scopes" defaultValue={(cfg?.scopes ?? ['openid', 'email', 'profile']).join(' ')} className="font-mono" /></label>
              <label className="flex flex-col gap-1">Redirect URIs (one per line)
                <textarea name="redirectUris" rows={2} required defaultValue={(cfg?.redirectUris ?? (callback ? [callback] : [])).join('\n')} className="font-mono text-xs" />
              </label>
              <label className="flex flex-col gap-1">Max session age (minutes) <input name="maxAgeMin" type="number" min={5} required defaultValue={Math.round((cfg?.sessionPolicy.maxAgeSec ?? defaults?.maxAgeSec ?? 43_200) / 60)} /></label>
              <label className="flex flex-col gap-1">Idle timeout (minutes) <input name="idleMin" type="number" min={1} required defaultValue={Math.round((cfg?.sessionPolicy.idleTimeoutSec ?? defaults?.idleTimeoutSec ?? 3600) / 60)} /></label>
              <label className="flex flex-col gap-1 sm:col-span-2">Claims mapping (JSON)
                <textarea rows={14} value={mapping} onChange={(e) => setMapping(e.target.value)} spellCheck={false} className="font-mono text-xs" aria-describedby="sso-map-help" />
                <span id="sso-map-help" className="muted text-xs">Keys: subjectClaim, emailClaim, nameClaim, groupsClaim (dotted paths allowed, e.g. realm_access.roles), requireEmailVerified, allowedEmailDomains, autoProvision, defaultRoles, groupMappings[{'{'}group, team, roles[{'{'}role, projectId?{'}'}]{'}'}]. Validated by the platform schema.</span>
              </label>
              {formError ? <p role="alert" className="text-sm text-red-700 sm:col-span-2 dark:text-red-300">{formError}</p> : null}
              <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={put.isPending}>Save configuration</button><MutationStatus error={put.error} pending={put.isPending} success={put.data ? `Saved (v${put.data.version})` : null} /></div>
            </form>
          </Section>
          <Notice tone="muted">Register <span className="mono">{callback || '<console>/api/auth/callback'}</span> as the redirect URI at your identity provider (Keycloak, Microsoft Entra ID, Okta — see docs/modules/admin.md).</Notice>
        </div>
      )}
    </QueryState>
  );
}
