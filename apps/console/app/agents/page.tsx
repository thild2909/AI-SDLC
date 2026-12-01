import {
  BookOpen, Bot, ClipboardList, Code2, FileSearch, FlaskConical, GitPullRequest, Lightbulb, Network, ShieldCheck, Workflow,
} from 'lucide-react';
import Link from 'next/link';
import { CapabilityGrid, ModuleHeader, NotConnected } from '@/components/module-page';

export const metadata = { title: 'Agents' };

/** Agent catalog of the AI SDLC (target architecture). Runtime metrics need an agent registry API on the platform. */
const AGENTS = [
  { name: 'Product Agent', role: 'Analyses requirements and business value', Icon: Lightbulb, stage: 'Requirement' },
  { name: 'Business Analyst Agent', role: 'Clarifies domain rules, asks clarification questions', Icon: ClipboardList, stage: 'Clarifying' },
  { name: 'Architect Agent', role: 'Designs architecture, APIs and data model', Icon: Network, stage: 'Specified' },
  { name: 'Planner Agent', role: 'Decomposes work into a task DAG with dependencies', Icon: Workflow, stage: 'Planned' },
  { name: 'Coding Agent', role: 'Implements tasks in an isolated sandbox', Icon: Code2, stage: 'In progress' },
  { name: 'Code Review Agent', role: 'Reviews diffs for correctness and conventions', Icon: GitPullRequest, stage: 'Verifying' },
  { name: 'Testing Agent', role: 'Writes and runs unit, integration and E2E tests', Icon: FlaskConical, stage: 'Verifying' },
  { name: 'Security Agent', role: 'Security scanning, secrets and dependency checks', Icon: ShieldCheck, stage: 'Verifying' },
  { name: 'Verification Agent', role: 'Checks acceptance criteria against evidence (gates G0–G6)', Icon: FileSearch, stage: 'Awaiting approval' },
  { name: 'Documentation Agent', role: 'Generates and updates technical documentation', Icon: BookOpen, stage: 'Releasing' },
];

const MODEL_TIERS = [
  { tier: 'Fast', model: 'claude-haiku-5-5', use: 'classification, routing, small edits' },
  { tier: 'Balanced', model: 'claude-sonnet-5-5', use: 'default coding and review work' },
  { tier: 'Frontier', model: 'claude-opus-5-5', use: 'architecture, hard debugging, high-risk tiers' },
];

export default function Agents() {
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Agents" Icon={Bot}
        subtitle="Agents are managed as versioned, permissioned workers — role, instructions, tools, model, memory scope, budgets and measured performance — not as standalone chatbots." />
      <NotConnected>
        <strong>Runtime metrics not connected.</strong> The platform does not expose an agent registry API yet, so success/failure rates, versions and
        execution history per agent are not shown. Task-level execution is available on each <Link href="/work">work item</Link> and <Link href="/evidence">evidence</Link> page.
      </NotConnected>

      <section className="mb-8" aria-label="Agent catalog">
        <h2 className="mb-3">Agent catalog</h2>
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {AGENTS.map((a) => (
            <li key={a.name} className="panel flex gap-3 p-4">
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300"><a.Icon className="size-4" aria-hidden /></span>
              <div className="min-w-0">
                <p className="text-sm font-semibold">{a.name}</p>
                <p className="muted text-xs">{a.role}</p>
                <p className="mt-2 inline-flex rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">Lifecycle: {a.stage}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="panel mb-8 p-5" aria-label="Model routing">
        <h2>Model routing tiers</h2>
        <p className="muted mb-3 text-xs">Defaults of the harness-runner router for the Claude Code adapter (<code className="mono">services/execution-plane/harness-runner/internal/router</code>).</p>
        <table className="tbl">
          <thead><tr><th scope="col">Tier</th><th scope="col">Model</th><th scope="col">Typical use</th></tr></thead>
          <tbody>{MODEL_TIERS.map((m) => <tr key={m.tier}><td className="font-medium">{m.tier}</td><td className="mono">{m.model}</td><td>{m.use}</td></tr>)}</tbody>
        </table>
      </section>

      <CapabilityGrid title="Agent detail page (planned)" items={[
        { title: 'Role & system instructions', detail: 'Versioned instructions with diff between versions and rollout per project.' },
        { title: 'Skills, tools & permissions', detail: 'Allowed tools per agent, enforced by harness tool policies.' },
        { title: 'Model & context configuration', detail: 'Model tier, context template, memory scope.' },
        { title: 'Token & execution budget', detail: 'Per-task token, time and cost limits with alerts.' },
        { title: 'Performance', detail: 'Success / failure rate, verified success, evaluation results.' },
        { title: 'Execution history', detail: 'Every run with trace, checkpoints and evidence.' },
      ]} />
    </>
  );
}
