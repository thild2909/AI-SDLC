'use client';
/**
 * AI Workspace — the core product experience (3 panels):
 *  Left: conversations + work in flight · Center: conversation with Claude, tool activity, proposals · Right: activity log,
 *  pending approvals and context. Talks to `/api/chat` (NDJSON stream) and executes confirmed proposals via tRPC.
 */
import {
  AlertTriangle, Check, ChevronRight, CircleDashed, Loader2, MessageSquarePlus, PanelRightClose, PanelRightOpen, Sparkles, Trash2, Wrench, X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui';
import { ACTION_TITLES, TOOL_LABELS, parseNdjson, type ChatEvent, type ChatTurn, type ProposedAction } from '@/lib/chat';
import { describeError } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { parseMode, type AgentMode } from '@/lib/nav';
import { trpc } from '@/lib/trpc/react';
import type { CreateWorkItemInput } from '@/lib/trpc/types';
import { Composer, ModeToggle, ProjectSelect } from './controls';
import { useThreads } from './store';
import { uid, type Proposal, type Thread, type ToolCall, type UiMessage } from './types';

const SUGGESTIONS = [
  'What are the agents working on right now, and what is blocked?',
  'Show pending approvals and escalations that need a human.',
  'Create a feature: add payment integration with Stripe checkout, including acceptance criteria.',
  'Summarise delivery KPIs for the last 7 days: verified vs claimed completion.',
];

export function Workspace({ defaultMode = 'supervised', allowAutonomous = true }: { defaultMode?: AgentMode; allowAutonomous?: boolean }) {
  const router = useRouter();
  const params = useSearchParams();
  const { threads, ready, upsert, create, remove } = useThreads();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  // Admin setting: Autonomous can be disabled for everyone (the server enforces it too).
  const allowed = (m: AgentMode): AgentMode => (allowAutonomous ? m : 'supervised');
  const [mode, setModeRaw] = useState<AgentMode>(allowed(params.get('mode') ? parseMode(params.get('mode')) : defaultMode));
  const setMode = (m: AgentMode) => setModeRaw(allowed(m));
  const [projectId, setProjectId] = useState(params.get('project') ?? '');
  const [rightOpen, setRightOpen] = useState(true);
  const [rightTab, setRightTab] = useState<'activity' | 'approvals' | 'context'>('activity');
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
    if (q) { void send(q, true); router.replace('/workspace'); return; }
    if (t && threads.some((x) => x.id === t)) setActiveId(t);
    else if (threads[0]) setActiveId(threads[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [active?.messages]);
  useEffect(() => { if (active) { setMode(active.mode); setProjectId(active.projectId ?? ''); } }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const patchMessage = useCallback((threadId: string, msgId: string, fn: (m: UiMessage) => UiMessage) => {
    upsert(threadId, (t) => ({ ...t, updatedAt: Date.now(), messages: t.messages.map((m) => (m.id === msgId ? fn(m) : m)) }));
  }, [upsert]);

  async function send(text: string, fresh = false) {
    const content = text.trim();
    if (!content || busy) return;
    let thread = fresh ? null : active;
    const userMsg: UiMessage = { id: uid(), role: 'user', text: content, tools: [], proposals: [] };
    const asstMsg: UiMessage = { id: uid(), role: 'assistant', text: '', tools: [], proposals: [], streaming: true, status: 'Connecting…' };
    if (!thread) {
      thread = { id: uid(), title: content.slice(0, 80), createdAt: Date.now(), updatedAt: Date.now(), mode, projectId: projectId || undefined, messages: [userMsg, asstMsg] };
      create(thread);
      setActiveId(thread.id);
    } else {
      upsert(thread.id, (t) => ({ ...t, mode, projectId: projectId || undefined, updatedAt: Date.now(), messages: [...t.messages, userMsg, asstMsg] }));
    }
    setDraft('');
    const threadId = thread.id;
    const history: ChatTurn[] = [...(fresh ? [] : thread.messages), userMsg]
      .filter((m) => !m.error || m.text)
      .map((m) => ({ role: m.role, text: m.variant === 'note' ? `[Workspace note] ${m.text}` : m.text }));

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await fetch('/api/chat', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ messages: history, mode, context: { projectId: projectId || undefined } }),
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
      const { result, href } = await execute(p.action);
      setState({ state: 'done', result, ...(href ? { href } : {}) });
      note(`Confirmed and executed: ${ACTION_TITLES[p.action.kind]} ${describeAction(p.action)} → ${result}`);
      void utils.workItems.list.invalidate(); void utils.inbox.list.invalidate();
    } catch (e) {
      const err = describeError(e);
      setState({ state: 'failed', result: `${err.title}: ${err.message}` });
      note(`Tried to execute ${ACTION_TITLES[p.action.kind]} but the platform refused: ${err.title}: ${err.message}`);
    }
  }

  async function execute(a: ProposedAction): Promise<{ result: string; href?: string }> {
    switch (a.kind) {
      case 'create_work_item': {
        const wi = await createWi.mutateAsync(a.input as CreateWorkItemInput);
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
      <aside aria-label="Conversations" className="hidden w-64 shrink-0 flex-col border-r border-zinc-200 bg-white/60 lg:flex dark:border-zinc-800 dark:bg-zinc-900/40">
        <div className="flex items-center justify-between p-3">
          <p className="eyebrow">Conversations</p>
          <button type="button" className="btn-ghost" onClick={newThread} title="New conversation"><MessageSquarePlus className="size-4" aria-hidden /><span className="sr-only">New conversation</span></button>
        </div>
        <ul className="scroll-thin flex-1 space-y-0.5 overflow-y-auto px-2">
          {threads.length === 0 ? <li className="muted px-2 py-6 text-center text-xs">No conversations yet.</li> : null}
          {threads.map((t) => (
            <li key={t.id} className="group relative">
              <button
                type="button" onClick={() => setActiveId(t.id)} aria-current={t.id === activeId ? 'true' : undefined}
                className={`w-full truncate rounded-lg px-2 py-1.5 pr-7 text-left text-sm ${t.id === activeId ? 'bg-zinc-200/70 font-medium dark:bg-zinc-800' : 'text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800/60'}`}
              >{t.title}</button>
              <button type="button" onClick={() => { remove(t.id); if (t.id === activeId) setActiveId(null); }} className="absolute right-1 top-1 rounded p-1 text-zinc-400 opacity-0 hover:text-red-600 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100" aria-label={`Delete conversation ${t.title}`}>
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
        <div className="border-t border-zinc-200 p-3 dark:border-zinc-800">
          <div className="mb-2 flex items-center justify-between"><p className="eyebrow">Work in flight</p><Link href="/work" className="text-xs">All</Link></div>
          {inFlight.isLoading ? <p className="muted text-xs">Loading…</p> : inFlight.error ? <p className="text-xs text-red-700 dark:text-red-300">{describeError(inFlight.error).title}</p> : (
            <ul className="space-y-1.5">
              {(inFlight.data?.items ?? []).slice(0, 6).map((w) => (
                <li key={w.workItemId}>
                  <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="block rounded-md px-1 py-0.5 text-xs text-zinc-700 no-underline hover:bg-zinc-100 hover:no-underline dark:text-zinc-300 dark:hover:bg-zinc-800">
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
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-zinc-200 px-4 dark:border-zinc-800">
          <Sparkles className="size-4 text-brand-600" aria-hidden />
          <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">{active?.title ?? 'New conversation'}</h1>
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
            <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
              {active.messages.map((m) => <MessageView key={m.id} m={m} onDecide={(p, ok) => void decide(m.id, p, ok)} />)}
              <div ref={endRef} />
            </div>
          )}
        </div>

        <div className="shrink-0 px-4 pb-4">
          <div className="mx-auto max-w-3xl">
            <Composer
              value={draft} onChange={setDraft} onSubmit={() => void send(draft)} onStop={stop} busy={busy} autoFocus
              placeholder={mode === 'supervised' ? 'Give the AI a task or ask about your delivery… (changes need your confirmation)' : 'Give the AI a task… (autonomous: it will act within policy)'}
            />
            <p className="muted mt-1.5 text-center text-[11px]">Claude can make mistakes. Verify important results against evidence and gates.</p>
          </div>
        </div>
      </section>

      {/* ── Right: activity / approvals / context ── */}
      {rightOpen ? (
        <aside aria-label="Execution details" className="hidden w-80 shrink-0 flex-col border-l border-zinc-200 bg-white/60 xl:flex dark:border-zinc-800 dark:bg-zinc-900/40">
          <div role="tablist" aria-label="Details" className="flex h-14 shrink-0 items-center gap-1 border-b border-zinc-200 px-3 dark:border-zinc-800">
            {([['activity', 'Activity', allTools.length], ['approvals', 'Approvals', pending.length + (openInbox.data?.items.length ?? 0)], ['context', 'Context', null]] as const).map(([k, label, n]) => (
              <button key={k} type="button" role="tab" aria-selected={rightTab === k} onClick={() => setRightTab(k)}
                className={`rounded-md px-2 py-1 text-xs font-medium ${rightTab === k ? 'bg-zinc-200/80 text-zinc-900 dark:bg-zinc-800 dark:text-white' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}>
                {label}{n ? <span className="ml-1 rounded-full bg-brand-600 px-1.5 text-[10px] text-white">{n}</span> : null}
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
                          <Link href={`/inbox?kind=${i.kind}`} className="block rounded-lg border border-zinc-200 p-2 text-xs text-inherit no-underline hover:bg-zinc-100 hover:no-underline dark:border-zinc-800 dark:hover:bg-zinc-800">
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
                <div><dt className="eyebrow">Mode</dt><dd className="mt-1">{mode === 'supervised' ? 'Supervised — every write is proposed and waits for your confirmation.' : 'Autonomous — the AI executes writes within platform policy; gates and human approvals still apply.'}</dd></div>
                <div><dt className="eyebrow">Project focus</dt><dd className="mt-1">{projectList.find((p) => p.projectId === projectId)?.name ?? 'All projects'}</dd></div>
                <div><dt className="eyebrow">Model</dt><dd className="mt-1 font-mono">{active?.messages.findLast((m) => m.model)?.model ?? 'claude (server default)'}</dd></div>
                <div><dt className="eyebrow">Tools available</dt><dd className="mt-1 flex flex-wrap gap-1">{Object.values(TOOL_LABELS).map((l) => <span key={l} className="rounded bg-zinc-100 px-1.5 py-0.5 dark:bg-zinc-800">{l}</span>)}</dd></div>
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
    case 'text': return { ...m, text: m.text + e.delta, status: undefined };
    case 'tool_start': return { ...m, status: `${TOOL_LABELS[e.name] ?? e.name}…`, tools: [...m.tools, { id: e.id, name: e.name, input: e.input, at: Date.now() }] };
    case 'tool_result': return { ...m, tools: m.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, summary: e.summary } : t)) };
    case 'proposal': return { ...m, proposals: [...m.proposals, { id: e.id, action: e.action, rationale: e.rationale, state: 'pending' }] };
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
    <div className="hero-glow flex min-h-full flex-col items-center justify-center px-4 py-12 text-center">
      <span className="mb-4 grid size-12 place-items-center rounded-2xl bg-gradient-to-br from-brand-500 via-indigo-500 to-pink-500 text-white shadow-lg"><Sparkles className="size-6" aria-hidden /></span>
      <h2 className="text-xl font-semibold tracking-tight">What should the agents work on?</h2>
      <p className="muted mt-1 max-w-md text-sm">Ask about delivery status, create requirements, steer running tasks. {mode === 'supervised' ? 'Every change is proposed for your confirmation.' : 'Autonomous mode: changes are executed within policy.'}</p>
      <ul className="mt-6 grid w-full max-w-2xl gap-2 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <li key={s}><button type="button" onClick={() => onPick(s)} className="panel w-full p-3 text-left text-sm transition hover:border-brand-300 hover:shadow-md dark:hover:border-brand-700">{s}</button></li>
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
      <div className="flex justify-end animate-fade-in">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-zinc-900 px-4 py-2.5 text-sm text-white dark:bg-zinc-100 dark:text-zinc-900">{m.text}</div>
      </div>
    );
  }
  return (
    <div className="flex gap-3 animate-fade-in">
      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-gradient-to-br from-brand-500 to-indigo-600 text-white" aria-hidden><Sparkles className="size-3.5" /></span>
      <div className="min-w-0 flex-1 space-y-2">
        {m.tools.length ? (
          <details className="group rounded-xl border border-zinc-200 bg-zinc-50/80 text-xs dark:border-zinc-800 dark:bg-zinc-900/60" open={m.streaming}>
            <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 font-medium text-zinc-600 dark:text-zinc-300">
              <ChevronRight className="size-3.5 transition group-open:rotate-90" aria-hidden /><Wrench className="size-3.5" aria-hidden />
              {m.tools.length} step{m.tools.length === 1 ? '' : 's'} with platform tools
            </summary>
            <ul className="space-y-1 px-3 pb-2">{m.tools.map((t) => <ToolLine key={t.id} t={t} />)}</ul>
          </details>
        ) : null}
        {m.text ? <Markdown text={m.text} /> : null}
        {m.proposals.map((p) => <ProposalCard key={p.id} p={p} onDecide={(ok) => onDecide(p, ok)} />)}
        {m.status ? <p className="muted flex items-center gap-1.5 text-xs"><Loader2 className="size-3.5 animate-spin" aria-hidden />{m.status}</p> : null}
        {m.error ? (
          <div role="alert" className="flex gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100">
            <AlertTriangle className="size-4 shrink-0" aria-hidden />
            <div><p className="font-semibold">{m.errorCode === 'NOT_CONFIGURED' ? 'Claude is not configured' : 'Something went wrong'}</p><p className="mt-0.5">{m.error}</p></div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ToolLine({ t }: { t: ToolCall }) {
  return (
    <li className="flex items-start gap-1.5">
      {t.ok === undefined ? <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-sky-600" aria-label="running" /> : t.ok ? <Check className="mt-0.5 size-3 shrink-0 text-emerald-600" aria-label="ok" /> : <X className="mt-0.5 size-3 shrink-0 text-red-600" aria-label="failed" />}
      <span className="min-w-0"><span className="font-medium">{TOOL_LABELS[t.name] ?? t.name}</span>{t.summary ? <span className="muted"> — {t.summary}</span> : null}</span>
    </li>
  );
}

function ActivityLog({ tools }: { tools: ToolCall[] }) {
  if (!tools.length) return <p className="muted text-xs">Tool calls the AI makes against the platform appear here, in order.</p>;
  return (
    <ol className="relative space-y-3 border-l border-zinc-200 pl-4 dark:border-zinc-800">
      {tools.map((t) => (
        <li key={t.id} className="relative">
          <span className={`absolute -left-[21px] top-1 size-2.5 rounded-full ring-2 ring-white dark:ring-zinc-900 ${t.ok === undefined ? 'bg-sky-500' : t.ok ? 'bg-emerald-500' : 'bg-red-500'}`} aria-hidden />
          <p className="text-xs font-medium">{TOOL_LABELS[t.name] ?? t.name}</p>
          <p className="muted text-[11px]">{new Date(t.at).toLocaleTimeString()}{t.summary ? ` · ${t.summary}` : ''}</p>
          <pre className="mt-1 max-h-24 overflow-auto rounded bg-zinc-100 p-1.5 font-mono text-[10px] dark:bg-zinc-800">{JSON.stringify(t.input)}</pre>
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
