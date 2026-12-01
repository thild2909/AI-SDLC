import {
  Activity, Boxes, Coins, Gauge, HardDrive, Layers, LifeBuoy, Lock, Plug, Route, Save, ShieldCheck, Timer, UserCheck,
} from 'lucide-react';
import { CapabilityGrid, ModuleHeader, NotConnected, RelatedLinks } from '@/components/module-page';

export const metadata = { title: 'Harness & Models' };

export default function AiOps() {
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Harness, Context & Models" Icon={Boxes}
        subtitle="Configure and observe how agents execute: runtime, tool policies, context injection, checkpoints, recovery, sandbox, budgets and human approval points — plus model routing and LLM observability." />
      <NotConnected><strong>Partially available.</strong> Tool policies and recent policy decisions are live under Policies; execution chains under Audit. Harness runtime, context engine and model registry APIs are not exposed yet.</NotConnected>
      <CapabilityGrid title="Harness management" items={[
        { title: 'Runtime & execution loop', detail: 'Live view of each agent loop: step, tool call, result.', Icon: Activity },
        { title: 'Tool policies', detail: 'Allow / ask / deny / transform per tool, per tier.', Icon: ShieldCheck },
        { title: 'Checkpoints & recovery', detail: 'Resume from the last checkpoint instead of rerunning; retry, rollback.', Icon: Save },
        { title: 'Sandbox', detail: 'Isolation, egress allow-list, credential proxy.', Icon: Lock },
        { title: 'Budget control', detail: 'Token, time and cost limits per task and per agent.', Icon: Timer },
        { title: 'Human approval points', detail: 'Which actions, tiers and side-effect classes require a human.', Icon: UserCheck },
      ]} />
      <CapabilityGrid title="Context engineering" items={[
        { title: 'Context builder & templates', detail: 'Which requirement, architecture, code, conventions and past failures an agent receives.', Icon: Layers },
        { title: 'Priority & token budget', detail: 'Ranking, compression and budget per context source.', Icon: Gauge },
        { title: 'Context inspection', detail: 'See exactly what context was injected for a given run.', Icon: LifeBuoy },
      ]} />
      <CapabilityGrid title="Models & observability" items={[
        { title: 'Model registry & routing', detail: 'Providers, deployments and fallback via the model gateway.', Icon: Route },
        { title: 'Tool registry & MCP servers', detail: 'Registered tools and MCP servers with health.', Icon: Plug },
        { title: 'Cost & token usage', detail: 'Spend per model, agent, project; cost per verified task.', Icon: Coins },
        { title: 'Latency & error rate', detail: 'p50/p90 latency, error classes, rate limits.', Icon: HardDrive },
      ]} />
      <RelatedLinks links={[
        { href: '/policies', label: 'Policies', detail: 'Policy bundle, settings and recent decisions' },
        { href: '/audit', label: 'Audit', detail: 'Execution chain reconstruction' },
        { href: '/analytics', label: 'Analytics', detail: 'Cost per verified task and KPIs' },
      ]} />
    </>
  );
}
