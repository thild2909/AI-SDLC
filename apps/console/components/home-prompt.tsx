'use client';
import { FileText, FolderKanban, GitBranch, Hammer, ListChecks, Rocket, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { NEW_TASK_EVENT } from '@/components/nav';
import { useAttachments } from '@/components/workspace/attachments';
import { Composer, ModeToggle } from '@/components/workspace/controls';
import { setHandoff, useChatOptions } from '@/components/workspace/store';
import type { AgentMode } from '@/lib/nav';

const CHIPS = [
  { Icon: Hammer, label: 'New feature', prompt: 'Create a feature work item: ' },
  { Icon: ListChecks, label: 'Status report', prompt: 'Give me a status report of all work in progress, what is blocked and what needs a human.' },
  { Icon: GitBranch, label: 'Pending approvals', prompt: 'Which approvals and escalations are waiting for a human, and what is the risk of each?' },
  { Icon: FileText, label: 'KPIs this week', prompt: 'Summarise delivery KPIs for the last 7 days and explain the gap between claimed and verified completion.' },
];

/** Claude-style hero prompt: hands the request to the AI Workspace (`/workspace?q=…`). */
export function HomePrompt({ projects, greeting, webSearchUnavailable }: { projects: { projectId: string; name: string }[]; greeting: string; webSearchUnavailable?: string | undefined }) {
  const router = useRouter();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<AgentMode>('supervised');
  const [projectId, setProjectId] = useState('');
  const files = useAttachments();
  const { options, update } = useChatOptions();
  const go = (q: string) => {
    const attached = files.take();
    setHandoff(attached); // files can't travel in the URL; the workspace picks them up on arrival
    const p = new URLSearchParams({ q, mode, ...(projectId ? { project: projectId } : {}), ...(attached.length ? { files: '1' } : {}) });
    router.push(`/workspace?${p.toString()}`);
  };
  // Sidebar "New task" while already on "/": start over with an empty, focused prompt.
  useEffect(() => {
    const reset = () => {
      setText(''); setProjectId(''); setMode('supervised');
      document.getElementById('main')?.scrollTo({ top: 0, behavior: 'smooth' });
      requestAnimationFrame(() => document.getElementById('composer')?.focus());
    };
    window.addEventListener(NEW_TASK_EVENT, reset);
    return () => window.removeEventListener(NEW_TASK_EVENT, reset);
  }, []);
  const project = projects.find((p) => p.projectId === projectId);
  /** Template chips fill the prompt and put the cursor at its end so the user keeps typing. */
  const prefill = (t: string) => {
    setText(t);
    requestAnimationFrame(() => {
      const el = document.getElementById('composer') as HTMLTextAreaElement | null;
      if (el) { el.focus(); el.setSelectionRange(t.length, t.length); }
    });
  };
  return (
    <div className="mx-auto w-full max-w-3xl">
      <h1 className="flex items-center justify-center gap-3 text-center text-[26px] leading-tight font-semibold tracking-tight sm:text-[32px]">
        <svg viewBox="0 0 24 24" className="size-8 shrink-0 text-brand-500 sm:size-9" fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
        <span>{greeting}</span>
      </h1>
      <p className="muted mx-auto mt-3 max-w-[52ch] text-center text-[15px]">Give the agents a task, ask about delivery, or review what needs you.</p>
      <div className="mt-8">
        <Composer
          large value={text} onChange={setText} onSubmit={() => go(text)} autoFocus
          placeholder="Describe what you want to build or ask the AI SDLC agents…"
          attachments={files.files} onFiles={(f) => void files.add(f)} onRemoveAttachment={files.remove} notice={files.notice} onDismissNotice={files.dismiss}
          plus={{
            projects, projectId, onProject: setProjectId, options, onOptions: update, webSearchUnavailable,
            ...(files.canScreenshot ? { onScreenshot: () => void files.screenshot() } : {}),
          }}
          toolbar={<>
            <ModeToggle mode={mode} onChange={setMode} />
            {project ? (
              <span className="inline-flex max-w-48 items-center gap-1 rounded-lg bg-zinc-100 py-1 pl-2 pr-1 text-xs dark:bg-hover-dark">
                <FolderKanban className="size-3.5 text-zinc-500" aria-hidden /><span className="truncate">{project.name}</span>
                <button type="button" onClick={() => setProjectId('')} className="rounded p-0.5 hover:bg-canvas dark:hover:bg-bubble-dark" aria-label={`Remove project ${project.name}`}><X className="size-3" aria-hidden /></button>
              </span>
            ) : null}
          </>}
        />
      </div>
      <ul className="mt-4 flex flex-wrap justify-center gap-2">
        {CHIPS.map(({ Icon, label, prompt }) => (
          <li key={label}>
            <button type="button" className="chip !rounded-full !px-3.5" onClick={() => (prompt.endsWith(': ') ? prefill(prompt) : go(prompt))}>
              <Icon className="size-4 text-zinc-500" aria-hidden />{label}
            </button>
          </li>
        ))}
        <li>
          <Link href={`/request${projectId ? `?project=${encodeURIComponent(projectId)}` : ''}`} className="chip !rounded-full !px-3.5 no-underline" title="Describe a whole product; the AI team runs the full SDLC and asks you only business decisions">
            <Rocket className="size-4 text-zinc-500" aria-hidden />Build a whole product
          </Link>
        </li>
      </ul>
    </div>
  );
}
