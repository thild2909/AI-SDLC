'use client';
/**
 * Settings → Workspace assistant, full screen (Claude-style settings): a top bar with Test connection / Save always in
 * reach, a section index on the left (highlights the section in view), and the settings as rows — label and
 * explanation on the left, the control on the right. `children` = extra sections below (the user's own memory).
 */
import { Brain, ChevronLeft, Cpu, Gauge, Loader2, ShieldCheck, SlidersHorizontal, Sparkles, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ASSISTANT_PROVIDER_SPECS, ASSISTANT_PROVIDERS, EFFORTS, effortFor, type AssistantProvider, type AssistantSettings, type StoredSettings } from '@/lib/settings-assistant';

const EFFORT_HINT: Record<(typeof EFFORTS)[number], string> = {
  low: 'Fast and cheap. Fine for status questions',
  medium: 'Default. Good for most requests',
  high: 'More thorough reasoning and tool use',
  xhigh: 'Deep reasoning for complex multi-step work',
  max: 'Highest quality, highest cost and latency',
};

/** `keys`: which provider credentials are present on the console server (booleans only; values never leave the server). */
export function AssistantSettingsForm({ initial, canEdit, keys, warning, children, footnote }: {
  initial: StoredSettings; canEdit: boolean; keys: Record<AssistantProvider, { ok: boolean; source: string }>;
  /** Shown above the sections (e.g. the active provider has no key). */ warning?: ReactNode;
  /** Sections after the form's own (rendered outside the form). */ children?: ReactNode;
  /** Shown at the end of the page (where settings are stored). */ footnote?: ReactNode;
}) {
  const router = useRouter();
  const [s, setS] = useState<AssistantSettings>(initial.assistant);
  const [version, setVersion] = useState(initial.version);
  const [custom, setCustom] = useState(!ASSISTANT_PROVIDER_SPECS[initial.assistant.provider].models.some((m) => m.id === initial.assistant.model));
  const [test, setTest] = useState<{ busy: boolean; ok?: boolean; text?: string }>({ busy: false });
  const spec = ASSISTANT_PROVIDER_SPECS[s.provider];
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<AssistantSettings>(initial.assistant);
  const set = <K extends keyof AssistantSettings>(k: K, v: AssistantSettings[K]) => setS((cur) => ({ ...cur, [k]: v }));
  const dirty = JSON.stringify(s) !== JSON.stringify(saved);
  const pickProvider = (p: AssistantProvider) => {
    if (p === s.provider) return;
    const ps = ASSISTANT_PROVIDER_SPECS[p];
    setCustom(false);
    setS((cur) => ({ ...cur, provider: p, model: ps.defaultModel, effort: effortFor(p, cur.effort), refusalFallback: ps.refusalFallback ? cur.refusalFallback : false }));
    setTest({ busy: false });
  };

  async function runTest() {
    setTest({ busy: true });
    const res = await fetch('/api/settings/assistant/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s) }).catch(() => null);
    const j = (await res?.json().catch(() => ({}))) as { ok?: boolean; detail?: string; latencyMs?: number; error?: string; issues?: { path: string; message: string }[] } | undefined;
    if (!res || !j) { setTest({ busy: false, ok: false, text: 'Could not reach the console server.' }); return; }
    if (!res.ok) { setTest({ busy: false, ok: false, text: j.issues?.length ? j.issues.map((i) => `${i.path}: ${i.message}`).join('; ') : j.error ?? `HTTP ${res.status}` }); return; }
    setTest({ busy: false, ok: !!j.ok, text: `${j.detail ?? ''}${j.latencyMs ? ` (${j.latencyMs} ms)` : ''}` });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const res = await fetch('/api/settings/assistant', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assistant: s, expectedVersion: version }) });
    const j = await res.json().catch(() => ({})) as Partial<StoredSettings> & { error?: string; issues?: { path: string; message: string }[] };
    setBusy(false);
    if (res.ok && j.version !== undefined) { setVersion(j.version); setSaved(s); setMsg({ ok: true, text: `Saved (version ${j.version}). Applies to the next Workspace message.` }); router.refresh(); return; }
    setMsg({ ok: false, text: res.status === 409 ? `${j.error}. Reload the page to see the latest settings.` : j.issues?.length ? j.issues.map((i) => `${i.path}: ${i.message}`).join('; ') : j.error ?? `HTTP ${res.status}` });
  }

  const sections = SECTIONS.filter((x) => x.id !== 'memory' || !!children);
  const current = useScrollSpy(sections.map((x) => x.id));
  const scrollRef = useRef<HTMLDivElement>(null);
  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* ── Top bar ── */}
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3 sm:px-4 dark:border-line-dark">
        <Link href="/settings" className="btn-ghost !size-8 !p-0" aria-label="Back to settings"><ChevronLeft className="size-4" aria-hidden /></Link>
        <nav aria-label="Location" className="flex min-w-0 flex-1 items-center gap-1.5 text-body">
          <Link href="/settings" className="hidden shrink-0 text-zinc-500 no-underline hover:text-ink hover:no-underline sm:inline dark:text-zinc-400 dark:hover:text-zinc-50">Settings</Link>
          <span className="hidden text-zinc-400 sm:inline" aria-hidden>/</span>
          <h1 className="truncate font-sans text-body font-medium tracking-normal">Workspace assistant</h1>
          {dirty ? <span className="ml-1 hidden shrink-0 rounded-full bg-amber-100 px-2 text-caption font-medium text-amber-800 sm:inline dark:bg-amber-950/60 dark:text-amber-200">Unsaved changes</span> : null}
        </nav>
        {canEdit ? (
          <>
            {dirty ? <button type="button" className="btn-ghost hidden h-8 text-label sm:inline-flex" onClick={() => { setS(saved); setCustom(!ASSISTANT_PROVIDER_SPECS[saved.provider].models.some((m) => m.id === saved.model)); setMsg(null); }}>Discard</button> : null}
            <button type="button" className="btn-secondary h-8 text-label" disabled={test.busy || !s.model} onClick={() => void runTest()}>{test.busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Test<span className="hidden sm:inline"> connection</span></button>
            <button type="submit" form="assistant-settings" className="btn h-8 !px-3 text-label" disabled={busy || !dirty || !s.model}>{busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}Save</button>
          </>
        ) : <span className="muted text-caption">Read only: administrators change these settings</span>}
      </header>
      {test.text || msg ? (
        <div role="status" aria-live="polite" className={`flex shrink-0 flex-wrap gap-x-4 gap-y-1 border-b px-4 py-2 text-sm ${(msg && !msg.ok) || (test.text && !test.ok) ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200' : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200'}`}>
          {test.text ? <span>{test.ok ? 'Connection OK: ' : 'Test failed: '}{test.text}</span> : null}
          {msg ? <span>{msg.text}</span> : null}
        </div>
      ) : null}

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto scroll-smooth">
        <div className="mx-auto flex w-full max-w-6xl gap-10 px-4 py-6 sm:px-8 sm:py-8">
          {/* ── Section index ── */}
          <nav aria-label="Sections" className="sticky top-0 hidden h-fit w-52 shrink-0 lg:block">
            <p className="mb-2 px-2.5 text-caption font-medium text-zinc-500 dark:text-zinc-400">On this page</p>
            <ul className="space-y-px">
              {sections.map(({ id, label, Icon }) => (
                <li key={id}>
                  <a href={`#${id}`} onClick={(e) => { e.preventDefault(); go(id); }} aria-current={current === id ? 'true' : undefined}
                    className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-body text-zinc-600 no-underline transition-colors hover:bg-hover hover:text-ink hover:no-underline aria-[current=true]:bg-hover aria-[current=true]:font-medium aria-[current=true]:text-ink dark:text-zinc-300 dark:hover:bg-hover-dark dark:hover:text-zinc-50 dark:aria-[current=true]:bg-hover-dark dark:aria-[current=true]:text-zinc-50">
                    <Icon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />{label}
                  </a>
                </li>
              ))}
            </ul>
            <p className="muted mt-4 px-2.5 text-caption">Version {version}{initial.updatedAt ? <><br />Changed {initial.updatedAt.slice(0, 16).replace('T', ' ')}Z<br />by {initial.updatedBy}</> : ' · defaults'}</p>
          </nav>

          {/* ── Content ── */}
          <div className="min-w-0 max-w-3xl flex-1 space-y-10">
            <div>
              <h2 className="text-title-lg font-semibold tracking-tight">Workspace assistant</h2>
              <p className="muted mt-1 text-body">How the AI in the Workspace chat behaves. Changes apply to the next message; no restart needed.</p>
              {warning ? <div className="mt-4">{warning}</div> : null}
            </div>

            <form id="assistant-settings" onSubmit={submit} aria-label="Workspace assistant settings" className="space-y-10">
              <Section id="provider" title="Provider" description="Both run on the same Claude Agent SDK harness.">
                <fieldset disabled={!canEdit} className="p-4">
                  <legend className="sr-only">Provider</legend>
                  <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Provider">
                    {ASSISTANT_PROVIDERS.map((p) => (
                      <label key={p} className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm transition-colors ${s.provider === p ? 'border-ink ring-1 ring-ink dark:border-white dark:ring-white' : 'border-line hover:border-zinc-300 dark:border-line-dark dark:hover:border-zinc-600'}`}>
                        <input type="radio" name="provider" value={p} checked={s.provider === p} onChange={() => pickProvider(p)} className="mt-1" />
                        <span className="min-w-0">
                          <span className="block font-medium">{ASSISTANT_PROVIDER_SPECS[p].label}</span>
                          <span className={`block text-xs ${keys[p].ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{keys[p].ok ? '● ' : '○ '}{keys[p].source}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <p className="muted mt-3 text-xs">
                    {s.provider === 'deepseek' ? <>Through DeepSeek&apos;s <a href={spec.docs} target="_blank" rel="noreferrer" className="underline">Anthropic-compatible API</a> (<code className="mono">{spec.defaultBase}</code>). </> : null}
                    {keys[s.provider].ok ? null : <span className="text-red-700 dark:text-red-300">Without a key the Workspace chat reports &quot;not configured&quot;. </span>}
                    Keys are managed under <Link href="/settings/models">AI providers</Link>.
                  </p>
                </fieldset>
              </Section>

              <Section id="model" title="Model" description={`The ${spec.label} model that answers in the Workspace.`}>
                <fieldset disabled={!canEdit} className="grid gap-2 p-4 sm:grid-cols-2">
                  <legend className="sr-only">Model</legend>
                  {spec.models.map((m) => (
                    <label key={m.id} className={`flex cursor-pointer gap-3 rounded-xl border p-3 text-sm transition-colors ${!custom && s.model === m.id ? 'border-ink ring-1 ring-ink dark:border-white dark:ring-white' : 'border-line hover:border-zinc-300 dark:border-line-dark dark:hover:border-zinc-600'}`}>
                      <input type="radio" name="model" checked={!custom && s.model === m.id} onChange={() => { setCustom(false); set('model', m.id); }} className="mt-1" />
                      <span className="min-w-0"><span className="font-medium">{m.label}</span><span className="mono muted block truncate">{m.id}</span><span className="muted block text-xs">{m.note}</span></span>
                    </label>
                  ))}
                  <label className={`flex cursor-pointer gap-3 rounded-xl border p-3 text-sm sm:col-span-2 ${custom ? 'border-ink ring-1 ring-ink dark:border-white dark:ring-white' : 'border-line dark:border-line-dark'}`}>
                    <input type="radio" name="model" checked={custom} onChange={() => setCustom(true)} className="mt-1" />
                    <span className="flex flex-1 flex-col gap-1">Other {spec.label} model id
                      <input value={custom ? s.model : ''} onChange={(e) => { setCustom(true); set('model', e.target.value.trim()); }} placeholder={s.provider === 'anthropic' ? 'claude-…' : 'deepseek-…'} className="font-mono text-xs" />
                    </span>
                  </label>
                </fieldset>
              </Section>

              <Section id="effort" title="Reasoning effort" description="How hard the model thinks before it answers and acts.">
                <fieldset disabled={!canEdit} className="p-4">
                  <legend className="sr-only">Reasoning effort</legend>
                  <div className="inline-flex flex-wrap rounded-[10px] bg-zinc-100 p-0.5 dark:bg-zinc-950" role="radiogroup" aria-label="Effort">
                    {EFFORTS.filter((e) => spec.efforts.includes(e)).map((e) => (
                      <label key={e} className={`cursor-pointer rounded-md px-3 py-1 text-sm capitalize transition ${s.effort === e ? 'bg-canvas font-medium text-ink shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(31_30_29/0.06)] dark:bg-hover-dark dark:text-white' : 'text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-100'}`}>
                        <input type="radio" name="effort" value={e} checked={s.effort === e} onChange={() => set('effort', e)} className="sr-only" />{e}
                      </label>
                    ))}
                  </div>
                  <p className="muted mt-2 text-xs">{EFFORT_HINT[s.effort]}.</p>
                </fieldset>
              </Section>

              <Section id="limits" title="Agent behaviour" description="Limits and defaults for each Workspace message.">
                <fieldset disabled={!canEdit} className="divide-y divide-line dark:divide-line-dark">
                  <legend className="sr-only">Agent behaviour</legend>
                  <Row label="Max tool-call rounds" hint="Caps how many platform lookups / actions one message may trigger (1–30).">
                    <input type="number" min={1} max={30} value={s.maxIterations} onChange={(e) => set('maxIterations', Math.max(1, Math.min(30, Number(e.target.value) || 1)))} className="w-28 text-right tabular-nums" aria-label="Max tool-call rounds" />
                  </Row>
                  <Row label="Cost limit per message" hint={`The loop stops when one message reaches this estimated cost. 0 = no limit.${s.provider !== 'anthropic' ? ' Estimates may be missing for non-Claude models; the step limit still applies.' : ''}`}>
                    <span className="inline-flex items-center gap-1.5"><span className="muted">$</span><input type="number" min={0} max={50} step={0.1} value={s.maxCostUsd} onChange={(e) => set('maxCostUsd', Math.max(0, Math.min(50, Number(e.target.value) || 0)))} className="w-28 text-right tabular-nums" aria-label="Cost limit per message in USD" /></span>
                  </Row>
                  <Row label="Default workspace mode" hint="The mode a new conversation starts in; users can switch under the prompt.">
                    <select value={s.defaultMode} onChange={(e) => set('defaultMode', e.target.value as AssistantSettings['defaultMode'])} aria-label="Default workspace mode">
                      <option value="supervised">Supervised</option>
                      <option value="autonomous" disabled={!s.allowAutonomous}>Autonomous</option>
                    </select>
                  </Row>
                </fieldset>
              </Section>

              <Section id="safety" title="Safety & memory" description="What the assistant may do on its own, and what it may remember.">
                <fieldset disabled={!canEdit} className="divide-y divide-line dark:divide-line-dark">
                  <legend className="sr-only">Safety and memory</legend>
                  <Row label="Allow Autonomous mode" hint="When off, a person must confirm every change the assistant proposes. Enforced on the server.">
                    <Switch label="Allow Autonomous mode" checked={s.allowAutonomous} disabled={!canEdit} onChange={(v) => { set('allowAutonomous', v); if (!v) set('defaultMode', 'supervised'); }} />
                  </Row>
                  <Row label="Personal memory" hint="The assistant may keep short notes per user (preferences, usual project) across conversations. Secrets are refused.">
                    <Switch label="Personal memory" checked={s.personalMemory} disabled={!canEdit} onChange={(v) => set('personalMemory', v)} />
                  </Row>
                  <Row label="Refusal fallback" hint={spec.refusalFallback ? 'If the model declines a request for safety reasons, it is retried on a fallback model. Not for Haiku.' : `Not available for ${spec.label}.`}>
                    <Switch label="Refusal fallback" checked={s.refusalFallback} disabled={!canEdit || !spec.refusalFallback} onChange={(v) => set('refusalFallback', v)} />
                  </Row>
                </fieldset>
              </Section>
            </form>

            {children ? <div id="memory" className="scroll-mt-6">{children}</div> : null}
            {footnote ? <div className="muted border-t border-line pt-4 text-xs dark:border-line-dark">{footnote}</div> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

const SECTIONS: { id: string; label: string; Icon: LucideIcon }[] = [
  { id: 'provider', label: 'Provider', Icon: Cpu },
  { id: 'model', label: 'Model', Icon: Sparkles },
  { id: 'effort', label: 'Reasoning effort', Icon: Gauge },
  { id: 'limits', label: 'Agent behaviour', Icon: SlidersHorizontal },
  { id: 'safety', label: 'Safety & memory', Icon: ShieldCheck },
  { id: 'memory', label: 'Your memory', Icon: Brain },
];

/** The section nearest the top of the scroll area (for the index). */
function useScrollSpy(ids: string[]): string | undefined {
  const [current, setCurrent] = useState<string | undefined>(ids[0]);
  const key = ids.join(',');
  useEffect(() => {
    const els = ids.map((id) => document.getElementById(id)).filter((e): e is HTMLElement => !!e);
    if (!els.length) return;
    const visible = new Map<string, boolean>();
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) visible.set(e.target.id, e.isIntersecting);
      const first = ids.find((id) => visible.get(id));
      if (first) setCurrent(first);
    }, { rootMargin: '0px 0px -60% 0px' });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return current;
}

export function Section({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`h-${id}`} className="scroll-mt-6">
      <h3 id={`h-${id}`} className="text-base font-semibold">{title}</h3>
      {description ? <p className="muted mt-0.5 text-sm">{description}</p> : null}
      <div className="panel mt-3 overflow-hidden">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 px-4 py-3.5 sm:flex-row sm:items-center sm:gap-6">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{label}</p>
        {hint ? <p className="muted mt-0.5 text-xs">{hint}</p> : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

/** Toggle (a real checkbox underneath, so forms and screen readers see it). */
function Switch({ checked, disabled, onChange, label }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <span className="relative inline-flex shrink-0">
      <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)}
        className="peer absolute inset-0 z-10 m-0 size-full cursor-pointer appearance-none rounded-full border-0 bg-transparent p-0 opacity-0 disabled:cursor-not-allowed" />
      <span aria-hidden className={`h-5 w-9 rounded-full transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring ${checked ? 'bg-brand-600 dark:bg-brand-500' : 'bg-zinc-300 dark:bg-zinc-600'} ${disabled ? 'opacity-50' : ''}`} />
      <span aria-hidden className={`pointer-events-none absolute top-[2px] left-[2px] size-4 rounded-full bg-white shadow-sm transition-transform ${checked ? 'translate-x-4' : ''}`} />
    </span>
  );
}
