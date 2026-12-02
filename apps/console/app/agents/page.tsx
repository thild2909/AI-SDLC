import { Bot, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { AiConnectionNotice, AiError } from '@/components/agents/ai-state';
import { CapabilityGrid, ModuleHeader } from '@/components/module-page';
import { Section } from '@/components/ui';
import { AgentAvatar } from '@/components/issues/agent';
import { ROLE_LABELS, skillAnchor } from '@/lib/agents';
import { aiConnection, skillsApi, type RoleSkills } from '@/lib/server/ai';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Agents' };

const MODEL_TIERS = [
  { tier: 'Fast', model: 'claude-haiku-5-5', use: 'classification, routing, small edits' },
  { tier: 'Balanced', model: 'claude-sonnet-5-5', use: 'default coding and review work' },
  { tier: 'Frontier', model: 'claude-opus-5-5', use: 'architecture, hard debugging, high-risk tiers' },
];

/** Agent catalogue: the role definitions of the AI service (agents/roles/*) with each role's effective skills. */
export default async function Agents() {
  const conn = await aiConnection();
  let roles: RoleSkills[] | null = null;
  let error: unknown = null;
  if (conn.state === 'connected') {
    try { roles = (await skillsApi.roles()).items; } catch (e) { error = e; }
  }
  return (
    <>
      <ModuleHeader layer="AI Operations & Control" title="Agents" Icon={Bot}
        subtitle="Versioned workers with a role, instructions, skills, model tier and sandbox."
        actions={<Link href="/agents/skills" className="btn-secondary"><Sparkles className="size-4" aria-hidden />Skills</Link>} />
      <div className="mb-6 space-y-3 empty:hidden">
        <AiConnectionNotice conn={conn} />
        {error ? <AiError error={error} context="agent roles" /> : null}
      </div>

      <Section id="h-catalog" title="Agent catalogue" className="mb-8">
        {roles ? (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {roles.map((r) => (
              <li key={r.role} className="panel relative flex flex-col gap-2.5 p-4 transition-colors hover:border-zinc-300 dark:hover:border-zinc-600">
                <div className="flex items-center gap-2.5">
                  <AgentAvatar role={r.role} size="md" />
                  {/* the whole card opens the role; inner skill links stay clickable above the overlay */}
                  <Link href={`/agents/${r.role}`} className="min-w-0 flex-1 truncate text-body font-semibold text-ink no-underline after:absolute after:inset-0 after:rounded-xl hover:no-underline dark:text-zinc-50">{ROLE_LABELS[r.role]}</Link>
                  <span className="shrink-0 font-mono text-caption text-zinc-500 dark:text-zinc-400">v{r.version}</span>
                </div>
                <p className="line-clamp-2 text-label text-zinc-600 dark:text-zinc-400">{r.description}</p>
                <p className="flex flex-wrap gap-1 text-caption">
                  <Tag>{r.modelTierHint}</Tag><Tag>{r.sideEffectCeiling}</Tag><Tag>{r.sandboxProfile}</Tag>{r.canWrite ? null : <Tag>read-only</Tag>}
                </p>
                <div>
                  <p className="mb-1 text-caption font-medium text-zinc-500 dark:text-zinc-400">Skills{r.bindingVersion > 0 ? ' · customised' : ''}</p>
                  <p className="relative z-10 flex flex-wrap gap-1">
                    {r.skills.length === 0 ? <span className="muted text-xs">none</span> : r.skills.map((s) => (
                      <Link key={s} href={`/agents/skills#${skillAnchor(s)}`} className={`rounded-md border px-1.5 py-px text-caption no-underline transition-colors hover:no-underline ${r.added.includes(s) ? 'border-emerald-600/20 bg-emerald-600/[0.06] text-emerald-800 hover:bg-emerald-600/10 dark:text-emerald-300' : 'border-line bg-canvas text-ink hover:bg-hover dark:border-line-dark dark:bg-white/[0.04] dark:text-zinc-200 dark:hover:bg-hover-dark'}`}>{s}</Link>
                    ))}
                    {r.removed.map((s) => <span key={s} className="rounded-full px-2 py-0.5 text-[11px] text-zinc-400 line-through" title="removed from the role default">{s}</span>)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="grid gap-3 opacity-80 sm:grid-cols-2 xl:grid-cols-3">
            {Object.entries(ROLE_LABELS).map(([id, label]) => (
              <li key={id} className="panel flex items-center gap-2.5 p-4"><AgentAvatar role={id} size="md" /><span><span className="block text-body font-semibold text-ink dark:text-zinc-50">{label}</span><span className="font-mono text-caption text-zinc-500">{id}</span></span></li>
            ))}
          </ul>
        )}
      </Section>

      <section className="panel mb-8 p-5" aria-label="Model routing">
        <h2 className="text-body font-semibold">Model routing tiers</h2>
        <p className="muted mt-0.5 mb-3 text-caption">Defaults of the harness-runner router for the Claude Code adapter (<code className="mono">services/execution-plane/harness-runner/internal/router</code>).</p>
        <table className="tbl">
          <thead><tr><th scope="col">Tier</th><th scope="col">Model</th><th scope="col">Typical use</th></tr></thead>
          <tbody>{MODEL_TIERS.map((m) => <tr key={m.tier}><td className="font-medium">{m.tier}</td><td className="mono">{m.model}</td><td>{m.use}</td></tr>)}</tbody>
        </table>
      </section>

      <CapabilityGrid title="Planned" items={[
        { title: 'Instruction versions', detail: 'Diff between role instruction versions and rollout per project.' },
        { title: 'Token & execution budget', detail: 'Per-task token, time and cost limits with alerts.' },
        { title: 'Performance', detail: 'Success / failure rate, verified success, evaluation results per role and skill.' },
        { title: 'Execution history', detail: 'Every run with trace, checkpoints and evidence.' },
      ]} />
    </>
  );
}

function Tag({ children }: { children: string }) {
  return <span className="rounded-md bg-zinc-100 px-1.5 py-px text-zinc-700 dark:bg-white/10 dark:text-zinc-300">{children}</span>;
}
