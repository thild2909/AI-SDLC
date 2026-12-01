import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ArrowRight, Bot, Boxes, Cpu, type LucideIcon, Network, Server, ShieldCheck, Users } from 'lucide-react';
import Link from 'next/link';
import { Badge } from '@/components/ui';
import type { Tone } from '@/lib/status';
import { readSettings } from '@/lib/server/console-settings';
import { loadProviders, probe } from '@/lib/server/settings-status';
import { settle } from '@/lib/errors';
import { readEnv } from '@/lib/env';
import { api } from '@/lib/server/trpc';
import { PROVIDERS } from '@/lib/settings-providers';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Settings' };

interface Area { href: string; title: string; detail: string; Icon: LucideIcon; status: { label: string; tone: Tone }; owner: string }

/** Pages built by other modules appear only once their route exists in this build. */
const routeExists = (seg: string) => existsSync(resolve(process.cwd(), 'app', seg));

export default async function SettingsOverview() {
  const env = readEnv();
  const [providers, settings, platform, policy] = await Promise.all([
    loadProviders(), readSettings(), probe('Platform', env.MSN_PLATFORM_URL),
    settle((await api()).policies.get.query({ bundle: 'msn-default' })),
  ]);
  const configured = providers.state === 'available' ? providers.items.filter((p) => p.hasCredential || p.kind === 'ollama').length : 0;

  const areas: Area[] = [
    {
      href: '/settings/models', title: 'AI model providers', Icon: Cpu, owner: 'Settings',
      detail: `API keys and endpoints for ${PROVIDERS.map((p) => p.label).slice(0, 6).join(', ')} and more. Keys are write-only and encrypted at rest by the platform.`,
      status: providers.state === 'available' ? { label: `${configured}/${providers.items.length} configured`, tone: configured ? 'ok' : 'warn' }
        : providers.state === 'pending' ? { label: 'key storage pending backend', tone: 'warn' } : { label: 'unavailable', tone: 'bad' },
    },
    {
      href: '/settings/assistant', title: 'Workspace assistant', Icon: Bot, owner: 'Settings',
      detail: 'Model, reasoning effort, tool-call budget and whether Autonomous mode is allowed in the AI Workspace.',
      status: { label: `${settings.assistant.model} · ${settings.assistant.effort}${settings.assistant.allowAutonomous ? '' : ' · supervised only'}`, tone: 'info' },
    },
    {
      href: '/settings/system', title: 'System & connections', Icon: Server, owner: 'Settings',
      detail: 'Environment, platform / AI service endpoints, authentication mode and live health checks.',
      status: platform.ok ? { label: `platform healthy · ${platform.latencyMs} ms`, tone: 'ok' } : { label: `platform ${platform.detail}`, tone: 'bad' },
    },
    {
      href: '/policies', title: 'Policies & guardrails', Icon: ShieldCheck, owner: 'Policies',
      detail: 'Typed policy parameters (verdicts, protected paths, role capabilities) and recent policy decisions.',
      status: policy.ok ? { label: `settings v${policy.data.settingsVersion ?? 0}`, tone: 'ok' } : { label: policy.error.title, tone: 'bad' },
    },
  ];
  if (routeExists('admin')) areas.push({ href: '/admin', title: 'Identity, access & integrations', Icon: Users, owner: 'Administration', detail: 'Users, teams, roles, SSO/OIDC, API tokens and tool integrations (Git, CI, Jira, Slack, MCP).', status: { label: 'managed in Administration', tone: 'muted' } });
  if (routeExists('context-models')) areas.push({ href: '/context-models', title: 'Model routing & context', Icon: Network, owner: 'Context & Models', detail: 'Model registry, routing tiers and fallbacks, context templates and usage.', status: { label: 'managed in Context & Models', tone: 'muted' } });
  if (routeExists('harness')) areas.push({ href: '/harness', title: 'Harness & budgets', Icon: Boxes, owner: 'Harness', detail: 'Runtime, checkpoints, budgets and human approval points.', status: { label: 'managed in Harness', tone: 'muted' } });
  else if (routeExists('ai-ops')) areas.push({ href: '/ai-ops', title: 'Harness & models', Icon: Boxes, owner: 'AI Operations', detail: 'Runtime, tool policies, checkpoints, sandbox and budget control.', status: { label: 'see AI Operations', tone: 'muted' } });

  return (
    <ul className="grid gap-4 md:grid-cols-2">
      {areas.map((a) => (
        <li key={a.href}>
          <Link href={a.href} className="panel group flex h-full gap-4 p-5 text-inherit no-underline transition hover:-translate-y-0.5 hover:no-underline hover:shadow-md">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300"><a.Icon className="size-5" aria-hidden /></span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2"><span className="font-semibold">{a.title}</span><Badge value={a.status.label} tone={a.status.tone} label={a.status.label} /></span>
              <span className="muted mt-1 block text-sm">{a.detail}</span>
              <span className="eyebrow mt-2 block">{a.owner}</span>
            </span>
            <ArrowRight className="mt-1 size-4 shrink-0 text-zinc-400 transition group-hover:translate-x-0.5 group-hover:text-brand-600" aria-hidden />
          </Link>
        </li>
      ))}
    </ul>
  );
}
