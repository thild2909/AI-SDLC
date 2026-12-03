'use client';
/**
 * "Add" dialogs of the Plugins page:
 *   SkillDialog      upload a skill Markdown file (parsed + editable) or write one → AI service draft version (lead|admin);
 *                    an admin / approver activates it (four-eyes outside local/dev).
 *   ConnectorDialog  custom connector = remote MCP server (HTTPS) → platform admin.integrations.create (admin);
 *                    the optional bearer token is write-only (sealed, never shown again).
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { parseSkillFile, skillSlug, SKILL_ID_RE, type ParsedSkill } from '@/lib/plugins';
import { trpc } from '@/lib/trpc/react';
import { useRefreshPlugins } from './use-plugins';

function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (!d) return; if (open && !d.open) d.showModal(); if (!open && d.open) d.close(); }, [open]);
  return (
    <dialog ref={ref} aria-label={title} onClose={onClose} onCancel={(e) => { e.preventDefault(); onClose(); }}
      className="modal modal-lg">
      {open ? <><div className="modal-header"><h2 className="text-title-sm font-semibold">{title}</h2></div><div className="modal-body">{children}</div></> : null}
    </dialog>
  );
}

const EMPTY: ParsedSkill = { skillId: '', title: '', summary: '', body: '', keywords: [], paths: [] };
const csv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);

export function SkillDialog({ open, upload, onClose, onCreated }: { open: boolean; upload: boolean; onClose: () => void; onCreated: (skillId: string) => void }) {
  const refresh = useRefreshPlugins();
  const [draft, setDraft] = useState<ParsedSkill>(EMPTY);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const [touchedId, setTouchedId] = useState(false);
  useEffect(() => { if (open) { setDraft(EMPTY); setFileError(null); setLoaded(false); setError(null); setTouchedId(false); } }, [open]);

  async function onFile(f: File | undefined) {
    if (!f) return;
    if (f.size > 64_000) { setFileError('the file is larger than 64 KB'); return; }
    const parsed = parseSkillFile(f.name, await f.text());
    if (typeof parsed === 'string') { setFileError(parsed); setLoaded(false); return; }
    setFileError(null); setDraft(parsed); setLoaded(true);
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true); setError(null);
    try {
      const r = await fetch('/api/agents/skills', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'create', skillId: draft.skillId, title: draft.title, summary: draft.summary, ...(draft.body ? { body: draft.body } : {}), ...(draft.version ? { version: draft.version } : {}),
          keywords: draft.keywords, paths: draft.paths, changeNote: upload ? 'uploaded from the Plugins page' : 'written on the Plugins page' }),
      });
      const j = (await r.json().catch(() => null)) as { error?: string; skillId?: string } | null;
      if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
      await refresh();
      onCreated(draft.skillId);
    } catch (err) { setError(err); } finally { setPending(false); }
  }

  const set = (patch: Partial<ParsedSkill>) => setDraft((d) => ({ ...d, ...patch }));
  const idOk = SKILL_ID_RE.test(draft.skillId);
  return (
    <Modal open={open} title={upload ? 'Upload a skill' : 'Create a skill'} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3 text-sm">
        {upload ? (
          <label className="flex flex-col gap-1">Skill file (.md)
            <input type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" onChange={(e) => void onFile(e.target.files?.[0])} />
            <span className="muted text-xs"># Title, a summary paragraph, the instructions, and optionally <code className="mono">{'<!-- msn:skill version=1.0.0 keywords="…" paths="…" -->'}</code>.</span>
          </label>
        ) : null}
        {fileError ? <p role="alert" className="text-red-700 dark:text-red-300">{fileError}</p> : null}
        {!upload || loaded ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">Title <input required maxLength={120} value={draft.title} onChange={(e) => set({ title: e.target.value, ...(touchedId || upload ? {} : { skillId: skillSlug(e.target.value) }) })} /></label>
              <label className="flex flex-col gap-1">Skill id <input required className="mono" value={draft.skillId} onChange={(e) => { setTouchedId(true); set({ skillId: e.target.value.toLowerCase() }); }} aria-invalid={!!draft.skillId && !idOk} />
                {draft.skillId && !idOk ? <span className="text-xs text-red-700 dark:text-red-300">lowercase letters, digits, - . _ (2–130)</span> : null}</label>
            </div>
            <label className="flex flex-col gap-1">Summary <span className="muted text-xs">Shown in the catalog and to agents before the full text is loaded.</span>
              <textarea required rows={2} maxLength={1000} value={draft.summary} onChange={(e) => set({ summary: e.target.value })} /></label>
            <label className="flex flex-col gap-1">Instructions (Markdown)
              <textarea rows={8} maxLength={20000} className="font-mono text-xs" value={draft.body} onChange={(e) => set({ body: e.target.value })} placeholder="## When to use&#10;…&#10;## Steps&#10;1. …" /></label>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="flex flex-col gap-1">Version <input placeholder="auto" value={draft.version ?? ''} pattern="\d+\.\d+\.\d+" onChange={(e) => set(e.target.value ? { version: e.target.value } : { version: undefined } as Partial<ParsedSkill>)} /></label>
              <label className="flex flex-col gap-1">Keywords <input placeholder="terraform, iac" value={draft.keywords.join(', ')} onChange={(e) => set({ keywords: csv(e.target.value) })} /></label>
              <label className="flex flex-col gap-1">Paths <input placeholder="infra/**, *.tf" value={draft.paths.join(', ')} onChange={(e) => set({ paths: csv(e.target.value) })} /></label>
            </div>
            <p className="muted text-xs">Saved as a <strong>draft</strong>. It reaches agents and the assistant once an admin or approver activates it.</p>
          </>
        ) : null}
        <div className="mt-2 flex items-center justify-end gap-2">
          <MutationStatus error={error} pending={pending} />
          <button type="button" className="btn-secondary" onClick={onClose} disabled={pending}>Cancel</button>
          <button className="btn" disabled={pending || (upload && !loaded) || !idOk}>Save draft</button>
        </div>
      </form>
    </Modal>
  );
}

export function ConnectorDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (integrationId: string) => void }) {
  const refresh = useRefreshPlugins();
  const create = trpc.admin.integrations.create.useMutation({ onSuccess: async (r) => { await refresh(); onCreated(r.integrationId); } });
  useEffect(() => { if (open) create.reset(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const secret = String(f.get('secret') ?? '').trim();
    create.mutate({
      kind: 'mcp_server', name: String(f.get('name') ?? '').trim(),
      config: { serverName: String(f.get('serverName') ?? '').trim(), url: String(f.get('url') ?? '').trim(), trust: String(f.get('trust') ?? 'low') },
      ...(secret ? { secret } : {}),
    });
  }
  return (
    <Modal open={open} title="Add a custom connector" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3 text-sm">
        <p className="muted text-xs">A remote MCP server over HTTPS (Streamable HTTP). Agents reach it through the tool gateway; every call is policy-checked and audited. Local (stdio) servers are not allowed.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">Display name <input name="name" required maxLength={80} placeholder="Docs search" /></label>
          <label className="flex flex-col gap-1">Server name <input name="serverName" required pattern="[a-z0-9_]{1,40}" className="mono" placeholder="docs_search" /></label>
        </div>
        <label className="flex flex-col gap-1">Server URL <input name="url" type="url" required pattern="https://.*" placeholder="https://mcp.example.com/mcp" /></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">Trust level
            <select name="trust" defaultValue="low"><option value="low">Low: results treated as untrusted</option><option value="medium">Medium</option><option value="high">High: first-party server</option></select></label>
          <label className="flex flex-col gap-1">Bearer token (optional) <input name="secret" type="password" autoComplete="off" maxLength={16384} /></label>
        </div>
        <p className="muted text-xs">The token is encrypted and never shown again. The connector starts <strong>disabled</strong>: enable and test it from its detail panel.</p>
        <div className="mt-2 flex items-center justify-end gap-2">
          <MutationStatus error={create.error} pending={create.isPending} />
          <button type="button" className="btn-secondary" onClick={onClose} disabled={create.isPending}>Cancel</button>
          <button className="btn" disabled={create.isPending}>Add connector</button>
        </div>
      </form>
    </Modal>
  );
}
