'use client';
import { FileText, GitBranch, Hammer, ListChecks } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Composer, ModeToggle, ProjectSelect } from '@/components/workspace/controls';
import type { AgentMode } from '@/lib/nav';

const CHIPS = [
  { Icon: Hammer, label: 'New feature', prompt: 'Create a feature work item: ' },
  { Icon: ListChecks, label: 'Status report', prompt: 'Give me a status report of all work in progress, what is blocked and what needs a human.' },
  { Icon: GitBranch, label: 'Pending approvals', prompt: 'Which approvals and escalations are waiting for a human, and what is the risk of each?' },
  { Icon: FileText, label: 'KPIs this week', prompt: 'Summarise delivery KPIs for the last 7 days and explain the gap between claimed and verified completion.' },
];

/** Lovable-style hero prompt: hands the request to the AI Workspace (`/workspace?q=…`). */
export function HomePrompt({ projects, greeting }: { projects: { projectId: string; name: string }[]; greeting: string }) {
  const router = useRouter();
  const [text, setText] = useState('');
  const [mode, setMode] = useState<AgentMode>('supervised');
  const [projectId, setProjectId] = useState('');
  const go = (q: string) => {
    const p = new URLSearchParams({ q, mode, ...(projectId ? { project: projectId } : {}) });
    router.push(`/workspace?${p.toString()}`);
  };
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
      <h1 className="text-center text-3xl font-semibold tracking-tight sm:text-4xl">{greeting}</h1>
      <p className="muted mt-2 text-center">Give the agents a task, ask about delivery, or review what needs you.</p>
      <div className="mt-8">
        <Composer
          large value={text} onChange={setText} onSubmit={() => go(text)} autoFocus
          placeholder="Describe what you want to build or ask the AI SDLC agents…"
          toolbar={<><ProjectSelect projects={projects} value={projectId} onChange={setProjectId} /><ModeToggle mode={mode} onChange={setMode} /></>}
        />
      </div>
      <ul className="mt-4 flex flex-wrap justify-center gap-2">
        {CHIPS.map(({ Icon, label, prompt }) => (
          <li key={label}>
            <button type="button" className="chip" onClick={() => (prompt.endsWith(': ') ? prefill(prompt) : go(prompt))}>
              <Icon className="size-3.5" aria-hidden />{label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
