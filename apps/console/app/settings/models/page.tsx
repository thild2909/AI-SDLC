import { Lock } from 'lucide-react';
import { ProviderCard } from '@/components/settings/provider-card';
import { ErrorPanel, Notice } from '@/components/ui';
import { isAdmin } from '@/lib/auth';
import { getSession } from '@/lib/server/session';
import { loadProviders } from '@/lib/server/settings-status';
import { PROVIDERS, type ProviderView } from '@/lib/settings-providers';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'AI providers · Settings' };

export default async function ProvidersPage() {
  const [session, providers] = await Promise.all([getSession(), loadProviders()]);
  const admin = isAdmin(session);
  const backend = providers.state === 'available';
  const items = backend ? providers.items : [];
  // One card per registered provider (a kind can have several, e.g. two OpenAI accounts); an empty card per unused kind.
  const cards = PROVIDERS.flatMap((spec) => {
    const views = items.filter((p) => p.kind === spec.kind);
    return views.length ? views.map((v) => ({ spec, view: v as ProviderView | null })) : [{ spec, view: null as ProviderView | null }];
  });
  const unknown = items.filter((p) => !PROVIDERS.some((s) => s.kind === p.kind));
  const claudeEnv = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);

  return (
    <div className="space-y-6">
      <div className="panel flex gap-3 p-4 text-sm">
        <Lock className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />
        <div className="space-y-1">
          <p><strong>Keys are write-only.</strong> After saving, a key is encrypted by the platform (envelope encryption) and can never be displayed again — only replaced or removed. Agents reach providers through the model gateway, which reads these credentials.</p>
          <p className="muted text-xs">"Test key" makes one read-only call (list models) from the console server with the key you typed and discards it. In production, saving or removing a key requires an approval in the Inbox.</p>
        </div>
      </div>

      {providers.state === 'pending' ? (
        <Notice tone="warn"><strong>Credential storage is being added to the platform.</strong> You can already test keys; Save turns on automatically when the platform exposes <code className="mono">contextModels.providers</code>.</Notice>
      ) : providers.state === 'error' ? (
        <ErrorPanel error={{ title: 'Could not load providers', code: providers.code, message: providers.message, msnCode: null, retryable: true, status: null }} context="contextModels.providers.list" />
      ) : null}
      {!admin ? <Notice tone="info">You can view provider status. Changing credentials requires the admin role.</Notice> : null}

      <p className="muted text-xs">Workspace assistant (Claude) on this console server: {claudeEnv ? 'credentials provided by the server environment.' : 'no ANTHROPIC_API_KEY on the console server — the AI Workspace chat cannot answer until one is configured.'}</p>

      <div className="grid gap-4 lg:grid-cols-2">
        {cards.map(({ spec, view }) => <ProviderCard key={view?.providerId ?? spec.kind} spec={spec} view={view} backend={backend} canEdit={admin} />)}
      </div>
      {unknown.length ? (
        <section className="panel p-5 text-sm" aria-label="Other registered providers">
          <h2 className="mb-2">Other registered providers</h2>
          <p className="muted mb-2 text-xs">Registered in the model gateway with a kind this page has no form for; manage them in Context & Models.</p>
          <ul className="space-y-1">{unknown.map((p) => <li key={p.providerId} className="mono text-xs">{p.providerId} · {p.kind} · {p.enabled ? 'enabled' : 'disabled'} · {p.hasCredential ? 'credential set' : 'no credential'}</li>)}</ul>
        </section>
      ) : null}
    </div>
  );
}
