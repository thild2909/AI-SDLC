'use client';
/**
 * AI Workspace — the core product experience (3 panels):
 *  Left: conversations + work in flight · Center: conversation with Claude, tool activity, proposals · Right: activity log,
 *  pending approvals and context. Talks to `/api/chat` (NDJSON stream) and executes confirmed proposals via tRPC.
 */
import {
  AlertTriangle, Brain, Check, ChevronRight, CircleDashed, ListChecks, Loader2, MessageSquarePlus, PanelRightClose, PanelRightOpen, Trash2, Wrench, X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui';
import { ACTION_TITLES, PLUGINS, TOOL_LABELS, parseNdjson, type ChatEvent, type ChatTurn, type Evaluation, type PlanStep, type ProposedAction } from '@/lib/chat';
import { describeError } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { parseMode, type AgentMode } from '@/lib/nav';
import { trpc } from '@/lib/trpc/react';
import type { CreateWorkItemInput } from '@/lib/trpc/types';
import { releaseAttachment, toMeta, toWire, useAttachments, type PendingAttachment } from './attachments';
import { AttachmentChip, Composer, ModeToggle, ProjectSelect } from './controls';
import { takeHandoff, useChatOptions, useThreads } from './store';
import { uid, type Proposal, type Thread, type ToolCall, type UiMessage } from './types';

const SUGGESTIONS = [
  'What are the agents working on right now, and what is blocked?',
  'Show pending approvals and escalations that need a human.',
  'Create a feature: add payment integration with Stripe checkout, including acceptance criteria.',
  'Summarise delivery KPIs for the last 7 days: verified vs claimed completion.',
];

export function Workspace({ owner, defaultMode = 'supervised', allowAutonomous = true, webSearchUnavailable }: { owner: string; defaultMode?: AgentMode; allowAutonomous?: boolean; webSearchUnavailable?: string | undefined }) {
  const router = useRouter();
  const params = useSearchParams();
  const { threads, ready, upsert, create, remove } = useThreads(owner);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  // Admin setting: Autonomous can be disabled for everyone (the server enforces it too).
  const allowed = (m: AgentMode): AgentMode => (allowAutonomous ? m : 'supervised');
  const [mode, setModeRaw] = useState<AgentMode>(allowed(params.get('mode') ? parseMode(params.get('mode')) : defaultMode));
  const setMode = (m: AgentMode) => setModeRaw(allowed(m));
  const [projectId, setProjectId] = useState(params.get('project') ?? '');
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<'activity' | 'approvals' | 'context'>('activity');
  const files = useAttachments();
  const { options, update: updateOptions } = useChatOptions();
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const bootstrapped = useRef(false);

  const projects = trpc.projects.list.useQuery(undefined, { staleTime: 60_000 });
  const inFlight = trpc.workItems.list.useQuery({ limit: 8, ...(projectId ? { projectId } : {}) }, { refetchInterval: 15_000 });
  const openInbox = trpc.inbox.list.useQuery({ status: 'open', limit: 20 }, { refetchInterval: 15_000 });

  const active = threads.find((t) => t.id === activeId) ?? null;
  const busy = !!active?.messages.some((m) => m.streaming);

  // open the thread from ?t= or start one from ?q= (home prompt hand-off)
  useEffect(() => {
    if (!ready || bootstrapped.current) return;
    bootstrapped.current = true;
    const t = params.get('t');
    const q = params.get('q');
    const handed = params.get('files') ? takeHandoff() : [];
    if (q || handed.length) { void send(q ?? '', true, handed); router.replace('/workspace'); return; }
    if (t && threads.some((x) => x.id === t)) setActiveId(t);
    else if (threads[0]) setActiveId(threads[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [active?.messages]);
  useEffect(() => { if (active) { setMode(active.mode); setProjectId(active.projectId ?? ''); } }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const patchMessage = useCallback((threadId: string, msgId: string, fn: (m: UiMessage) => UiMessage) => {
    upsert(threadId, (t) => ({ ...t, updatedAt: Date.now(), messages: t.messages.map((m) => (m.id === msgId ? fn(m) : m)) }));
  }, [upsert]);

  async function send(text: string, fresh = false, attached?: PendingAttachment[]) {
    const content = text.trim();
    if (busy || (!content && !attached?.length && !files.files.length)) return;
    const sending = attached ?? files.take();
    const wire = sending.map(toWire);
    sending.forEach(releaseAttachment);
    let thread = fresh ? null : active;
    const userMsg: UiMessage = { id: uid(), role: 'user', text: content, tools: [], proposals: [], ...(wire.length ? { attachments: wire.map(toMeta) } : {}) };
    const asstMsg: UiMessage = { id: uid(), role: 'assistant', text: '', tools: [], proposals: [], streaming: true, status: 'Connecting…' };
    if (!thread) {
      thread = { id: uid(), title: (content || wire.map((a) => a.name).join(', ')).slice(0, 80), createdAt: Date.now(), updatedAt: Date.now(), mode, projectId: projectId || undefined, messages: [userMsg, asstMsg] };
      create(thread);
      setActiveId(thread.id);
    } else {
      upsert(thread.id, (t) => ({ ...t, mode, projectId: projectId || undefined, updatedAt: Date.now(), messages: [...t.messages, userMsg, asstMsg] }));
    }
    setDraft('');
    const threadId = thread.id;
    // Earlier turns carry file names only; the new message carries the file content.
    const history: ChatTurn[] = [
      ...(fresh ? [] : thread.messages)
        .filter((m) => !m.error || m.text)
        .map((m) => ({ role: m.role, text: m.variant === 'note' ? `[Workspace note] ${m.text}` : m.text, ...(m.attachments?.length ? { attachments: m.attachments } : {}) })),
      { role: 'user', text: content, ...(wire.length ? { attachments: wire } : {}) },
    ];

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch('/api/chat', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ messages: history, mode, context: { projectId: projectId || undefined }, options: { ...options, webSearch: options.webSearch && !webSearchUnavailable } }),
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const { events, rest } = parseNdjson(buf);
        buf = rest;
        if (events.length) patchMessage(threadId, asstMsg.id, (m) => events.reduce(applyEvent, m));
      }
      patchMessage(threadId, asstMsg.id, (m) => ({ ...m, streaming: false, status: undefined }));
    } catch (e) {
      const aborted = ctrl.signal.aborted;
      patchMessage(threadId, asstMsg.id, (m) => ({ ...m, streaming: false, status: undefined, ...(aborted ? { text: m.text || '_Stopped._' } : { error: e instanceof Error ? e.message : String(e) }) }));
    } finally {
      abortRef.current = null;
    }
  }

  const stop = () => abortRef.current?.abort();
  const newThread = () => { stop(); setActiveId(null); setDraft(''); };

  // ── proposals (Supervised mode) ──
  const createWi = trpc.workItems.create.useMutation();
  const startWi = trpc.workItems.start.useMutation();
  const steer = trpc.tasks.steer.useMutation();
  const answer = trpc.questions.answer.useMutation();
  const utils = trpc.useUtils();

  async function decide(msgId: string, p: Proposal, approve: boolean) {
    if (!active) return;
    const threadId = active.id;
    const setState = (patch: Partial<Proposal>) => patchMessage(threadId, msgId, (m) => ({ ...m, proposals: m.proposals.map((x) => (x.id === p.id ? { ...x, ...patch } : x)) }));
    const note = (text: string) => upsert(threadId, (t) => ({ ...t, messages: [...t.messages, { id: uid(), role: 'user', variant: 'note', text, tools: [], proposals: [] }] }));
    if (!approve) {
      setState({ state: 'rejected' });
      note(`Rejected proposal: ${ACTION_TITLES[p.action.kind]} ${describeAction(p.action)}`);
      return;
    }
    setState({ state: 'running' });
    try {
      const { result, href } = await execute(p.action, p.id);
      setState({ state: 'done', result, ...(href ? { href } : {}) });
      note(`Confirmed and executed: ${ACTION_TITLES[p.action.kind]} ${describeAction(p.action)} → ${result}`);
      void utils.workItems.list.invalidate(); void utils.inbox.list.invalidate();
    } catch (e) {
      const err = describeError(e);
      setState({ state: 'failed', result: `${err.title}: ${err.message}` });
      note(`Tried to execute ${ACTION_TITLES[p.action.kind]} but the platform refused: ${err.title}: ${err.message}`);
    }
  }

  async function execute(a: ProposedAction, proposalId: string): Promise<{ result: string; href?: string }> {
    switch (a.kind) {
      case 'create_work_item': {
        // The proposal id makes a double click / retry of this confirmation idempotent on the platform.
        const wi = await createWi.mutateAsync({ ...(a.input as CreateWorkItemInput), idempotencyKey: `ws-proposal-${proposalId}` });
        return { result: `created ${wi.workItemId}`, href: `/work/${encodeURIComponent(wi.workItemId)}` };
      }
      case 'start_work_item':
        await startWi.mutateAsync({ id: a.input.id });
        return { result: 'started', href: `/work/${encodeURIComponent(a.input.id)}` };
      case 'steer_task':
        await steer.mutateAsync({ id: a.input.id, message: a.input.message } as Parameters<typeof steer.mutateAsync>[0]);
        return { result: 'steering sent', href: `/tasks/${encodeURIComponent(a.input.id)}` };
      case 'answer_question':
        await answer.mutateAsync({ id: a.input.id, ...(a.input.optionId ? { optionId: a.input.optionId } : {}), ...(a.input.answer ? { answer: a.input.answer } : {}) });
        return { result: 'answered' };
    }
  }

  const allTools = useMemo(() => (active?.messages ?? []).flatMap((m) => m.tools), [active?.messages]);
  const pending = useMemo(() => (active?.messages ?? []).flatMap((m) => m.proposals.filter((p) => p.state === 'pending').map((p) => ({ msgId: m.id, p }))), [active?.messages]);
  const projectList = projects.data?.items ?? [];

  return (
    <div className="flex h-dvh md:h-dvh">
      {/* ── Left: conversations + work in flight ── */}
      <aside aria-label="Conversations" className="hidden w-64 shrink-0 flex-col border-r border-line bg-sidebar lg:flex dark:border-line-dark dark:bg-sidebar-dark">
        <div className="flex items-center justify-between p-3">
          <p className="eyebrow px-1">Recent</p>
          <button type="button" className="btn-ghost" onClick={newThread} title="New conversation"><MessageSquarePlus className="size-4" aria-hidden /><span className="sr-only">New conversation</span></button>
        </div>
        <ul className="scroll-thin flex-1 space-y-0.5 overflow-y-auto px-2">
          {threads.length === 0 ? <li className="muted px-2 py-6 text-center text-xs">No conversations yet.</li> : null}
          {threads.map((t) => (
            <li key={t.id} className="group relative">
              <button
                type="button" onClick={() => setActiveId(t.id)} aria-current={t.id === activeId ? 'true' : undefined}
                className={`w-full truncate rounded-lg px-2 py-2 pr-7 text-left text-sm text-ink dark:text-zinc-100 ${t.id === activeId ? 'bg-hover dark:bg-hover-dark' : 'hover:bg-hover dark:hover:bg-hover-dark'}`}
              >{t.title}</button>
              <button type="button" onClick={() => { remove(t.id); if (t.id === activeId) setActiveId(null); }} className="absolute right-1 top-1 rounded p-1 text-zinc-400 opacity-0 hover:text-red-600 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100" aria-label={`Delete conversation ${t.title}`}>
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
        <div className="border-t border-line p-3 dark:border-line-dark">
          <div className="mb-2 flex items-center justify-between"><p className="eyebrow">Work in flight</p><Link href="/work" className="text-xs">All</Link></div>
          {inFlight.isLoading ? <p className="muted text-xs">Loading…</p> : inFlight.error ? <p className="text-xs text-red-700 dark:text-red-300">{describeError(inFlight.error).title}</p> : (
            <ul className="space-y-1.5">
              {(inFlight.data?.items ?? []).slice(0, 6).map((w) => (
                <li key={w.workItemId}>
                  <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="block rounded-md px-1 py-0.5 text-xs text-zinc-700 no-underline hover:bg-hover hover:no-underline dark:text-zinc-300 dark:hover:bg-hover-dark">
                    <span className="line-clamp-1 font-medium">{w.title}</span>
                    <span className="muted">{humanize(w.status)} · {w.riskTier}</span>
                  </Link>
                </li>
              ))}
              {inFlight.data?.items.length === 0 ? <li className="muted text-xs">No work items.</li> : null}
            </ul>
          )}
        </div>
      </aside>

      {/* ── Center: conversation ── */}
      <section aria-label="Conversation" className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 px-4">
          <h1 className="min-w-0 flex-1 truncate text-[17px] font-medium">{active?.title ?? 'New conversation'}</h1>
          <ProjectSelect projects={projectList} value={projectId} onChange={setProjectId} loading={projects.isLoading} />
          <ModeToggle mode={mode} onChange={setMode} compact autonomousDisabled={!allowAutonomous} />
          <button type="button" className="btn-ghost hidden xl:inline-flex" onClick={() => setRightOpen((v) => !v)} aria-label={rightOpen ? 'Hide side panel' : 'Show side panel'}>
            {rightOpen ? <PanelRightClose className="size-4" aria-hidden /> : <PanelRightOpen className="size-4" aria-hidden />}
          </button>
        </header>

        <div className="scroll-thin flex-1 overflow-y-auto" aria-live="polite">
          {!active ? (
            <EmptyState onPick={(s) => void send(s, true)} mode={mode} />
          ) : (
            <div className="mx-auto max-w-3xl space-y-8 px-4 py-8">
              {active.messages.map((m) => <MessageView key={m.id} m={m} onDecide={(p, ok) => void decide(m.id, p, ok)} />)}
              <div ref={endRef} />
            </div>
          )}
        </div>

        <div className="shrink-0 px-4 pb-4">
          <div className="mx-auto max-w-3xl">
            <Composer
              value={draft} onChange={setDraft} onSubmit={() => void send(draft)} onStop={stop} busy={busy} autoFocus
              attachments={files.files} onFiles={(f) => void files.add(f)} onRemoveAttachment={files.remove} notice={files.notice} onDismissNotice={files.dismiss}
              plus={{
                direction: 'up', projects: projectList, projectsLoading: projects.isLoading, projectId, onProject: setProjectId,
                options, onOptions: updateOptions, webSearchUnavailable, ...(files.canScreenshot ? { onScreenshot: () => void files.screenshot() } : {}),
              }}
              placeholder={mode === 'supervised' ? 'Give the AI a task or ask about your delivery… (changes need your confirmation)' : 'Give the AI a task… (autonomous: it will act within policy)'}
            />
            <p className="muted mt-2 text-center text-xs">Claude can make mistakes. Verify important results against evidence and gates.</p>
          </div>
        </div>
      </section>

      {/* ── Right: activity / approvals / context ── */}
      {rightOpen ? (
        <aside aria-label="Execution details" className="hidden w-80 shrink-0 flex-col border-l border-line bg-canvas xl:flex dark:border-line-dark dark:bg-canvas-dark">
          <div role="tablist" aria-label="Details" className="flex h-14 shrink-0 items-center gap-1 border-b border-line px-3 dark:border-line-dark">
            {([['activity', 'Activity', allTools.length], ['approvals', 'Approvals', pending.length + (openInbox.data?.items.length ?? 0)], ['context', 'Context', null]] as const).map(([k, label, n]) => (
              <button key={k} type="button" role="tab" aria-selected={rightTab === k} onClick={() => setRightTab(k)}
                className={`rounded-full px-3 py-1 text-xs font-medium ${rightTab === k ? 'bg-hover text-ink dark:bg-hover-dark dark:text-white' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}>
                {label}{n ? <span className="ml-1 rounded-full bg-ink px-1.5 text-[10px] text-white dark:bg-white dark:text-ink">{n}</span> : null}
              </button>
            ))}
          </div>
          <div className="scroll-thin flex-1 overflow-y-auto p-3 text-sm">
            {rightTab === 'activity' ? <ActivityLog tools={allTools} /> : null}
            {rightTab === 'approvals' ? (
              <div className="space-y-4">
                <div>
                  <p className="eyebrow mb-2">Proposed by AI ({pending.length})</p>
                  {pending.length === 0 ? <p className="muted text-xs">Nothing awaiting your confirmation.</p> : (
                    <ul className="space-y-2">{pending.map(({ msgId, p }) => <li key={p.id}><ProposalCard p={p} onDecide={(ok) => void decide(msgId, p, ok)} /></li>)}</ul>
                  )}
                </div>
                <div>
                  <div className="mb-2 flex items-center justify-between"><p className="eyebrow">Platform inbox (open)</p><Link href="/inbox" className="text-xs">Open inbox</Link></div>
                  {openInbox.error ? <p className="text-xs text-red-700 dark:text-red-300">{describeError(openInbox.error).title}</p> : (
                    <ul className="space-y-1.5">
                      {(openInbox.data?.items ?? []).map((i) => (
                        <li key={i.inboxItemId}>
                          <Link href={`/inbox?kind=${i.kind}`} className="block rounded-lg border border-line p-2 text-xs text-inherit no-underline hover:bg-sidebar hover:no-underline dark:border-line-dark dark:hover:bg-sidebar-dark">
                            <div className="mb-1 flex items-center gap-1"><Badge value={i.kind} tone={i.kind === 'escalation' ? 'bad' : i.kind === 'approval' ? 'warn' : 'info'} /></div>
                            <p className="line-clamp-2">{i.title}</p>
                          </Link>
                        </li>
                      ))}
                      {openInbox.data?.items.length === 0 ? <li className="muted text-xs">Inbox is clear.</li> : null}
                    </ul>
                  )}
                </div>
              </div>
            ) : null}
            {rightTab === 'context' ? (
              <dl className="space-y-3 text-xs">
                <div><dt className="eyebrow">Mode</dt><dd className="mt-1">{mode === 'supervised' ? 'Supervised: every change waits for your confirmation.' : 'Autonomous: the AI makes changes within policy. Gates and approvals still apply.'}</dd></div>
                <div><dt className="eyebrow">Project focus</dt><dd className="mt-1">{projectList.find((p) => p.projectId === projectId)?.name ?? 'All projects'}</dd></div>
                <div><dt className="eyebrow">Model</dt><dd className="mt-1 font-mono">{active?.messages.findLast((m) => m.model)?.model ?? 'claude (server default)'}</dd></div>
                <div><dt className="eyebrow">Plugins</dt><dd className="mt-1 flex flex-wrap gap-1">{PLUGINS.map((pl) => <span key={pl.id} className={`rounded-md px-1.5 py-0.5 ${options.plugins.includes(pl.id) ? 'bg-bubble dark:bg-bubble-dark' : 'text-zinc-400 line-through'}`}>{pl.label}</span>)}</dd></div>
                <div><dt className="eyebrow">Web search · Memory</dt><dd className="mt-1">{webSearchUnavailable ? 'Web search unavailable' : options.webSearch ? 'Web search on' : 'Web search off'} · {options.memory ? 'memory on' : 'memory off'}</dd></div>
                <div><dt className="eyebrow">Files</dt><dd className="mt-1 muted">Attached files are sent to the model with that message only; this browser keeps just their names.</dd></div>
                <div><dt className="eyebrow">Storage</dt><dd className="mt-1 muted">Conversations are kept in this browser only.</dd></div>
              </dl>
            ) : null}
          </div>
        </aside>
      ) : null}
    </div>
  );
}

function applyEvent(m: UiMessage, e: ChatEvent): UiMessage {
  switch (e.type) {
    case 'status': return { ...m, status: e.text };
    case 'plan': return { ...m, plan: { goal: e.goal, steps: e.steps } };
    case 'evaluation': return { ...m, evaluation: e.evaluation };
    case 'memory': return { ...m, memory: [...(m.memory ?? []), { action: e.action, text: e.text }] };
    case 'text': return { ...m, text: m.text + e.delta, status: undefined };
    case 'tool_start': return { ...m, status: `${TOOL_LABELS[e.name] ?? e.name}…`, tools: [...m.tools, { id: e.id, name: e.name, input: e.input, at: Date.now() }] };
    case 'tool_result': return { ...m, tools: m.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, summary: e.summary } : t)) };
    case 'proposal': return { ...m, proposals: [...m.proposals, { id: e.id, action: e.action, rationale: e.rationale, state: 'pending', at: Date.now() }] };
    case 'error': return { ...m, error: e.message, errorCode: e.code, streaming: false, status: undefined };
    case 'done': return { ...m, streaming: false, status: undefined, model: e.model };
  }
}

function describeAction(a: ProposedAction): string {
  switch (a.kind) {
    case 'create_work_item': return `"${a.input.title}" (${a.input.kind}) in project ${a.input.projectId}`;
    case 'start_work_item': return a.input.id;
    case 'steer_task': return `${a.input.id}: "${a.input.message}"`;
    case 'answer_question': return `${a.input.id}: ${a.input.answer ?? a.input.optionId ?? ''}`;
  }
}

function EmptyState({ onPick, mode }: { onPick: (s: string) => void; mode: AgentMode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center px-4 py-12 text-center">
      <h2 className="text-[28px] font-normal tracking-tight">What should the agents work on?</h2>
      <p className="muted mt-1 max-w-md text-sm">Ask about delivery status, create requirements, steer running tasks. {mode === 'supervised' ? 'Every change is proposed for your confirmation.' : 'Autonomous mode: changes are executed within policy.'}</p>
      <ul className="mt-8 grid w-full max-w-2xl gap-2 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <li key={s}><button type="button" onClick={() => onPick(s)} className="panel w-full px-4 py-3 text-left text-sm text-zinc-700 transition-colors hover:bg-sidebar dark:text-zinc-300 dark:hover:bg-sidebar-dark">{s}</button></li>
        ))}
      </ul>
    </div>
  );
}

function MessageView({ m, onDecide }: { m: UiMessage; onDecide: (p: Proposal, ok: boolean) => void }) {
  if (m.variant === 'note') {
    return <p className="muted flex items-center gap-1.5 text-xs"><Check className="size-3.5" aria-hidden />{m.text}</p>;
  }
  if (m.role === 'user') {
    return (
      <div className="flex flex-col items-end gap-2 animate-fade-in">
        {m.attachments?.length ? <ul className="flex max-w-[70%] flex-wrap justify-end gap-2" aria-label="Attached files">{m.attachments.map((a, i) => <AttachmentChip key={`${a.name}-${i}`} a={a} />)}</ul> : null}
        {m.text ? <div className="max-w-[70%] whitespace-pre-wrap rounded-3xl bg-bubble px-5 py-2.5 text-[15px] leading-7 text-ink dark:bg-bubble-dark dark:text-zinc-100">{m.text}</div> : null}
      </div>
    );
  }
  return (
    <div className="animate-fade-in">
      <div className="min-w-0 space-y-3">
        {m.plan ? <PlanView plan={m.plan} live={!!m.streaming} /> : null}
        {m.tools.length ? (
          <details className="group rounded-xl border border-line bg-sidebar text-xs dark:border-line-dark dark:bg-sidebar-dark" open={m.streaming}>
            <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 font-medium text-zinc-600 dark:text-zinc-300">
              <ChevronRight className="size-3.5 transition group-open:rotate-90" aria-hidden /><Wrench className="size-3.5" aria-hidden />
              {m.tools.length} step{m.tools.length === 1 ? '' : 's'} with platform tools
            </summary>
            <ul className="space-y-1 px-3 pb-2">{m.tools.map((t) => <ToolLine key={t.id} t={t} />)}</ul>
          </details>
        ) : null}
        {m.text ? <Markdown text={m.text} /> : null}
        {m.proposals.map((p) => <ProposalCard key={p.id} p={p} onDecide={(ok) => onDecide(p, ok)} />)}
        {m.evaluation ? <EvaluationView e={m.evaluation} /> : null}
        {m.memory?.length ? <ul className="space-y-1" aria-label="Memory changes">{m.memory.map((x, i) => <li key={i} className="muted flex items-center gap-1.5 text-xs"><Brain className="size-3.5" aria-hidden />{x.action === 'saved' ? 'Remembered' : 'Forgot'}: <span className="italic">{x.text}</span></li>)}</ul> : null}
        {m.status ? <p className="muted flex items-center gap-1.5 text-xs"><Loader2 className="size-3.5 animate-spin" aria-hidden />{m.status}</p> : null}
        {m.error ? (
          <div role="alert" className="flex gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100">
            <AlertTriangle className="size-4 shrink-0" aria-hidden />
            <div><p className="font-semibold">{m.errorCode === 'NOT_CONFIGURED' ? 'The assistant model is not configured' : m.errorCode === 'MAX_COST' ? 'Cost limit reached' : m.errorCode === 'MAX_ITERATIONS' ? 'Step limit reached' : 'Something went wrong'}</p><p className="mt-0.5">{m.error}</p></div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const STEP_ICON: Record<PlanStep['status'], string> = { pending: '○', in_progress: '◐', done: '●', blocked: '⊘', skipped: '–' };
const STEP_TONE: Record<PlanStep['status'], string> = {
  pending: 'text-zinc-400', in_progress: 'text-sky-600 dark:text-sky-400', done: 'text-emerald-600 dark:text-emerald-400', blocked: 'text-red-600 dark:text-red-400', skipped: 'text-zinc-400',
};

/** Planning: the agent's checklist for the goal (updated live while the turn runs). */
function PlanView({ plan, live }: { plan: { goal: string; steps: PlanStep[] }; live: boolean }) {
  const done = plan.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  return (
    <section className="rounded-xl border border-line p-3 text-xs dark:border-line-dark" aria-label="Plan">
      <p className="mb-1.5 flex items-center gap-1.5 font-medium text-zinc-600 dark:text-zinc-300"><ListChecks className="size-3.5" aria-hidden />Plan · {done}/{plan.steps.length}{live ? '' : ' steps'}<span className="muted min-w-0 truncate font-normal">— {plan.goal}</span></p>
      <ol className="space-y-1">{plan.steps.map((s, i) => (
        <li key={i} className="flex items-start gap-2">
          <span className={`w-3 shrink-0 text-center ${STEP_TONE[s.status]}`} aria-label={s.status}>{STEP_ICON[s.status]}</span>
          <span className={s.status === 'skipped' ? 'muted line-through' : ''}>{s.title}{s.note ? <span className="muted"> · {s.note}</span> : null}</span>
        </li>
      ))}</ol>
    </section>
  );
}

const OUTCOME: Record<Evaluation['outcome'], { label: string; cls: string }> = {
  achieved: { label: 'Goal achieved', cls: 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-100' },
  partially_achieved: { label: 'Partially achieved', cls: 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100' },
  blocked: { label: 'Blocked', cls: 'border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100' },
  needs_user: { label: 'Needs your input', cls: 'border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-100' },
  insufficient_evidence: { label: 'Not enough evidence', cls: 'border-zinc-200 bg-zinc-50 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100' },
};

/** Observation & evaluation: the agent's own verdict, with what it verified against the platform. */
function EvaluationView({ e }: { e: Evaluation }) {
  const o = OUTCOME[e.outcome];
  return (
    <section className={`rounded-xl border p-3 text-xs ${o.cls}`} aria-label="Outcome">
      <p className="font-semibold">{o.label}</p>
      <p className="mt-0.5">{e.summary}</p>
      {e.verified.length ? <ul className="mt-1.5 space-y-0.5">{e.verified.map((v, i) => <li key={i} className="flex gap-1.5"><Check className="mt-0.5 size-3 shrink-0" aria-hidden />{v}</li>)}</ul> : null}
      {e.openIssues.length ? <ul className="mt-1.5 space-y-0.5">{e.openIssues.map((v, i) => <li key={i} className="flex gap-1.5"><AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />{v}</li>)}</ul> : null}
      {e.grounding && e.grounding.checked ? (
        <p className="mt-1.5 opacity-80">{e.grounding.unsupported.length ? `Grounding: ${e.grounding.unsupported.length} of ${e.grounding.checked} linked items not found in tool results (${e.grounding.unsupported.join(', ')}). Treat them with care.` : `Grounding: all ${e.grounding.checked} linked items were confirmed by tool results.`}</p>
      ) : null}
    </section>
  );
}

function ToolLine({ t }: { t: ToolCall }) {
  return (
    <li className="flex items-start gap-1.5">
      {t.ok === undefined ? <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-sky-600" aria-label="running" /> : t.ok ? <Check className="mt-0.5 size-3 shrink-0 text-emerald-600" aria-label="ok" /> : <X className="mt-0.5 size-3 shrink-0 text-red-600" aria-label="failed" />}
      <span className="min-w-0"><span className="font-medium">{TOOL_LABELS[t.name] ?? t.name}</span>{t.summary ? <span className="muted"> · {t.summary}</span> : null}</span>
    </li>
  );
}

function ActivityLog({ tools }: { tools: ToolCall[] }) {
  if (!tools.length) return <p className="muted text-xs">Tool calls the AI makes against the platform appear here, in order.</p>;
  return (
    <ol className="relative space-y-3 border-l border-line pl-4 dark:border-line-dark">
      {tools.map((t) => (
        <li key={t.id} className="relative">
          <span className={`absolute -left-[21px] top-1 size-2.5 rounded-full ring-2 ring-white dark:ring-zinc-900 ${t.ok === undefined ? 'bg-sky-500' : t.ok ? 'bg-emerald-500' : 'bg-red-500'}`} aria-hidden />
          <p className="text-xs font-medium">{TOOL_LABELS[t.name] ?? t.name}</p>
          <p className="muted text-[11px]">{new Date(t.at).toLocaleTimeString()}{t.summary ? ` · ${t.summary}` : ''}</p>
          <pre className="mt-1 max-h-24 overflow-auto rounded bg-bubble p-1.5 font-mono text-[10px] dark:bg-bubble-dark">{JSON.stringify(t.input)}</pre>
        </li>
      ))}
    </ol>
  );
}

function ProposalCard({ p, onDecide }: { p: Proposal; onDecide: (ok: boolean) => void }) {
  const a = p.action;
  const fields: [string, string][] = Object.entries(a.input).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [humanize(k), String(v)]);
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50/70 p-3 text-sm dark:border-amber-800 dark:bg-amber-950/40">
      <div className="mb-1 flex items-center gap-2">
        <CircleDashed className="size-4 text-amber-600" aria-hidden />
        <p className="flex-1 font-semibold">{ACTION_TITLES[a.kind]}</p>
        <Badge value={p.state === 'pending' ? 'awaiting_approval' : p.state === 'done' ? 'completed' : p.state === 'running' ? 'running' : p.state} />
      </div>
      {p.rationale ? <p className="muted mb-2 text-xs">{p.rationale}</p> : null}
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 text-xs">
        {fields.map(([k, v]) => <div key={k} className="contents"><dt className="muted">{k}</dt><dd className="line-clamp-4 break-words">{v}</dd></div>)}
      </dl>
      {p.state === 'pending' ? (
        <div className="mt-3 flex gap-2">
          <button type="button" className="btn" onClick={() => onDecide(true)}><Check className="size-3.5" aria-hidden />Confirm</button>
          <button type="button" className="btn-secondary" onClick={() => onDecide(false)}>Reject</button>
        </div>
      ) : null}
      {p.state === 'running' ? <p className="muted mt-2 flex items-center gap-1 text-xs"><Loader2 className="size-3.5 animate-spin" aria-hidden />Executing…</p> : null}
      {p.result ? <p className={`mt-2 text-xs ${p.state === 'failed' ? 'text-red-700 dark:text-red-300' : ''}`}>{p.result}{p.href ? <> · <Link href={p.href}>Open</Link></> : null}</p> : null}
    </div>
  );
}

export type { Thread };
