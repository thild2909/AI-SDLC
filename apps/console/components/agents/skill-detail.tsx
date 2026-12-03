'use client';
import { Check, ChevronDown, FileText, Plus, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { SkillForm, SkillVersionActions } from '@/components/agents/skill-controls';
import { Badge, Time } from '@/components/ui';
import { ROLE_LABELS } from '@/lib/agents';
import type { SkillVersion, SkillView } from '@/lib/server/ai';

const roleLabel = (r: string) => (ROLE_LABELS as Record<string, string>)[r] ?? r;

type StepState = 'done' | 'current' | 'todo';

/**
 * Where the skill is in its lifecycle: 1 author a draft (lead/admin) → 2 activate it (admin/approver) → 3 live for agents.
 * A pending draft is the current step even while an older version is still live.
 */
function lifecycle(s: SkillView): { draft: SkillVersion | undefined; steps: { title: string; detail: string; state: StepState }[] } {
  const draft = s.versions.find((v) => v.status === 'draft');
  const live = s.effective;
  const liveText = live ? `${live.source === 'builtin' ? 'Built-in' : 'Tenant'} ${live.version} in agent context` : 'Nothing live yet';
  if (draft) {
    return { draft, steps: [
      { title: 'Author draft', detail: `${draft.version} by ${draft.createdBy}`, state: 'done' },
      { title: 'Activate', detail: 'Waiting for an admin or approver', state: 'current' },
      { title: 'Live for agents', detail: live ? `Still ${live.source} ${live.version} until activated` : 'After activation', state: 'todo' },
    ] };
  }
  if (live) {
    return { draft, steps: [
      { title: 'Author draft', detail: live.source === 'builtin' ? 'Shipped with the platform' : `${live.version} by ${live.createdBy}`, state: 'done' },
      { title: 'Activate', detail: live.activatedBy ? `by ${live.activatedBy}` : 'Built-in, no approval needed', state: 'done' },
      { title: 'Live for agents', detail: liveText, state: 'current' },
    ] };
  }
  return { draft, steps: [
    { title: 'Author draft', detail: 'Create a version to start', state: 'current' },
    { title: 'Activate', detail: 'Admin or approver', state: 'todo' },
    { title: 'Live for agents', detail: liveText, state: 'todo' },
  ] };
}

function Stepper({ steps }: { steps: { title: string; detail: string; state: StepState }[] }) {
  return (
    <ol className="grid gap-2 sm:grid-cols-3" aria-label="Skill lifecycle">
      {steps.map((st, i) => (
        <li key={st.title} aria-current={st.state === 'current' ? 'step' : undefined}
          className={`flex items-start gap-3 rounded-xl border p-3 ${st.state === 'current' ? 'border-white/30 bg-white/[0.06]' : 'border-white/10'}`}>
          <span aria-hidden className={`grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${
            st.state === 'done' ? 'bg-emerald-500/20 text-emerald-300' : st.state === 'current' ? 'bg-white text-zinc-950' : 'border border-white/20 text-zinc-500'}`}>
            {st.state === 'done' ? <Check className="size-3.5" /> : i + 1}
          </span>
          <span className="min-w-0">
            <span className={`block text-sm font-medium ${st.state === 'todo' ? 'text-zinc-500' : 'text-zinc-50'}`}>{st.title}</span>
            <span className="block truncate text-xs text-zinc-400" title={st.detail}>{st.detail}</span>
            <span className="sr-only">{st.state === 'done' ? '(done)' : st.state === 'current' ? '(current step)' : '(not started)'}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-400">{children}</h3>;
}

function Chips({ items, mono, empty }: { items: string[]; mono?: boolean; empty: string }) {
  if (!items.length) return <p className="text-xs text-zinc-500">{empty}</p>;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {items.map((x) => <li key={x} className={`rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-xs text-zinc-200 ${mono ? 'font-mono' : ''}`}>{x}</li>)}
    </ul>
  );
}

/**
 * One skill on /agents/skills, rendered as a black card. Opens itself when the URL hash points at it (catalogue and
 * draft links use `#skill-<id>`), shows the lifecycle as three steps with the next action, then content, versions and
 * the inline "new version" editor.
 */
export function SkillDetailCard({ s, anchor, canAuthor, canApprove }: { s: SkillView; anchor: string; canAuthor: boolean; canApprove: boolean }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const base = s.effective ?? s.versions[0] ?? s.builtin;
  const { draft, steps } = lifecycle(s);
  const live = s.effective;
  const triggers = live ? [...live.keywords, ...live.paths] : [];

  useEffect(() => {
    const sync = () => {
      if (window.location.hash === `#${anchor}`) {
        setOpen(true);
        requestAnimationFrame(() => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
      }
    };
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, [anchor]);

  const bodyId = `${anchor}-body`;
  return (
    <article id={anchor} ref={ref} className="dark scroll-mt-20 overflow-hidden rounded-2xl border border-white/10 bg-zinc-950 text-zinc-100 shadow-lg">
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-3 px-5 py-4 text-left hover:bg-white/[0.03]">
        <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-lg border border-white/10 bg-white/[0.05] text-zinc-300"><Sparkles className="size-4" /></span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-zinc-50">{base?.title ?? s.skillId}</span>
          <span className="block truncate font-mono text-xs text-zinc-400">{s.skillId}</span>
        </span>
        {draft ? <span className="hidden rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-300 sm:inline">Draft {draft.version} pending</span> : null}
        {live
          ? <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-300">Live · {live.source} {live.version}</span>
          : <span className="rounded-full bg-zinc-500/20 px-2 py-0.5 text-xs font-medium text-zinc-300">Not active</span>}
        <ChevronDown aria-hidden className={`size-4 shrink-0 text-zinc-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open ? (
        <div id={bodyId} className="space-y-6 border-t border-white/10 px-5 py-5 text-sm">
          {/* 1. Where it is + what to do next */}
          <section aria-label="Lifecycle" className="space-y-3">
            <Stepper steps={steps} />
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3">
              {draft ? (
                <>
                  <p className="min-w-0 flex-1 text-zinc-300">
                    <span className="font-medium text-zinc-50">Next: activate draft {draft.version}.</span>{' '}
                    {draft.changeNote ? <>&ldquo;{draft.changeNote}&rdquo; </> : null}
                    {!canApprove ? <span className="text-zinc-500">Needs the admin or approver role.</span> : null}
                  </p>
                  <SkillVersionActions skillId={s.skillId} version={draft.version} status="draft" canApprove={canApprove} />
                </>
              ) : (
                <>
                  <p className="min-w-0 flex-1 text-zinc-300">
                    <span className="font-medium text-zinc-50">{live ? 'To change this skill, author a new version.' : 'Author a version to make this skill available.'}</span>{' '}
                    It starts as a draft; agents keep the current guidance until it is activated.
                  </p>
                  {base && !editing ? (
                    <button type="button" className="btn" disabled={!canAuthor} onClick={() => setEditing(true)}><Plus className="size-4" aria-hidden />New version</button>
                  ) : null}
                </>
              )}
            </div>
          </section>

          {/* Inline editor (step 1 of the lifecycle) */}
          {editing && base ? (
            <section aria-label={`New version of ${s.skillId}`} className="rounded-xl border border-white/15 bg-zinc-900/60 p-4">
              <div className="mb-4 flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-zinc-50">New version of {base.title}</h3>
                <span className="text-xs text-zinc-400">Prefilled from {base.source} {base.version}</span>
              </div>
              <SkillForm canAuthor={canAuthor} onCancel={() => setEditing(false)} onDone={() => setEditing(false)}
                initial={{ skillId: s.skillId, title: base.title, summary: base.summary, body: base.body, keywords: base.keywords, paths: base.paths }} />
            </section>
          ) : null}

          {/* 2. What the agent gets */}
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_260px]">
            <div className="min-w-0 space-y-5">
              <section>
                <Label>Summary · always loaded</Label>
                {live ? <p className="leading-6 text-zinc-200">{live.summary}</p> : <p className="text-zinc-500">No live version.</p>}
              </section>
              <section>
                <Label>Guidance · loaded when a trigger matches</Label>
                {live?.body
                  ? <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-xl border border-white/10 bg-black p-4 font-mono text-xs leading-5 text-zinc-300">{live.body}</pre>
                  : <p className="text-zinc-500">No guidance body.</p>}
              </section>
            </div>
            <aside className="space-y-5">
              <section><Label>Keyword triggers</Label><Chips items={live?.keywords ?? []} empty={triggers.length ? 'None' : 'None, matched by title only'} /></section>
              <section><Label>Path triggers</Label><Chips items={live?.paths ?? []} mono empty="None" /></section>
              <section>
                <Label>Used by</Label>
                {s.roles.length ? (
                  <ul className="flex flex-wrap gap-1.5">
                    {s.roles.map((r) => <li key={r}><Link href={`/agents/${r}`} className="chip">{roleLabel(r)}</Link></li>)}
                  </ul>
                ) : <p className="text-xs text-zinc-500">No agent uses it. Assign it on an agent page.</p>}
                {s.defaultRoles.length ? <p className="mt-2 text-xs text-zinc-500">Default for {s.defaultRoles.map(roleLabel).join(', ')}</p> : null}
              </section>
            </aside>
          </div>

          {/* 3. History */}
          <section>
            <Label>Versions</Label>
            <ol className="divide-y divide-white/10 overflow-hidden rounded-xl border border-white/10">
              {s.versions.map((v) => (
                <li key={v.version} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                  <span className="w-16 font-mono text-zinc-100">{v.version}</span>
                  <Badge value={v.status} />
                  <span className="min-w-0 flex-1 text-xs text-zinc-400">
                    {v.createdBy} · <Time iso={v.createdAt} />
                    {v.activatedBy ? <> · activated by {v.activatedBy} <Time iso={v.activatedAt} /></> : null}
                    {v.changeNote ? <span className="block truncate text-zinc-300" title={v.changeNote}>{v.changeNote}</span> : null}
                  </span>
                  <SkillVersionActions skillId={s.skillId} version={v.version} status={v.status} canApprove={canApprove} />
                </li>
              ))}
              {s.builtin ? (
                <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                  <span className="w-16 font-mono text-zinc-100">{s.builtin.version}</span>
                  <Badge value="builtin" tone="muted" label="Built-in" />
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-zinc-400">
                    <FileText className="size-3.5" aria-hidden />agents/skills/{s.skillId}.md
                    {live?.source === 'tenant' ? ' · shadowed by the tenant version; deprecating it falls back here' : ''}
                  </span>
                </li>
              ) : null}
            </ol>
          </section>
        </div>
      ) : null}
    </article>
  );
}
