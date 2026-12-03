'use client';
/**
 * AI Workspace — the core product experience. Left: this page's conversation list (recents.tsx; all of them on /chats),
 * selected with `?t=`. Center: conversation with Claude, tool activity, proposals · Right:
 * activity log, pending approvals, context and work in flight. Talks to `/api/chat` (NDJSON stream) and executes confirmed proposals via tRPC.
 *
 * An answer runs on the server (lib/server/chat-runs.ts), not in this page: leaving the page, switching conversation,
 * a hidden / suspended tab or a dropped connection only detaches the reader, and the page re-attaches from the last
 * event it applied (`runId` + `cursor` on the message). Only the Stop button cancels the run (DELETE on the server).
 */
import {
  AlertTriangle, ArrowDown, Brain, Check, ChevronRight, CircleDashed, Layers, ListChecks, Loader2, MessageSquarePlus, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, RotateCcw, Wrench, X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Component, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { DeliverablesPane } from '@/components/deliverables/pane';
import { ResizeHandle, usePanelWidth } from '@/components/resize-handle';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui';
import { ACTION_TITLES, PLUGINS, TOOL_LABELS, isTerminal, parseNdjson, type ChatAttachment, type ChatEvent, type ChatTurn, type Evaluation, type PlanStep, type ProposedAction, type WireEvent } from '@/lib/chat';
import { CONTINUE_PROMPT, codeForHttp, describeTurnFailure, proposalRecovery, retryHistory, toTurns, type TurnErrorCode } from '@/lib/chat-recovery';
import { lastSavedDocument, workItemOfThread } from '@/lib/deliverables';
import { describeError } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { parseMode, type AgentMode } from '@/lib/nav';
import { trpc } from '@/lib/trpc/react';
import type { CreateWorkItemInput } from '@/lib/trpc/types';
import { releaseAttachment, toMeta, toWire, useAttachments, type PendingAttachment } from './attachments';
import { ComposerBar } from './composer-bar';
import { ProjectRequired } from './project-required';
import { RecentChats } from './recents';
import { AttachmentChip, Composer } from './controls';
import { cancelRun, pickQueued, takeHandoff, useChatOptions, useThreads } from './store';
import { uid, type AskCard, type DecisionInput, type Proposal, type QueuedPrompt, type Thread, type ToolCall, type UiMessage } from './types';
import { AskCardView, DecisionCard, ProposalRecoveryActions, cardRail } from './decision-cards';

const SUGGESTIONS = [
  'What are the agents working on right now, and what is blocked?',
  'Show pending approvals and escalations that need a human.',
  'Create a feature: add payment integration with Stripe checkout, including acceptance criteria.',
  'Summarise delivery KPIs for the last 7 days: verified vs claimed completion.',
];

const CHATS_KEY = 'msn.ws.chatsOpen';

export function Workspace({ owner, defaultMode = 'supervised', allowAutonomous = true, webSearchUnavailable, canCreateProjects = false }: { owner: string; defaultMode?: AgentMode; allowAutonomous?: boolean; webSearchUnavailable?: string | undefined; canCreateProjects?: boolean }) {
  const router = useRouter();
  const params = useSearchParams();
  const { threads, ready, upsert, create } = useThreads(owner);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  // Admin setting: Autonomous can be disabled for everyone (the server enforces it too).
  const allowed = (m: AgentMode): AgentMode => (allowAutonomous ? m : 'supervised');
  const [mode, setModeRaw] = useState<AgentMode>(allowed(params.get('mode') ? parseMode(params.get('mode')) : defaultMode));
  const setMode = (m: AgentMode) => setModeRaw(allowed(m));
  const [projectId, setProjectId] = useState(params.get('project') ?? '');
  /** A new chat sent without a project: held here until the user picks / creates one, then sent (ProjectRequired). */
  const [needProject, setNeedProject] = useState<{ text: string; fresh: boolean; attached?: PendingAttachment[] | undefined } | null>(null);
  const [rightOpen, setRightOpen] = useState(true);
  // Chats column: shown beside the conversation from lg (hideable, remembered); a drawer below lg.
  const [chatsOpen, setChatsOpen] = useState(true);
  const [chatsDrawer, setChatsDrawer] = useState(false);
  useEffect(() => { setChatsOpen(localStorage.getItem(CHATS_KEY) !== '0'); }, []);
  const toggleChats = () => setChatsOpen((v) => { localStorage.setItem(CHATS_KEY, v ? '0' : '1'); return !v; });
  const showChats = () => { if (window.matchMedia('(min-width: 1024px)').matches) toggleChats(); else setChatsDrawer(true); };
  useEffect(() => {
    if (!chatsDrawer) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setChatsDrawer(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [chatsDrawer]);
  // draggable dividers: conversation width next to the deliverables preview, details panel width
  const [chatW, setChatW, resetChatW] = usePanelWidth('msn.ws.chatWidth', 480, 360, 1000);
  const [asideW, setAsideW, resetAsideW] = usePanelWidth('msn.ws.asideWidth', 320, 260, 560);
  const [rightTab, setRightTab] = useState<'activity' | 'approvals' | 'context'>('activity');
  const files = useAttachments();
  const { options, update: updateOptions } = useChatOptions();
  /** Live readers by assistant message id. Aborting one only detaches this page; the run goes on on the server. */
  const readers = useRef(new Map<string, AbortController>());
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /** Following the latest message (the reader is at the bottom). A ref so streamed chunks read it without re-renders. */
  const stickRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const bootstrapped = useRef(false);
  /**
   * Several tabs of the workspace share the conversations (localStorage, synced): only one of them — the leader, via
   * a Web Lock — re-attaches to running answers and sends queued prompts, so a prompt is never sent twice.
   */
  const [leader, setLeader] = useState(false);
  const leaderRef = useRef(false);
  leaderRef.current = leader;
  useEffect(() => {
    const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
    if (!locks) { setLeader(true); return; }
    const ctrl = new AbortController();
    let release = () => {};
    locks.request(`msn-workspace:${owner}`, { signal: ctrl.signal }, () => new Promise<void>((res) => { release = res; setLeader(true); })).catch(() => undefined);
    return () => { ctrl.abort(); release(); setLeader(false); };
  }, [owner]);
  /** Bumped when a dispatched turn settles, so the queue is looked at again. */
  const [queueTick, setQueueTick] = useState(0);

  const projects = trpc.projects.list.useQuery(undefined, { staleTime: 60_000 });
  const inFlight = trpc.workItems.list.useQuery({ limit: 8, ...(projectId ? { projectId } : {}) }, { refetchInterval: 15_000 });
  const openInbox = trpc.inbox.list.useQuery({ status: 'open', limit: 20 }, { refetchInterval: 15_000 });

  const active = threads.find((t) => t.id === activeId) ?? null;
  const busy = !!active?.messages.some((m) => m.streaming);
  /** The console was updated while this tab was open: new cards / events may not render — ask for a reload. */
  const [staleBuild, setStaleBuild] = useState(false);

  // open the thread from ?t= or start one from ?q= (home prompt hand-off)
  useEffect(() => {
    if (!ready || bootstrapped.current) return;
    bootstrapped.current = true;
    const t = params.get('t');
    const q = params.get('q');
    const handed = params.get('files') ? takeHandoff() : [];
    // The new conversation's own URL (/workspace?t=<id>) replaces the hand-off one in the activeId effect below; a
    // blanket replace('/workspace') here raced it and left the open chat without its ?t= link.
    if (q?.trim() || handed.length) { void send(q ?? '', true, handed); return; }
    if (q !== null) router.replace('/workspace');
    if (t && threads.some((x) => x.id === t)) setActiveId(t);
    // /workspace?project=X (sidebar folder "+", project page): a new conversation in that project, never another
    // project's latest chat; plain /workspace reopens the most recent conversation
    else if (!params.get('project') && params.get('new') !== '1' && threads[0]) setActiveId(threads[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // Links (history, project page) navigate with ?t=; keep the open conversation and the URL in step.
  const tParam = params.get('t');
  const projectParam = params.get('project');
  const newParam = params.get('new');
  useEffect(() => {
    if (!ready || !bootstrapped.current) return;
    if (tParam && tParam !== activeId && threads.some((x) => x.id === tParam)) setActiveId(tParam);
    if (!tParam && params.get('new') === '1') { setActiveId(null); setProjectId(projectParam ?? ''); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tParam, projectParam, newParam, ready]);
  useEffect(() => {
    if (!ready || !bootstrapped.current) return;
    if (activeId && tParam !== activeId) router.replace(`/workspace?t=${encodeURIComponent(activeId)}`, { scroll: false });
    else if (!activeId && tParam) router.replace('/workspace', { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);
  // The open conversation was deleted (chats column, /chats, another tab).
  useEffect(() => { if (ready && activeId && !threads.some((t) => t.id === activeId)) setActiveId(null); }, [threads, activeId, ready]);

  // Follow the answer only while the reader is at the bottom (ChatGPT / Claude): scrolling up to read stops the
  // auto-scroll and shows a "jump to latest" button; reaching the bottom again (or sending) resumes it.
  const stickToBottom = useCallback((smooth = false) => {
    stickRef.current = true;
    setAtBottom(true);
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  // A conversation opened (sidebar, reload): start at its latest message.
  useEffect(() => { if (active?.id) requestAnimationFrame(() => stickToBottom()); }, [active?.id, stickToBottom]);
  // Content grows while an answer streams (text, cards, images): keep the bottom in view only when following.
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const follow = () => { if (stickRef.current) el.scrollTop = el.scrollHeight; };
    const ro = new ResizeObserver(follow);
    ro.observe(content);
    return () => ro.disconnect();
  }, [active?.id]);
  useEffect(() => { if (stickRef.current) { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; } }, [active?.messages]);
  /** Any scroll: following again once the reader is back at the bottom. */
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (bottom) stickRef.current = true;
    setAtBottom(bottom);
  };
  /** A deliberate move up (wheel, touch, keys) stops following at once, before the next streamed chunk lands. */
  const releaseStick = () => { stickRef.current = false; };
  const onKeyScroll = (e: ReactKeyboardEvent) => { if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) releaseStick(); };
  useEffect(() => { if (active) { setMode(active.mode); setProjectId(active.projectId ?? ''); } }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const patchMessage = useCallback((threadId: string, msgId: string, fn: (m: UiMessage) => UiMessage) => {
    upsert(threadId, (t) => ({ ...t, updatedAt: Date.now(), messages: t.messages.map((m) => (m.id === msgId ? fn(m) : m)) }));
  }, [upsert]);

  /**
   * Composer / suggestions / hand-off. While the open conversation's assistant is still working, a typed message is
   * queued (shown, removable) and sent as soon as the answer ends — the user never has to wait to give the next
   * instruction. Files need a free composer (their content cannot be kept in the queue).
   */
  async function send(text: string, fresh = false, attached?: PendingAttachment[], project = projectId) {
    const content = text.trim();
    if (!fresh && busy && active) {
      if (!content || attached?.length || files.files.length) return;
      enqueue(active.id, { id: uid(), text: content, kind: 'user' });
      setDraft('');
      stickToBottom(true); // the queued card is at the bottom: show it
      return;
    }
    if (!content && !attached?.length && !files.files.length) return;
    // A new conversation must belong to a project: hold the message (text stays in the composer) and ask for one.
    if ((fresh || !active) && !project) {
      setNeedProject({ text: content, fresh, attached });
      if (!draft.trim() && content) setDraft(content);
      return;
    }
    setNeedProject(null);
    const sending = attached ?? files.take();
    const wire = sending.map(toWire);
    sending.forEach(releaseAttachment);
    setDraft('');
    stickToBottom(); // a new turn always follows its answer, wherever the reader was
    await startTurn(fresh ? null : active, content, wire, mode, project);
  }
  /** Project picked / created for the held message: scope the chat to it and send the message. */
  const continueWithProject = (id: string) => {
    setProjectId(id);
    const held = needProject;
    setNeedProject(null);
    if (held) void send(held.attached ? held.text : (draft.trim() || held.text), held.fresh, held.attached, id);
  };

  /** Append the user's message + a streaming answer to `base` (or a new conversation) and run the turn. */
  async function startTurn(base: Thread | null, content: string, wire: ChatAttachment[], turnMode: AgentMode, turnProject: string) {
    const userMsg: UiMessage = { id: uid(), role: 'user', text: content, tools: [], proposals: [], ...(wire.length ? { attachments: wire.map(toMeta) } : {}) };
    const asstMsg: UiMessage = { id: uid(), role: 'assistant', text: '', tools: [], proposals: [], streaming: true, status: 'Connecting…', runId: newRunId(), cursor: 0 };
    let threadId: string;
    if (!base) {
      const thread: Thread = { id: uid(), title: (content || wire.map((a) => a.name).join(', ')).slice(0, 80), createdAt: Date.now(), updatedAt: Date.now(), mode: turnMode, projectId: turnProject || undefined, messages: [userMsg, asstMsg] };
      create(thread);
      setActiveId(thread.id);
      threadId = thread.id;
    } else {
      threadId = base.id;
      upsert(threadId, (t) => ({ ...t, mode: turnMode, projectId: turnProject || undefined, updatedAt: Date.now(), messages: [...t.messages, userMsg, asstMsg] }));
    }
    // Earlier turns carry file names only; the new message carries the file content.
    const history: ChatTurn[] = [
      ...toTurns(base ? base.messages : []),
      { role: 'user', text: content, ...(wire.length ? { attachments: wire } : {}) },
    ];
    await streamTurn(threadId, asstMsg.id, asstMsg.runId!, history, turnMode, turnProject);
  }

  // ── queue: prompts typed while busy + automatic continuations, persisted on the thread ──
  const enqueue = useCallback((threadId: string, q: QueuedPrompt) => {
    upsert(threadId, (t) => {
      const queue = t.queue ?? [];
      if (q.kind === 'auto' && queue.some((x) => x.kind === 'auto' && x.afterMsgId === q.afterMsgId)) return t;
      return { ...t, queue: [...queue, q] };
    });
  }, [upsert]);
  const dequeue = useCallback((threadId: string, id: string) => upsert(threadId, (t) => ({ ...t, queue: (t.queue ?? []).filter((x) => x.id !== id) })), [upsert]);
  /** Every card of an assistant message is settled → the agent resumes on its own (computed from the latest state). */
  const continueAfterCards = (threadId: string, msgId: string) =>
    enqueue(threadId, { id: uid(), kind: 'auto', afterMsgId: msgId, text: 'Continue from where you stopped, using my decisions and answers above.' });
  const dispatching = useRef(new Set<string>());
  useEffect(() => {
    if (!ready || !leader) return;
    for (const t of threads) {
      if (dispatching.current.has(t.id)) continue;
      const item = pickQueued(t);
      if (!item) continue;
      dispatching.current.add(t.id);
      dequeue(t.id, item.id);
      void startTurn(t, item.text, [], t.mode, t.projectId ?? '').finally(() => { dispatching.current.delete(t.id); setQueueTick((n) => n + 1); });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads, ready, leader, queueTick]);

  /** Apply streamed run events to a message, exactly once each (a reconnect may replay events already applied). */
  const applyWire = useCallback((threadId: string, msgId: string, events: WireEvent[]) => {
    // An event from a newer server: the page cannot show it (ignored by applyEvent), but the answer keeps going.
    if (events.some((ev) => !KNOWN_EVENTS.has(ev.type))) setStaleBuild(true);
    // A turn that completed resets the automatic-recovery budget of the conversation.
    if (events.some((ev) => ev.type === 'done')) upsert(threadId, (t) => (t.recoveries ? { ...t, recoveries: 0 } : t));
    patchMessage(threadId, msgId, (m) => events.reduce<UiMessage>((acc, ev) => {
      if (ev.type === 'ping') return acc;
      if (typeof ev.seq === 'number') {
        if (ev.seq < (acc.cursor ?? 0)) return acc;
        return { ...applyEvent(acc, ev), cursor: ev.seq + 1 };
      }
      return applyEvent(acc, ev);
    }, m));
  }, [patchMessage, upsert]);

  const fail = useCallback((threadId: string, msgId: string, code: TurnErrorCode, message: string) => {
    patchMessage(threadId, msgId, (m) => ({ ...m, streaming: false, status: undefined, error: message, errorCode: code }));
  }, [patchMessage]);

  /** Read one NDJSON response into the message. Throws when the connection breaks (or the reader is detached). */
  async function pump(threadId: string, msgId: string, res: Response, after: number): Promise<{ terminal: boolean; after: number }> {
    const serverBuild = res.headers.get('x-msn-build');
    if (serverBuild && process.env.MSN_BUILD_STAMP && serverBuild !== process.env.MSN_BUILD_STAMP) setStaleBuild(true);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let terminal = false;
    // The server sends a ping every 15 s: a silent connection is dead (suspended tab, network change) → reconnect.
    let last = Date.now();
    const watchdog = setInterval(() => { if (Date.now() - last > STALL_MS) void reader.cancel().catch(() => undefined); }, 5_000);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        last = Date.now();
        buf += decoder.decode(value, { stream: true });
        const { events, rest } = parseNdjson(buf);
        buf = rest;
        for (const ev of events) {
          if (typeof ev.seq === 'number') after = Math.max(after, ev.seq + 1);
          if (isTerminal(ev)) terminal = true;
        }
        if (events.length) applyWire(threadId, msgId, events);
      }
    } finally { clearInterval(watchdog); }
    return { terminal, after };
  }

  /**
   * Follow run `runId` from event `after` until it ends: reconnects after a dropped connection (backoff), stops only
   * when the run finished, the user pressed Stop, the page left (detach) or the server no longer knows the run.
   */
  async function follow(threadId: string, msgId: string, runId: string, after: number, ctrl: AbortController) {
    let delay = 1_000;
    while (!ctrl.signal.aborted) {
      let res: Response | null = null;
      try {
        res = await fetchHeaders(`/api/chat/runs/${encodeURIComponent(runId)}?after=${after}`, { cache: 'no-store' }, ctrl.signal, 20_000);
      } catch { res = null; }
      if (ctrl.signal.aborted) return;
      if (res?.status === 404) {
        if (after === 0) fail(threadId, msgId, 'NETWORK', 'The console server could not be reached. Check your connection, then retry.');
        else fail(threadId, msgId, 'INTERRUPTED', 'The answer is no longer on the server (the console was restarted, or it finished too long ago to replay).');
        // Autonomous: the flow must not stop on an infrastructure hiccup — resume it once on its own (bounded per thread).
        const t = threadsRef.current.find((x) => x.id === threadId);
        if (t?.mode === 'autonomous' && (t.recoveries ?? 0) < MAX_RECOVERIES) {
          upsert(threadId, (x) => ({ ...x, recoveries: (x.recoveries ?? 0) + 1 }));
          enqueue(threadId, { id: uid(), kind: 'auto', text: RECOVER_PROMPT });
        }
        return;
      }
      if (res?.status === 401) {
        // The run keeps working on the server: keep the answer live; it resumes here after signing in again (focus /
        // visibility re-attaches). Stop and queued messages stay available meanwhile.
        patchMessage(threadId, msgId, (m) => (m.streaming ? { ...m, status: 'Your session ended. Sign in again (e.g. in a new tab): the answer keeps running on the server and continues here.' } : m));
        return;
      }
      if (res && res.ok && res.body) {
        try {
          const r = await pump(threadId, msgId, res, after);
          if (r.after > after) delay = 1_000;
          after = r.after;
          if (r.terminal) return;
        } catch { if (ctrl.signal.aborted) return; }
      }
      // Connection lost / server busy: the run goes on on the server; try again shortly.
      patchMessage(threadId, msgId, (m) => (m.streaming ? { ...m, status: 'Connection lost: reconnecting to the running answer…' } : m));
      await sleep(delay, ctrl.signal);
      delay = Math.min(delay * 2, 15_000);
    }
  }

  /** Re-attach this page to a run already going on on the server (after a reload, a page switch, a hidden tab). */
  async function attach(threadId: string, msgId: string, runId: string, after: number) {
    if (readers.current.has(msgId)) return;
    const ctrl = new AbortController();
    readers.current.set(msgId, ctrl);
    try { await follow(threadId, msgId, runId, after, ctrl); } finally { if (readers.current.get(msgId) === ctrl) readers.current.delete(msgId); }
  }

  /**
   * Start one assistant turn as server run `runId`, streamed into message `msgId` (already in the thread, streaming).
   * Shared by send, Retry and Continue. Failures are recorded on the message with a code (→ the right recovery actions).
   */
  async function streamTurn(threadId: string, msgId: string, runId: string, history: ChatTurn[], turnMode: AgentMode, turnProject: string) {
    const ctrl = new AbortController();
    readers.current.set(msgId, ctrl);
    try {
      let res: Response;
      try {
        // Uploading attachments counts before the headers: a generous limit, then the run is looked up instead.
        res = await fetchHeaders('/api/chat', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runId, messages: history, mode: turnMode, context: { projectId: turnProject || undefined }, options: { ...options, webSearch: options.webSearch && !webSearchUnavailable } }),
        }, ctrl.signal, 120_000);
      } catch {
        if (ctrl.signal.aborted) return;
        // The request may have reached the server before the connection broke: follow the run if it exists.
        await follow(threadId, msgId, runId, 0, ctrl);
        return;
      }
      // A proxy error (502/503/504) can come after the run already started on the console: look for it first.
      if (res.status >= 502 && res.status <= 504) { await follow(threadId, msgId, runId, 0, ctrl); return; }
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({})) as { error?: string; title?: string; code?: string };
        fail(threadId, msgId, codeForHttp(res.status, body.code), body.error ?? body.title ?? `The chat request failed (HTTP ${res.status}).`);
        return;
      }
      let after = 0;
      try {
        const r = await pump(threadId, msgId, res, 0);
        if (r.terminal) return;
        after = r.after;
      } catch { if (ctrl.signal.aborted) return; }
      // The stream ended without a final event (proxy timeout, network change): the run goes on, re-attach.
      await follow(threadId, msgId, runId, after, ctrl);
    } finally {
      if (readers.current.get(msgId) === ctrl) readers.current.delete(msgId);
    }
  }

  // Re-attach every answer still running on the server (all conversations, not only the open one): after a reload or
  // coming back to this page, when the tab becomes visible again, when the network comes back.
  const resumeAll = useRef(() => {});
  resumeAll.current = () => {
    if (!leaderRef.current) return;
    for (const t of threadsRef.current) for (const m of t.messages) {
      if (m.role === 'assistant' && m.streaming && m.runId && !readers.current.has(m.id)) void attach(t.id, m.id, m.runId, m.cursor ?? 0);
    }
  };
  // Also when another tab left an answer running (synced in through storage) and when this tab becomes the leader.
  useEffect(() => { if (ready && leader) resumeAll.current(); }, [ready, leader, threads]);
  useEffect(() => {
    const wake = () => { if (document.visibilityState === 'visible') resumeAll.current(); };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    const all = readers.current;
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
      // Leaving the page: detach only. The answers keep running on the server; coming back re-attaches.
      for (const c of all.values()) c.abort();
      all.clear();
    };
  }, []);

  /** Retry: replace the failed answer at `msgId` with a fresh one for the same question. */
  async function retryTurn(msgId: string) {
    if (!active || busy) return;
    const idx = active.messages.findIndex((m) => m.id === msgId);
    const plan = retryHistory(active.messages, idx);
    if (!plan) return;
    const threadId = active.id;
    const runId = newRunId();
    const fresh: UiMessage = { id: uid(), role: 'assistant', text: '', tools: [], proposals: [], streaming: true, runId, cursor: 0,
      status: plan.hadAttachments ? 'Retrying (attached files are not kept after sending: re-attach them if needed)…' : 'Retrying…' };
    upsert(threadId, (t) => ({ ...t, updatedAt: Date.now(), messages: [...t.messages.slice(0, idx), fresh, ...t.messages.slice(idx + 1)] }));
    await streamTurn(threadId, fresh.id, runId, plan.history, active.mode, active.projectId ?? '');
  }

  /** Continue: the agent picks up from its partial work (after a step / cost limit or a cut-off answer). */
  const continueTurn = () => { void send(CONTINUE_PROMPT); };

  /** Stop (the only way an answer is cancelled): cancel the run on the server, then stop reading it. */
  const stop = () => {
    if (!active) return;
    for (const m of active.messages) {
      if (!m.streaming) continue;
      readers.current.get(m.id)?.abort();
      readers.current.delete(m.id);
      if (m.runId) void cancelRun(m.runId);
      patchMessage(active.id, m.id, (x) => ({ ...x, streaming: false, status: undefined, text: x.text || '_Stopped._' }));
    }
    // Stop means stop: the agent does not resume on its own. Instructions the user typed stay queued (they go next).
    upsert(active.id, (t) => ({ ...t, queue: (t.queue ?? []).filter((q) => q.kind === 'user') }));
  };
  // A new conversation does not stop the current answer: it keeps running (and shows up again in the chats column).
  /** A new conversation stays in the open conversation's project (shown in the header, clearable there). */
  const newThread = () => { setActiveId(null); setDraft(''); };

  // ── proposals (Supervised mode) ──
  const createWi = trpc.workItems.create.useMutation();
  const startWi = trpc.workItems.start.useMutation();
  const steer = trpc.tasks.steer.useMutation();
  const answer = trpc.questions.answer.useMutation();
  const decideInbox = trpc.inbox.decide.useMutation();
  const utils = trpc.useUtils();

  async function decide(msgId: string, p: Proposal, approve: boolean, extra: DecisionInput = {}, retry = false) {
    if (!active) return;
    const threadId = active.id;
    const setState = (patch: Partial<Proposal>) => patchMessage(threadId, msgId, (m) => ({ ...m, proposals: m.proposals.map((x) => (x.id === p.id ? { ...x, ...patch } : x)) }));
    const note = (text: string) => upsert(threadId, (t) => ({ ...t, messages: [...t.messages, { id: uid(), role: 'user', variant: 'note', text, tools: [], proposals: [] }] }));
    if (!approve) {
      setState({ state: 'rejected' });
      note(`Rejected proposal: ${ACTION_TITLES[p.action.kind]} ${describeAction(p.action)}${extra.rationale ? ` (reason: ${extra.rationale})` : ''}`);
      continueAfterCards(threadId, msgId);
      return;
    }
    const attempts = (p.attempts ?? 0) + 1;
    setState({ state: 'running', decision: extra, attempts, result: undefined });
    try {
      // Never mark it failed while the call is still in flight (a retry could apply it twice): say it is slow instead.
      const slow = setTimeout(() => setState({ result: 'Still waiting for the platform… You can keep chatting meanwhile.' }), SLOW_EXECUTE_MS);
      const outcome = await execute(p.action, p.id, extra).finally(() => clearTimeout(slow));
      if (!outcome || typeof outcome.result !== 'string') throw new StaleClientError(p.action.kind);
      const { result, href } = outcome;
      setState({ state: 'done', result, ...(href ? { href } : {}) });
      note(`${retry ? 'Retried and executed' : 'Confirmed and executed'}: ${ACTION_TITLES[p.action.kind]} ${describeAction(p.action)} → ${result}`);
      continueAfterCards(threadId, msgId);
      void utils.workItems.list.invalidate(); void utils.inbox.list.invalidate();
    } catch (e) {
      const stale = e instanceof StaleClientError;
      const err = stale ? { title: 'Page out of date', message: e.message } : describeError(e);
      setState({ state: 'failed', result: `${err.title}: ${err.message}`, stale });
      // The agent is told only once (first failure); retries that fail again just update the card.
      if (!retry) {
        note(`Tried to execute ${ACTION_TITLES[p.action.kind]} but it failed: ${err.title}: ${err.message}`);
        continueAfterCards(threadId, msgId);
      }
    }
  }

  /** Retry a failed proposal with the same decision (create is idempotent through the proposal id). */
  const retryProposal = (msgId: string, p: Proposal) => {
    if (proposalRecovery(p) !== 'retry') return;
    // Only the execute path can fail (a plain reject is recorded locally), so a retry always executes; the stored
    // decision carries a "request changes" (reject + reason) or the chosen escalation option.
    void decide(msgId, p, true, p.decision ?? {}, true);
  };
  /** An expired proposal is never executed: ask the assistant for a fresh one based on the current platform state. */
  const askAgain = (p: Proposal) => { void send(`Please check the current state and propose this again if it is still needed: ${ACTION_TITLES[p.action.kind]} ${describeAction(p.action)}.`); };

  function answerAsk(msgId: string, ask: AskCard, answers: Record<string, string>) {
    if (!active) return;
    const threadId = active.id;
    patchMessage(threadId, msgId, (m) => ({ ...m, asks: (m.asks ?? []).map((x) => (x.id === ask.id ? { ...x, state: 'answered', answers } : x)) }));
    const lines = ask.questions.map((q) => `- ${q.text}\n  → ${answers[q.id]?.trim() || '(no answer)'}`).join('\n');
    upsert(threadId, (t) => ({ ...t, messages: [...t.messages, { id: uid(), role: 'user', variant: 'note', text: `My answers:\n${lines}`, tools: [], proposals: [] }] }));
    continueAfterCards(threadId, msgId);
  }

  async function execute(a: ProposedAction, proposalId: string, extra: DecisionInput = {}): Promise<{ result: string; href?: string }> {
    switch (a.kind) {
      case 'decide_approval': {
        const r = await decideInbox.mutateAsync({ id: a.input.inboxItemId, decision: { decision: extra.reject ? 'reject' : 'approve', packageHash: a.input.packageHash, rationale: extra.rationale?.trim() || 'Approved in the Workspace chat after reviewing the package' } });
        if (extra.reject) return { result: `changes requested: ${extra.rationale ?? ''}` };
        return { result: (r as { awaitingSecondApprover?: boolean }).awaitingSecondApprover ? 'approved; waiting for a second approver' : 'approved' };
      }
      case 'resolve_escalation': {
        const opt = extra.optionId ?? a.input.recommended ?? a.input.options[0]?.id ?? 'retry';
        await decideInbox.mutateAsync({ id: a.input.inboxItemId, decision: { decision: 'resolve', optionId: opt, rationale: extra.rationale?.trim() || `Chose "${opt}" in the Workspace chat` } });
        return { result: `resolved: ${opt}` };
      }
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
      default: {
        // A newer server can send a card this page does not know yet (the tab was opened before an update).
        const unknown: never = a;
        throw new StaleClientError((unknown as { kind?: string }).kind);
      }
    }
  }

  const allTools = useMemo(() => (active?.messages ?? []).flatMap((m) => m.tools), [active?.messages]);
  const pending = useMemo(() => (active?.messages ?? []).flatMap((m) => m.proposals.filter((p) => p.state === 'pending').map((p) => ({ msgId: m.id, p }))), [active?.messages]);
  const projectList = projects.data?.items ?? [];
  /** The project of the open conversation, or the one a new conversation will start in (sidebar folder "+", project page). */
  const projectName = projectId ? projectList.find((p) => p.projectId === projectId)?.name : undefined;
  /** Re-scoping the open conversation moves it into (or out of) that project's folder in the sidebar right away. */
  const changeProject = (v: string) => {
    if (v && needProject && !active) { continueWithProject(v); return; }
    setProjectId(v);
    if (active && (active.projectId ?? '') !== v) upsert(active.id, (t) => ({ ...t, projectId: v || undefined }));
  };

  /** The work item this conversation drives: its SDLC deliverables fill the preview pane. One chat = one work item, no picker. */
  const chatWorkItem = useMemo(() => workItemOfThread(active), [active]);
  /** The document the assistant saved last in this chat: the preview opens it. */
  const savedDoc = useMemo(() => lastSavedDocument(active), [active]);
  const savedKey = savedDoc?.callId ?? null;
  useEffect(() => { if (savedKey) setRightOpen(true); }, [savedKey]);
  const preview = rightOpen && !!chatWorkItem;
  const details = (
      <>
      <div role="tablist" aria-label="Details" className="flex h-14 shrink-0 items-end gap-1 border-b border-line px-3 dark:border-line-dark">
        {([['activity', 'Activity', allTools.length], ['approvals', 'Approvals', pending.length + (openInbox.data?.items.length ?? 0)], ['context', 'Context', null]] as const).map(([k, label, n]) => (
          <button key={k} type="button" role="tab" aria-selected={rightTab === k} onClick={() => setRightTab(k)}
            className="tab !px-2.5 text-[13px]">
            {label}{n ? <span className="count">{n}</span> : null}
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
                <ul className="space-y-2">{pending.map(({ msgId, p }) => <li key={p.id}><ProposalCard p={p} onDecide={(ok, extra) => void decide(msgId, p, ok, extra)} onRetry={() => retryProposal(msgId, p)} onAskAgain={() => askAgain(p)} /></li>)}</ul>
              )}
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between"><p className="eyebrow">Platform inbox (open)</p><Link href="/inbox" className="text-xs">Open inbox</Link></div>
              {openInbox.error ? <p className="text-xs text-red-700 dark:text-red-300">{describeError(openInbox.error).title}</p> : (
                <ul className="space-y-1.5">
                  {(openInbox.data?.items ?? []).map((i) => (
                    <li key={i.inboxItemId}>
                      <Link href={`/inbox?kind=${i.kind}`} className="block rounded-lg border border-line bg-canvas p-2.5 text-xs text-inherit no-underline transition-colors hover:border-zinc-300 hover:no-underline dark:border-line-dark dark:bg-canvas-dark dark:hover:border-zinc-700">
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
            <div><dt className="eyebrow">Plugins</dt><dd className="mt-1 flex flex-wrap gap-1">{PLUGINS.map((pl) => <span key={pl.id} className={`rounded-md px-1.5 py-0.5 ${options.plugins.includes(pl.id) ? 'bg-canvas ring-1 ring-line ring-inset dark:bg-bubble-dark dark:ring-line-dark' : 'text-zinc-400 line-through'}`}>{pl.label}</span>)}</dd></div>
            <div><dt className="eyebrow">Web search · Memory</dt><dd className="mt-1">{webSearchUnavailable ? 'Web search unavailable' : options.webSearch ? 'Web search on' : 'Web search off'} · {options.memory ? 'memory on' : 'memory off'}</dd></div>
            <div><dt className="eyebrow">Files</dt><dd className="mt-1 muted">Attached files are sent to the model with that message only; this browser keeps just their names.</dd></div>
            <div><dt className="eyebrow">Storage</dt><dd className="mt-1 muted">Conversations are kept in this browser only.</dd></div>
            <div>
              <dt className="eyebrow flex items-center justify-between">Work in flight <Link href="/work" className="text-xs font-normal">All</Link></dt>
              <dd className="mt-1">
                {inFlight.isLoading ? <p className="muted">Loading…</p> : inFlight.error ? <p className="text-red-700 dark:text-red-300">{describeError(inFlight.error).title}</p> : (
                  <ul className="-mx-1.5 space-y-0.5">
                    {(inFlight.data?.items ?? []).slice(0, 6).map((w) => (
                      <li key={w.workItemId}>
                        <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="block rounded-lg px-1.5 py-1 text-zinc-700 no-underline hover:bg-hover hover:no-underline dark:text-zinc-300 dark:hover:bg-hover-dark">
                          <span className="line-clamp-1 font-medium text-ink dark:text-zinc-100">{w.title}</span>
                          <span className="muted">{humanize(w.status)} · <span className="font-mono">{w.riskTier}</span></span>
                        </Link>
                      </li>
                    ))}
                    {inFlight.data?.items.length === 0 ? <li className="muted px-1.5">No work items.</li> : null}
                  </ul>
                )}
              </dd>
            </div>
          </dl>
        ) : null}
      </div>
      </>
  );

  const chats = (
    <>
      <div className="flex h-14 shrink-0 items-center gap-1 pr-2 pl-4">
        <h2 className="flex-1 font-sans text-label font-medium tracking-normal text-zinc-500 dark:text-zinc-400">Chats</h2>
        <button type="button" className="btn-ghost !size-8 !p-0" onClick={() => { newThread(); setChatsDrawer(false); }} title="New conversation" aria-label="New conversation">
          <MessageSquarePlus className="size-4" aria-hidden />
        </button>
        <button type="button" className="btn-ghost hidden !size-8 !p-0 lg:inline-flex" onClick={toggleChats} title="Hide chats" aria-label="Hide chats">
          <PanelLeftClose className="size-4" aria-hidden />
        </button>
        <button type="button" className="btn-ghost !size-8 !p-0 lg:hidden" onClick={() => setChatsDrawer(false)} aria-label="Close chats">
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <RecentChats owner={owner} activeId={activeId} projects={projectList} canMove onNavigate={() => setChatsDrawer(false)} />
      </div>
    </>
  );

  return (
    <div className="flex h-full min-h-0 overflow-hidden bg-content dark:bg-content-dark"
      style={{ ['--chat-w' as string]: `${chatW}px`, ['--aside-w' as string]: `${asideW}px` }}>
      {/* ── Left: conversations (lg+: a column; below: a drawer) ── */}
      {chatsOpen ? (
        <aside aria-label="Chats" className="hidden w-60 shrink-0 flex-col border-r border-line bg-page/60 lg:flex dark:border-line-dark dark:bg-page-dark/60">{chats}</aside>
      ) : null}
      {chatsDrawer ? (
        <>
          <div className="fixed inset-0 z-40 bg-black/10 backdrop-blur-[2px] lg:hidden" aria-hidden onClick={() => setChatsDrawer(false)} />
          <aside aria-label="Chats" className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col bg-content shadow-float lg:hidden dark:bg-content-dark">{chats}</aside>
        </>
      ) : null}
      {/* ── Center: conversation ── */}
      <section aria-label="Conversation" className={`flex min-w-0 flex-1 flex-col ${preview ? 'xl:w-[min(var(--chat-w),calc(100%-420px))] xl:flex-none' : ''}`}>
        <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 sm:px-4">
          <button type="button" className={`btn-ghost !size-8 !p-0 ${chatsOpen ? 'lg:hidden' : ''}`} onClick={showChats} title="Show chats" aria-label="Show chats">
            <PanelLeftOpen className="size-4" aria-hidden />
          </button>
          <h1 className="min-w-0 flex-1 basis-40 truncate font-sans text-[15px] leading-6 font-medium tracking-normal">
            {projectName && projectId ? <><Link href={`/projects/${encodeURIComponent(projectId)}`} className="text-zinc-500 no-underline hover:text-ink hover:underline dark:text-zinc-400 dark:hover:text-zinc-50">{projectName}</Link>{!active ? <button type="button" onClick={() => changeProject('')} className="ml-0.5 rounded p-0.5 align-middle text-zinc-400 hover:bg-hover hover:text-ink dark:hover:bg-hover-dark dark:hover:text-zinc-50" aria-label={`Start outside ${projectName}`} title="Start this conversation outside the project"><X className="size-3.5" aria-hidden /></button> : null}<span className="px-1.5 text-zinc-400" aria-hidden>/</span></> : null}
            {active?.title ?? 'New conversation'}
          </h1>
          {active ? <button type="button" className="btn-ghost" onClick={newThread} title="New conversation"><MessageSquarePlus className="size-4" aria-hidden /><span className="sr-only">New conversation</span></button> : null}
          {chatWorkItem ? <Link href={`/work/${encodeURIComponent(chatWorkItem)}/deliverables`} className="btn-ghost text-xs xl:hidden" title="SDLC deliverables"><Layers className="size-4" aria-hidden />Deliverables</Link> : null}
          <button type="button" className="btn-ghost hidden xl:inline-flex" onClick={() => setRightOpen((v) => !v)} aria-label={rightOpen ? 'Hide side panel' : 'Show side panel'}>
            {rightOpen ? <PanelRightClose className="size-4" aria-hidden /> : <PanelRightOpen className="size-4" aria-hidden />}
          </button>
        </header>
        {staleBuild ? (
          <div role="alert" className="flex items-center gap-2 border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100">
            <span className="flex-1">The console was updated while this page was open. Reload to get the latest cards and actions; your conversations are kept.</span>
            <button type="button" className="btn-secondary" onClick={() => window.location.reload()}>Reload</button>
            <button type="button" className="btn-ghost !size-7 !p-0" aria-label="Dismiss" onClick={() => setStaleBuild(false)}><X className="size-3.5" aria-hidden /></button>
          </div>
        ) : null}

        <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} onScroll={onScroll} onWheel={(e) => { if (e.deltaY < 0) releaseStick(); }} onTouchMove={releaseStick} onKeyDown={onKeyScroll}
          className="scroll-thin flex-1 overflow-y-auto" aria-live="polite">
          {!active ? (
            <EmptyState onPick={(s) => void send(s, true)} mode={mode} />
          ) : (
            <div ref={contentRef} className="mx-auto max-w-3xl space-y-7 px-3 py-6 sm:px-4 sm:py-8">
              {active.messages.map((m, i) => (
                <MessageBoundary key={m.id}><MessageView m={m} busy={busy} isLast={i === active.messages.length - 1}
                  onDecide={(p, ok, extra) => void decide(m.id, p, ok, extra)} onAnswer={(ask, answers) => answerAsk(m.id, ask, answers)}
                  onRetry={() => void retryTurn(m.id)} onContinue={continueTurn} onStopOthers={() => void stopAllMyRuns().then(() => retryTurn(m.id))}
                  onRetryProposal={(p) => retryProposal(m.id, p)} onAskAgain={askAgain} /></MessageBoundary>
              ))}
              {(active.queue ?? []).map((q) => <QueuedView key={q.id} q={q} onRemove={() => dequeue(active.id, q.id)} />)}
              <div ref={endRef} />
            </div>
          )}
        </div>
        {active && !atBottom ? (
          <button type="button" onClick={() => stickToBottom(true)} aria-label="Scroll to the latest message" title="Scroll to the latest message"
            className="absolute bottom-3 left-1/2 grid size-9 -translate-x-1/2 place-items-center rounded-full border border-line bg-canvas/85 text-zinc-600 shadow-md backdrop-blur transition hover:bg-canvas hover:text-ink dark:border-line-dark dark:bg-canvas-dark/85 dark:text-zinc-300 dark:hover:text-zinc-50">
            <ArrowDown className="size-4" aria-hidden />
            {busy ? <span className="absolute -top-0.5 -right-0.5 size-2 animate-pulse rounded-full bg-brand-500" aria-label="Answer still streaming" /> : null}
          </button>
        ) : null}
        </div>

        <div className="shrink-0 px-3 pb-2 sm:px-4 sm:pb-3">
          <div className="mx-auto max-w-3xl">
            <Composer
              value={draft} onChange={setDraft} onSubmit={() => void send(draft)} onStop={stop} busy={busy} queueWhileBusy autoFocus compact
              attachments={files.files} onFiles={(f) => void files.add(f)} onRemoveAttachment={files.remove} notice={files.notice} onDismissNotice={files.dismiss}
              plus={{
                direction: 'up', options, onOptions: updateOptions, webSearchUnavailable, ...(files.canScreenshot ? { onScreenshot: () => void files.screenshot() } : {}),
              }}
              placeholder={busy ? 'Queue a follow-up… (sent when this answer finishes)' : mode === 'supervised' ? 'Give the AI a task or ask about your delivery…' : 'Give the AI a task… (autonomous)'}
            />
            <ComposerBar owner={owner} projects={projectList} projectsLoading={projects.isLoading} projectId={projectId} onProject={changeProject}
              mode={mode} onMode={setMode} autonomousDisabled={!allowAutonomous} direction="up" />
            {needProject && !projectId ? (
              <ProjectRequired projects={projectList} canCreate={canCreateProjects} onPick={continueWithProject} onDismiss={() => setNeedProject(null)} />
            ) : null}
          </div>
        </div>
      </section>

      {/* ── Right: deliverables preview (conversation drives work items) or activity / approvals / context ── */}
      {preview ? (
        <ResizeHandle className="hidden xl:block" value={chatW} onChange={setChatW} onReset={resetChatW} min={360} max={1000} grows="left" label="Resize conversation" />
      ) : rightOpen ? (
        <ResizeHandle className="hidden xl:block" value={asideW} onChange={setAsideW} onReset={resetAsideW} min={260} max={560} grows="right" label="Resize side panel" />
      ) : null}
      {preview && chatWorkItem ? (
        <div className="hidden min-h-0 min-w-0 flex-1 overflow-hidden xl:flex">
          <DeliverablesPane key={chatWorkItem} workItemId={chatWorkItem}
            focus={savedDoc && savedDoc.workItemId === chatWorkItem ? { key: savedDoc.callId, kind: savedDoc.kind } : null} activity={details} activityCount={allTools.length + pending.length} onClose={() => setRightOpen(false)} />
        </div>
      ) : rightOpen ? (
        <aside aria-label="Execution details" className="hidden w-[min(var(--aside-w),45%)] shrink-0 flex-col bg-page/60 xl:flex dark:bg-page-dark/60">
          {details}
        </aside>
      ) : null}
    </div>
  );
}

/** The page's code is older than the server's (tab opened before a console update). */
class StaleClientError extends Error {
  constructor(kind: string | undefined) {
    super(`This page is out of date: it cannot run "${kind ?? 'unknown'}" cards from the updated console. Reload the page (Ctrl+F5) and confirm again; nothing was executed.`);
    this.name = 'StaleClientError';
  }
}

/** No byte (not even the 15 s ping) for this long: the connection is dead, re-attach. */
const STALL_MS = 45_000;

/** Run id chosen here, so Stop can cancel the run even before the server answered the request. */
function newRunId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${uid()}${uid()}`;
}

/** Autonomous answers cut off by a console restart that are resumed automatically, per conversation. */
const MAX_RECOVERIES = 3;
const RECOVER_PROMPT = 'Your previous answer was cut off (the console server restarted). Check the current platform state and continue from where you stopped; do not repeat steps that already succeeded.';
/** A confirmed card's platform call slower than this shows a "still waiting" note. */
const SLOW_EXECUTE_MS = 20_000;
const KNOWN_EVENTS = new Set<string>(['status', 'plan', 'ask', 'evaluation', 'memory', 'text', 'tool_start', 'tool_result', 'proposal', 'error', 'done', 'continuation', 'stopped', 'ping']);

/**
 * fetch with a limit on the time to the response headers only (a half-dead connection after a network change hangs
 * there with no error): the body keeps streaming without a limit and is aborted by `signal` only.
 */
async function fetchHeaders(url: string, init: RequestInit, signal: AbortSignal, ms: number): Promise<Response> {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), ms);
  signal.addEventListener('abort', () => c.abort(), { once: true });
  try { return await fetch(url, { ...init, signal: c.signal }); } finally { clearTimeout(timer); }
}

/** Stop every answer of this user still running on the server (concurrent-answer limit reached). */
async function stopAllMyRuns(): Promise<void> {
  await fetch('/api/chat/runs', { method: 'DELETE' }).catch(() => undefined);
}

/** One message that fails to render (data from another page version) must not take the whole workspace down. */
class MessageBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <p role="alert" className="muted rounded-lg border border-line p-3 text-xs dark:border-line-dark">This message could not be displayed (the page may be out of date: reload it). The conversation continues below.</p>;
  }
}

/** A prompt waiting for the current answer: typed by the user (queued) or the automatic continuation. */
function QueuedView({ q, onRemove }: { q: QueuedPrompt; onRemove: () => void }) {
  if (q.kind === 'auto') {
    return (
      <p className="muted flex items-center gap-1.5 text-xs">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
        <span className="flex-1">{q.afterMsgId ? 'The assistant continues on its own once every card above is decided or answered.' : 'The assistant resumes on its own after the current answer.'}</span>
        <button type="button" className="underline underline-offset-2" onClick={onRemove}>Cancel</button>
      </p>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1 opacity-70">
      <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl border border-dashed border-line bg-bubble px-4 py-2.5 text-[15px] leading-7 text-ink sm:max-w-[75%] dark:border-line-dark dark:bg-bubble-dark dark:text-zinc-100">{q.text}</div>
      <p className="muted flex items-center gap-2 text-xs">Queued: sent when the current answer finishes<button type="button" className="underline underline-offset-2" onClick={onRemove}>Remove</button></p>
    </div>
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

function applyEvent(m: UiMessage, e: ChatEvent): UiMessage {
  switch (e.type) {
    case 'status': return { ...m, status: e.text };
    case 'plan': return { ...m, plan: { goal: e.goal, steps: e.steps } };
    case 'ask': return { ...m, asks: [...(m.asks ?? []), { id: e.id, questions: e.questions, context: e.context, state: 'pending' }] };
    case 'evaluation': return { ...m, evaluation: e.evaluation };
    case 'memory': return { ...m, memory: [...(m.memory ?? []), { action: e.action, text: e.text }] };
    case 'text': return { ...m, text: m.text + e.delta, status: undefined };
    case 'tool_start': return { ...m, status: `${TOOL_LABELS[e.name] ?? e.name}…`, tools: [...m.tools, { id: e.id, name: e.name, input: e.input, at: Date.now() }] };
    case 'tool_result': return { ...m, tools: m.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, summary: e.summary } : t)) };
    case 'proposal': return { ...m, proposals: [...m.proposals, { id: e.id, action: e.action, rationale: e.rationale, state: 'pending', at: Date.now() }] };
    case 'error': return { ...m, error: e.message, errorCode: e.code, streaming: false, status: undefined };
    case 'done': return { ...m, streaming: false, status: undefined, model: e.model };
    case 'continuation': return { ...m, status: `Autonomous continuation ${e.round}/${e.max}: the goal is not done yet, continuing…` };
    case 'stopped': return { ...m, streaming: false, status: undefined, text: m.text || '_Stopped._' };
    case 'ping': return m;
    default: return m; // an event from a newer server: ignored (the page shows the reload banner)
  }
}

function describeAction(a: ProposedAction): string {
  switch (a.kind) {
    case 'create_work_item': return `"${a.input.title}" (${a.input.kind}) in project ${a.input.projectId}`;
    case 'start_work_item': return a.input.id;
    case 'steer_task': return `${a.input.id}: "${a.input.message}"`;
    case 'answer_question': return `${a.input.id}: ${a.input.answer ?? a.input.optionId ?? ''}`;
    case 'decide_approval': return `${a.input.action} (${a.input.summary})`;
    case 'resolve_escalation': return `${a.input.inboxItemId}: ${a.input.reason}`;
  }
}

function EmptyState({ onPick, mode }: { onPick: (s: string) => void; mode: AgentMode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center px-4 py-10 text-center">
      <svg viewBox="0 0 24 24" className="mb-4 size-9 text-brand-500" fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
      <h2 className="text-[24px] leading-8 font-semibold tracking-tight sm:text-[28px]">What should the agents work on?</h2>
      <p className="muted mt-1.5 max-w-md text-sm leading-6">Ask about delivery status, create requirements, steer running tasks. {mode === 'supervised' ? 'Every change is proposed for your confirmation.' : 'Autonomous mode: changes are executed within policy.'}</p>
      <ul className="mt-8 grid w-full max-w-2xl gap-2 sm:grid-cols-2">
        {SUGGESTIONS.map((s) => (
          <li key={s}><button type="button" onClick={() => onPick(s)} className="h-full w-full rounded-2xl border border-line bg-canvas px-4 py-3 text-left text-sm leading-5 text-zinc-700 shadow-card transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-ink dark:border-line-dark dark:bg-canvas-dark dark:text-zinc-300 dark:hover:border-zinc-600 dark:hover:bg-hover-dark dark:hover:text-white">{s}</button></li>
        ))}
      </ul>
    </div>
  );
}

interface MessageViewProps {
  m: UiMessage; busy: boolean; isLast: boolean;
  onDecide: (p: Proposal, ok: boolean, extra?: DecisionInput) => void; onAnswer: (ask: AskCard, answers: Record<string, string>) => void;
  onRetry: () => void; onContinue: () => void; onStopOthers: () => void; onRetryProposal: (p: Proposal) => void; onAskAgain: (p: Proposal) => void;
}

function MessageView({ m, busy, isLast, onDecide, onAnswer, onRetry, onContinue, onStopOthers, onRetryProposal, onAskAgain }: MessageViewProps) {
  if (m.variant === 'note') {
    return <p className="muted flex items-start gap-1.5 border-l-2 border-zinc-200 py-0.5 pl-3 text-xs whitespace-pre-line dark:border-zinc-700"><Check className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden /><span className="min-w-0 break-words">{m.text}</span></p>;
  }
  if (m.role === 'user') {
    return (
      <div className="flex flex-col items-end gap-2 animate-fade-in">
        {m.attachments?.length ? <ul className="flex max-w-[88%] flex-wrap justify-end gap-2 sm:max-w-[75%]" aria-label="Attached files">{m.attachments.map((a, i) => <AttachmentChip key={`${a.name}-${i}`} a={a} />)}</ul> : null}
        {m.text ? <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl bg-bubble px-4 py-2.5 text-[15px] leading-7 text-ink sm:max-w-[75%] dark:bg-bubble-dark dark:text-zinc-100">{m.text}</div> : null}
      </div>
    );
  }
  return (
    <div className="flex gap-3 animate-fade-in">
      <svg viewBox="0 0 24 24" className={`mt-1.5 hidden size-5 shrink-0 text-brand-500 sm:block ${m.streaming ? 'animate-spin [animation-duration:3s]' : ''}`} fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
      <div className="min-w-0 flex-1 space-y-3">
        {m.plan ? <PlanView plan={m.plan} live={!!m.streaming} /> : null}
        {m.tools.length ? (
          <details className="group rounded-xl border border-line bg-canvas text-xs dark:border-line-dark dark:bg-canvas-dark" open={m.streaming}>
            <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-lg px-3 py-2 font-medium text-zinc-600 hover:text-ink dark:text-zinc-300 dark:hover:text-white">
              <ChevronRight className="size-3.5 transition group-open:rotate-90" aria-hidden /><Wrench className="size-3.5 text-brand-600 dark:text-brand-400" aria-hidden />
              {m.tools.length} step{m.tools.length === 1 ? '' : 's'} with platform tools
            </summary>
            <ul className="space-y-1 border-t border-line px-3 py-2 dark:border-line-dark">{m.tools.map((t) => <ToolLine key={t.id} t={t} />)}</ul>
          </details>
        ) : null}
        {m.text ? <div className="prose-reading"><Markdown text={m.text} /></div> : null}
        {m.proposals.map((p) => <ProposalCard key={p.id} p={p} onDecide={(ok, extra) => onDecide(p, ok, extra)} onRetry={() => onRetryProposal(p)} onAskAgain={() => onAskAgain(p)} />)}
        {(m.asks ?? []).map((a) => <AskCardView key={a.id} ask={a} onAnswer={(answers) => onAnswer(a, answers)} />)}
        {m.evaluation ? <EvaluationView e={m.evaluation} /> : null}
        {m.memory?.length ? <ul className="space-y-1" aria-label="Memory changes">{m.memory.map((x, i) => <li key={i} className="muted flex items-center gap-1.5 text-xs"><Brain className="size-3.5" aria-hidden />{x.action === 'saved' ? 'Remembered' : 'Forgot'}: <span className="italic">{x.text}</span></li>)}</ul> : null}
        {m.status ? <p className="flex items-center gap-1.5 text-xs text-brand-700 dark:text-brand-300"><Loader2 className="size-3.5 animate-spin" aria-hidden />{m.status}</p> : null}
        {m.error ? <TurnFailure m={m} busy={busy} isLast={isLast} onRetry={onRetry} onContinue={onContinue} onStopOthers={onStopOthers} /> : null}
      </div>
    </div>
  );
}

/**
 * A failed / interrupted assistant turn, with the way forward (lib/chat-recovery): Retry re-asks the same question and
 * replaces this answer; Continue lets the agent carry on from its partial work; a fix link where retrying cannot help.
 * Continue is offered on the latest message only (it appends a new turn).
 */
function TurnFailure({ m, busy, isLast, onRetry, onContinue, onStopOthers }: { m: UiMessage; busy: boolean; isLast: boolean; onRetry: () => void; onContinue: () => void; onStopOthers: () => void }) {
  const f = describeTurnFailure(m.errorCode, !!m.text || m.tools.length > 0);
  const warn = f.tone === 'warn';
  return (
    <div role="alert" className={`rounded-lg border p-3 text-xs ${warn ? 'border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100' : 'border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100'}`}>
      <div className="flex gap-2">
        <AlertTriangle className="size-4 shrink-0" aria-hidden />
        <div className="min-w-0">
          <p className="font-semibold">{f.title}</p>
          <p className="mt-0.5 break-words">{m.error}</p>
          {f.hint ? <p className="mt-1 opacity-80">{f.hint}</p> : null}
        </div>
      </div>
      {f.retry || (f.continue && isLast) || f.fixHref || f.stopOthers ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 pl-6">
          {f.retry ? <button type="button" className="btn-secondary !py-1 text-xs" disabled={busy} onClick={onRetry}><RotateCcw className="size-3.5" aria-hidden />Retry</button> : null}
          {f.continue && isLast ? <button type="button" className="btn-secondary !py-1 text-xs" disabled={busy} onClick={onContinue}>Continue</button> : null}
          {f.stopOthers ? <button type="button" className="btn-secondary !py-1 text-xs" disabled={busy} onClick={onStopOthers}>Stop my other answers and retry</button> : null}
          {f.fixHref ? <Link href={f.fixHref} className="text-xs underline underline-offset-2">{f.fixLabel}</Link> : null}
        </div>
      ) : null}
    </div>
  );
}

const STEP_ICON: Record<PlanStep['status'], string> = { pending: '○', in_progress: '◐', done: '●', blocked: '⊘', skipped: '–' };
const STEP_TONE: Record<PlanStep['status'], string> = {
  pending: 'text-zinc-400', in_progress: 'text-brand-600 dark:text-brand-400', done: 'text-emerald-600 dark:text-emerald-400', blocked: 'text-red-600 dark:text-red-400', skipped: 'text-zinc-400',
};

/** Planning: the agent's checklist for the goal (updated live while the turn runs). */
function PlanView({ plan, live }: { plan: { goal: string; steps: PlanStep[] }; live: boolean }) {
  const done = plan.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  return (
    <section className="rounded-lg border border-line bg-canvas text-xs dark:border-line-dark dark:bg-canvas-dark" aria-label="Plan">
      <div className="border-b border-line px-3 py-2 dark:border-line-dark">
        <p className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-200"><ListChecks className="size-3.5 text-brand-600 dark:text-brand-400" aria-hidden />Plan · {done}/{plan.steps.length}{live ? '' : ' steps'}<span className="muted min-w-0 truncate font-normal">— {plan.goal}</span></p>
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-hover-dark" aria-hidden>
          <div className="h-full rounded-full bg-brand-500 transition-[width] duration-300" style={{ width: `${plan.steps.length ? (done / plan.steps.length) * 100 : 0}%` }} />
        </div>
      </div>
      <ol className="space-y-1 px-3 py-2">{plan.steps.map((s, i) => (
        <li key={i} className="flex items-start gap-2">
          <span className={`w-3 shrink-0 text-center ${STEP_TONE[s.status]}`} aria-label={s.status}>{STEP_ICON[s.status]}</span>
          <span className={s.status === 'skipped' ? 'muted line-through' : ''}>{s.title}{s.note ? <span className="muted"> · {s.note}</span> : null}</span>
        </li>
      ))}</ol>
    </section>
  );
}

const OUTCOME: Record<Evaluation['outcome'], { label: string; cls: string }> = {
  achieved: { label: 'Goal achieved', cls: 'border-emerald-200 border-l-emerald-500 bg-emerald-50/60 text-emerald-950 dark:border-emerald-900/70 dark:border-l-emerald-400 dark:bg-emerald-950/30 dark:text-emerald-100' },
  partially_achieved: { label: 'Partially achieved', cls: 'border-amber-200 border-l-amber-500 bg-amber-50/60 text-amber-950 dark:border-amber-900/70 dark:border-l-amber-400 dark:bg-amber-950/30 dark:text-amber-100' },
  blocked: { label: 'Blocked', cls: 'border-red-200 border-l-red-500 bg-red-50/60 text-red-950 dark:border-red-900/70 dark:border-l-red-400 dark:bg-red-950/30 dark:text-red-100' },
  needs_user: { label: 'Needs your input', cls: 'border-amber-200 border-l-amber-500 bg-amber-50/60 text-amber-950 dark:border-amber-900/70 dark:border-l-amber-400 dark:bg-amber-950/30 dark:text-amber-100' },
  insufficient_evidence: { label: 'Not enough evidence', cls: 'border-zinc-200 border-l-zinc-400 bg-zinc-50 text-zinc-900 dark:border-zinc-700 dark:border-l-zinc-500 dark:bg-white/[0.02] dark:text-zinc-100' },
};

/** Observation & evaluation: the agent's own verdict, with what it verified against the platform. */
function EvaluationView({ e }: { e: Evaluation }) {
  const o = OUTCOME[e.outcome];
  return (
    <section className={`rounded-lg border border-l-[3px] p-3 text-xs leading-5 ${o.cls}`} aria-label="Outcome">
      <p className="text-[13px] font-semibold">{o.label}</p>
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
      {t.ok === undefined ? <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-brand-600 dark:text-brand-400" aria-label="running" /> : t.ok ? <Check className="mt-0.5 size-3 shrink-0 text-emerald-600" aria-label="ok" /> : <X className="mt-0.5 size-3 shrink-0 text-red-600" aria-label="failed" />}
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
          <span className={`absolute -left-[21px] top-1 size-2.5 rounded-full ring-2 ring-zinc-50 dark:ring-page-dark ${t.ok === undefined ? 'bg-brand-500' : t.ok ? 'bg-emerald-500' : 'bg-red-500'}`} aria-hidden />
          <p className="text-xs font-medium">{TOOL_LABELS[t.name] ?? t.name}</p>
          <p className="muted text-[11px]">{new Date(t.at).toLocaleTimeString()}{t.summary ? ` · ${t.summary}` : ''}</p>
          <pre className="mt-1 max-h-24 overflow-auto rounded-md border border-line bg-canvas p-1.5 font-mono text-[10.5px] dark:border-line-dark dark:bg-canvas-dark">{JSON.stringify(t.input)}</pre>
        </li>
      ))}
    </ol>
  );
}

function ProposalCard({ p, onDecide, onRetry, onAskAgain }: { p: Proposal; onDecide: (ok: boolean, extra?: DecisionInput) => void; onRetry: () => void; onAskAgain: () => void }) {
  if (p.action.kind === 'decide_approval' || p.action.kind === 'resolve_escalation') return <DecisionCard p={p} onDecide={onDecide} onRetry={onRetry} onAskAgain={onAskAgain} />;
  const a = p.action;
  const fields: [string, string][] = Object.entries(a.input).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [humanize(k), String(v)]);
  return (
    <div className={`rounded-xl border border-l-[3px] border-line bg-canvas p-3.5 text-sm shadow-[0_1px_2px_rgb(31_30_29/0.05)] dark:border-line-dark dark:bg-canvas-dark ${cardRail(p.state)}`}>
      <div className="mb-1.5 flex items-center gap-2">
        <CircleDashed className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
        <p className="min-w-0 flex-1 font-semibold">{ACTION_TITLES[a.kind]}</p>
        <Badge value={p.state === 'pending' ? 'awaiting_approval' : p.state === 'done' ? 'completed' : p.state === 'running' ? 'running' : p.state} />
      </div>
      {p.rationale ? <p className="muted mb-2 text-xs">{p.rationale}</p> : null}
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-zinc-50 p-2.5 text-xs dark:bg-white/[0.02]">
        {fields.map(([k, v]) => <div key={k} className="contents"><dt className="muted">{k}</dt><dd className={k === 'Description' ? 'max-h-60 overflow-y-auto whitespace-pre-line break-words' : 'line-clamp-4 break-words'}>{v}</dd></div>)}
      </dl>
      {p.state === 'pending' ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className="btn" onClick={() => onDecide(true)}><Check className="size-3.5" aria-hidden />Confirm</button>
          <button type="button" className="btn-secondary" onClick={() => onDecide(false)}>Reject</button>
        </div>
      ) : null}
      {p.state === 'running' ? <p className="muted mt-2 flex items-center gap-1 text-xs"><Loader2 className="size-3.5 animate-spin" aria-hidden />Executing…</p> : null}
      {p.result ? <p className={`mt-2 text-xs ${p.state === 'failed' ? 'text-red-700 dark:text-red-300' : ''}`}>{p.result}{p.href ? <> <Link href={p.href}>Open</Link></> : null}</p> : null}
      <ProposalRecoveryActions p={p} onRetry={onRetry} onAskAgain={onAskAgain} />
    </div>
  );
}

export type { Thread };
