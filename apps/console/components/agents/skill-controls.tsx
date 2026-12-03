'use client';
import { ArrowDown, ArrowUp, Loader2, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';

type Msg = { ok: boolean; text: string } | null;

async function send(url: string, method: 'POST' | 'PUT', body: unknown): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, status: res.status, json };
}
const errText = (r: { status: number; json: Record<string, unknown> }) => (typeof r.json.error === 'string' ? r.json.error : `HTTP ${r.status}`);

function Status({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return <p aria-live="polite" role={msg.ok ? undefined : 'alert'} className={`text-sm ${msg.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{msg.text}</p>;
}

const splitList = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

/** Numbered form step: what the author fills in, in the order the agent uses it. */
function FormStep({ n, title, hint, children }: { n: number; title: string; hint: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-3 rounded-xl border border-line p-4 sm:grid-cols-2 dark:border-white/10 dark:bg-white/[0.02]">
      <legend className="flex items-center gap-2 px-1 text-sm font-semibold">
        <span aria-hidden className="grid size-5 place-items-center rounded-full bg-zinc-900 text-[11px] text-white dark:bg-zinc-100 dark:text-zinc-900">{n}</span>
        {title}<span className="muted text-xs font-normal">{hint}</span>
      </legend>
      {children}
    </fieldset>
  );
}

/** New skill, or a new version of an existing one (prefilled). Created as a draft; activation is a separate step. */
export function SkillForm({ canAuthor, initial, onDone, onCancel }: {
  canAuthor: boolean;
  initial?: { skillId: string; title: string; summary: string; body: string; keywords: string[]; paths: string[] };
  /** Called after the draft is created (e.g. to close an inline editor). */
  onDone?: () => void;
  onCancel?: () => void;
}) {
  const router = useRouter();
  const [f, setF] = useState({
    skillId: initial?.skillId ?? '', version: '', title: initial?.title ?? '', summary: initial?.summary ?? '', body: initial?.body ?? '',
    keywords: (initial?.keywords ?? []).join(', '), paths: (initial?.paths ?? []).join(', '), changeNote: '',
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const set = (k: keyof typeof f, v: string) => setF((c) => ({ ...c, [k]: v }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const r = await send('/api/agents/skills', 'POST', {
      op: 'create', skillId: f.skillId.trim(), ...(f.version.trim() ? { version: f.version.trim() } : {}), title: f.title, summary: f.summary,
      body: f.body, keywords: splitList(f.keywords), paths: splitList(f.paths), changeNote: f.changeNote,
    });
    setBusy(false);
    if (r.ok) {
      setMsg({ ok: true, text: `Draft ${String(r.json.skillId)}@${String(r.json.version)} created. Next step: an admin or approver activates it before agents receive it.` });
      router.refresh();
      onDone?.();
      return;
    }
    setMsg({ ok: false, text: errText(r) });
  }

  return (
    <form onSubmit={submit} className="space-y-4" aria-label={initial ? `New version of ${initial.skillId}` : 'New skill'}>
      <fieldset disabled={!canAuthor || busy} className="space-y-4">
        <FormStep n={1} title="Identify" hint={initial ? 'same skill id, next version' : 'unique id and title'}>
          <label className="flex flex-col gap-1 text-sm">Skill id
            <input required value={f.skillId} onChange={(e) => set('skillId', e.target.value)} readOnly={!!initial} placeholder="api-versioning or playbook/db-migration" className="font-mono text-xs read-only:opacity-70" pattern="^[a-z][a-z0-9-]{1,62}(/[a-z0-9][a-z0-9-]{0,62})?$" />
          </label>
          <label className="flex flex-col gap-1 text-sm">Version <span className="muted text-xs">optional, defaults to the next minor</span>
            <input value={f.version} onChange={(e) => set('version', e.target.value)} placeholder="1.1.0" className="font-mono text-xs" pattern="^\d+\.\d+\.\d+$" />
          </label>
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">Title
            <input required maxLength={120} value={f.title} onChange={(e) => set('title', e.target.value)} />
          </label>
        </FormStep>
        <FormStep n={2} title="Write the guidance" hint="what the agent reads">
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">Summary <span className="muted text-xs">always in the agent&apos;s context. One or two sentences ({f.summary.length}/1000)</span>
            <textarea required rows={2} maxLength={1000} value={f.summary} onChange={(e) => set('summary', e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">Guidance <span className="muted text-xs">Markdown. Loaded only when a trigger matches the task</span>
            <textarea rows={8} maxLength={20000} value={f.body} onChange={(e) => set('body', e.target.value)} className="font-mono text-xs" />
          </label>
        </FormStep>
        <FormStep n={3} title="Set triggers" hint="when the guidance loads">
          <label className="flex flex-col gap-1 text-sm">Keyword triggers <span className="muted text-xs">comma-separated, matched as whole words in the task</span>
            <input value={f.keywords} onChange={(e) => set('keywords', e.target.value)} placeholder="migration, schema change" />
          </label>
          <label className="flex flex-col gap-1 text-sm">Path triggers <span className="muted text-xs">comma-separated globs over touched files</span>
            <input value={f.paths} onChange={(e) => set('paths', e.target.value)} placeholder="**/migrations/**, **/*.sql" className="font-mono text-xs" />
          </label>
        </FormStep>
        <FormStep n={4} title="Save as draft" hint="activation is a separate step">
          <label className="flex flex-col gap-1 text-sm sm:col-span-2">Change note <span className="muted text-xs">what changed and why, shown to the approver</span>
            <input maxLength={500} value={f.changeNote} onChange={(e) => set('changeNote', e.target.value)} />
          </label>
        </FormStep>
      </fieldset>
      <div className="flex flex-wrap items-center justify-end gap-3">
        {!canAuthor ? <span className="muted mr-auto text-xs">Authoring skills needs the lead or admin role.</span> : null}
        {onCancel ? <button type="button" className="btn-secondary" disabled={busy} onClick={onCancel}>Cancel</button> : null}
        <button className="btn" disabled={!canAuthor || busy}>{busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}Create draft</button>
      </div>
      <Status msg={msg} />
    </form>
  );
}

/** Activate / deprecate one tenant skill version. */
export function SkillVersionActions({ skillId, version, status, canApprove }: { skillId: string; version: string; status: string; canApprove: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<Msg>(null);
  async function run(op: 'activate' | 'deprecate') {
    setBusy(op); setMsg(null);
    const r = await send('/api/agents/skills', 'POST', { op, skillId, version });
    setBusy(null);
    if (r.ok) { router.refresh(); return; }
    setMsg({ ok: false, text: errText(r) });
  }
  if (status === 'deprecated') return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {status === 'draft' ? <button type="button" className="btn" disabled={!canApprove || !!busy} onClick={() => run('activate')}>{busy === 'activate' ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}Activate</button> : null}
      <button type="button" className="btn-secondary" disabled={!canApprove || !!busy} onClick={() => run('deprecate')}>{busy === 'deprecate' ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}Deprecate</button>
      <Status msg={msg} />
    </div>
  );
}

/** Ordered skill set of one agent role (stored by the AI service as a diff against the role default). */
export function RoleSkillsEditor({ role, initial, defaults, version, available, canEdit }: {
  role: string; initial: string[]; defaults: string[]; version: number; canEdit: boolean;
  available: { skillId: string; title: string; summary: string; source: string }[];
}) {
  const router = useRouter();
  const [skills, setSkills] = useState(initial);
  const [ver, setVer] = useState(version);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const byId = new Map(available.map((s) => [s.skillId, s]));
  const dirty = JSON.stringify(skills) !== JSON.stringify(initial);
  const move = (i: number, d: -1 | 1) => setSkills((s) => { const n = [...s]; const j = i + d; if (j < 0 || j >= n.length) return s; [n[i], n[j]] = [n[j]!, n[i]!]; return n; });

  async function save() {
    setBusy(true); setMsg(null);
    const r = await send(`/api/agents/roles/${encodeURIComponent(role)}/skills`, 'PUT', { skills, expectedVersion: ver });
    setBusy(false);
    if (r.ok) { setVer(Number(r.json.bindingVersion)); setMsg({ ok: true, text: `Saved (version ${String(r.json.bindingVersion)}). Applies to the next context build of this role.` }); router.refresh(); return; }
    setMsg({ ok: false, text: r.status === 409 ? `${errText(r)}. Reload the page to see the latest skills.` : errText(r) });
  }
  async function reset() {
    setBusy(true); setMsg(null);
    const r = await send(`/api/agents/roles/${encodeURIComponent(role)}/skills`, 'POST', { op: 'reset' });
    setBusy(false);
    if (r.ok) { setSkills((r.json.skills as string[]) ?? defaults); setVer(Number(r.json.bindingVersion)); setMsg({ ok: true, text: 'Reset to the role default.' }); router.refresh(); return; }
    setMsg({ ok: false, text: errText(r) });
  }

  return (
    <div className="space-y-3">
      <ol className="space-y-2" aria-label={`Skills of the ${role} agent`}>
        {skills.length === 0 ? <li className="muted text-sm">No skills. The agent uses its role instructions only.</li> : null}
        {skills.map((id, i) => {
          const s = byId.get(id);
          return (
            <li key={id} className="flex items-start gap-2 rounded-xl border border-line p-3 text-sm dark:border-line-dark">
              <div className="min-w-0 flex-1">
                <p className="font-medium">{s?.title ?? id} <span className="mono muted">{id}</span>{!defaults.includes(id) ? <span className="ml-2 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">added</span> : null}</p>
                {s ? <p className="muted text-xs">{s.summary}</p> : <p className="text-xs text-amber-700 dark:text-amber-300">Not active. It will be removed on save.</p>}
              </div>
              {canEdit ? (
                <span className="flex shrink-0 gap-1">
                  <button type="button" className="btn-ghost" aria-label={`Move ${id} up`} disabled={i === 0 || busy} onClick={() => move(i, -1)}><ArrowUp className="size-4" aria-hidden /></button>
                  <button type="button" className="btn-ghost" aria-label={`Move ${id} down`} disabled={i === skills.length - 1 || busy} onClick={() => move(i, 1)}><ArrowDown className="size-4" aria-hidden /></button>
                  <button type="button" className="btn-ghost" aria-label={`Remove ${id}`} disabled={busy} onClick={() => setSkills((c) => c.filter((x) => x !== id))}><X className="size-4" aria-hidden /></button>
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
      {canEdit ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-sm">Add skill
            <select value={pick} onChange={(e) => setPick(e.target.value)} disabled={busy}>
              <option value="">Choose…</option>
              {available.filter((s) => !skills.includes(s.skillId)).map((s) => <option key={s.skillId} value={s.skillId}>{s.title} ({s.skillId}{s.source === 'tenant' ? ', tenant' : ''})</option>)}
            </select>
          </label>
          <button type="button" className="btn-secondary" disabled={!pick || busy} onClick={() => { setSkills((c) => [...c, pick]); setPick(''); }}>Add</button>
          <span className="flex-1" />
          <button type="button" className="btn-secondary" disabled={busy} onClick={reset}>Reset to default</button>
          <button type="button" className="btn" disabled={!dirty || busy} onClick={save}>{busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}Save</button>
        </div>
      ) : <p className="muted text-xs">Changing an agent&apos;s skills needs the lead or admin role.</p>}
      <Status msg={msg} />
    </div>
  );
}
