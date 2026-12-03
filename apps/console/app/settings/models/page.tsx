import { Lock } from 'lucide-react';
import { AgentModelsForm, type AgentTierRow } from '@/components/settings/agent-models-form';
import { ProviderCard } from '@/components/settings/provider-card';
import { ErrorPanel, Notice } from '@/components/ui';
import { isAdmin } from '@/lib/auth';
import { chatModels, chatTiers } from '@/lib/model-tiers';
import { api, settle } from '@/lib/server/trpc';
import { getSession } from '@/lib/server/session';
import { readSettings } from '@/lib/server/console-settings';
import { assistantKeyStatus, loadProviders } from '@/lib/server/settings-status';
import { ASSISTANT_PROVIDER_SPECS } from '@/lib/settings-assistant';
import { PROVIDERS, type ProviderView } from '@/lib/settings-providers';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'AI providers · Settings' };

export default async function ProvidersPage() {
  const [session, providers, stored, reg] = await Promise.all([getSession(), loadProviders(), readSettings(), api().then((c) => settle(c.contextModels.models.registry.query()))]);
  const admin = isAdmin(session);
  const backend = providers.state === 'available';
  const items = backend ? providers.items : [];
  // One card per registered provider (a kind can have several, e.g. two OpenAI accounts); an empty card per unused kind.
  const cards = PROVIDERS.flatMap((spec) => {
    const views = items.filter((p) => p.kind === spec.kind);
    return views.length ? views.map((v) => ({ spec, view: v as ProviderView | null })) : [{ spec, view: null as ProviderView | null }];
  });
  const unknown = items.filter((p) => !PROVIDERS.some((s) => s.kind === p.kind));
  const assistantSpec = ASSISTANT_PROVIDER_SPECS[stored.assistant.provider];
  const assistantKey = (await assistantKeyStatus())[assistantSpec.id];

  // Agent model routing: the gateway's effective tiers + base policy + active override (contextModels.models.registry).
  type Routing = { active?: { override: Record<string, unknown> } | null; base?: { tiers?: Record<string, string[]> }; effective?: Record<string, { mode: string; models: string[]; plan: string[]; overridden: boolean; error?: string }> };
  type Deps = { deployments?: Array<{ id: string; model: string; logical_model: string | null; mode: string; enabled?: boolean; configured?: boolean }> };
  const routing = reg.ok ? reg.data.routing as Routing : null;
  const effective = routing?.effective ?? {};
  const agentTiers: AgentTierRow[] = chatTiers(effective).map((t) => ({
    id: t.id, models: t.models, base: routing?.base?.tiers?.[t.id] ?? t.models,
    plan: effective[t.id]?.plan ?? [], overridden: !!effective[t.id]?.overridden, error: effective[t.id]?.error,
  }));
  const agentModels = reg.ok ? chatModels((reg.data.deployments as Deps).deployments ?? []) : [];

  return (
    <div className="space-y-6">
      <div className="panel flex gap-3 p-4 text-sm">
        <Lock className="mt-0.5 size-4 shrink-0 text-emerald-600" aria-hidden />
        <div className="space-y-1">
          <p><strong>Keys are write-only.</strong> Saved keys are encrypted and never shown again. You can only replace or remove them.</p>
          <p className="muted text-xs">"Test key" makes one read-only call with the typed key, without saving it. In production, changing a key needs an approval.</p>
        </div>
      </div>

      {providers.state === 'pending' ? (
        <Notice tone="warn"><strong>Credential storage is being added to the platform.</strong> You can already test keys; Save turns on automatically when the platform exposes <code className="mono">contextModels.providers</code>.</Notice>
      ) : providers.state === 'error' ? (
        <ErrorPanel error={{ title: 'Could not load providers', code: providers.code, message: providers.message, msnCode: null, retryable: true, status: null }} context="contextModels.providers.list" />
      ) : null}
      {!admin ? <Notice tone="info">You can view provider status. Changing credentials requires the admin role.</Notice> : null}

      <p className="muted text-xs">Workspace assistant ({assistantSpec.label}, set under Workspace assistant) on this console server: {assistantKey.ok ? `key from ${assistantKey.source}.` : `${assistantKey.source}, so the AI Workspace chat cannot answer yet.`}</p>

      <section className="panel space-y-3 p-5" aria-labelledby="agent-models">
        <div>
          <h2 id="agent-models">Agent models</h2>
          <p className="muted mt-1 text-sm">
            Models used by the SDLC agents (architect, developer, security, verifier…). This is separate from the Workspace assistant model:
            each agent role runs on a tier, and each tier uses the model chosen here (with an optional fallback).
          </p>
        </div>
        {!reg.ok ? <ErrorPanel error={reg.error} context="contextModels.models.registry (model gateway)" />
          : agentTiers.length === 0 ? <Notice tone="warn">The model gateway reports no routing tiers.</Notice>
          : <AgentModelsForm tiers={agentTiers} models={agentModels} active={routing?.active?.override ?? null} canEdit={admin} />}
        {!admin ? <p className="muted text-xs">Changing agent models requires the admin role.</p> : null}
      </section>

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
