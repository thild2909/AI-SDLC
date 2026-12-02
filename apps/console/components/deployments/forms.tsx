'use client';
/** Create-release flow and environment create/edit/archive forms (validated again by the platform). */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, Level } from '@/components/ui';
import {
  ENV_KINDS, EXAMPLE_CONFIG, INSTANCE_SIZES, TIERS, TOOL_DRIVERS, deployTone, parseArtifacts, parseCost, parseFreezeWindows, parseJsonObject, type Candidate, type EnvironmentView, type TargetSchema,
} from '@/lib/deployments';
import { humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';
import { ConfirmDialog } from './confirm-dialog';

// ------------------------------------------------------------------ create release
export function CreateReleaseForm({ projects, projectId: initialProject }: { projects: { projectId: string; name: string }[]; projectId: string | null }) {
  const router = useRouter();
  const [projectId, setProjectId] = useState(initialProject ?? projects[0]?.projectId ?? '');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [version, setVersion] = useState(''); const [title, setTitle] = useState(''); const [notes, setNotes] = useState(''); const [artifactsText, setArtifactsText] = useState('');
  const candidates = trpc.deployments.candidates.useQuery({ projectId }, { enabled: !!projectId });
  const create = trpc.deployments.releases.create.useMutation({ onSuccess: (r) => router.push(`/deployments/releases/${encodeURIComponent(r.releaseId)}`) });
  const parsed = useMemo(() => parseArtifacts(artifactsText), [artifactsText]);
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const items: Candidate[] = candidates.data ?? [];
  const maxTier = items.filter((c) => selected.has(c.workItemId)).map((c) => c.riskTier).sort().pop() ?? null;
  const valid = projectId && selected.size > 0 && version.trim() && title.trim() && parsed.errors.length === 0;
  return (
    <form className="space-y-5" aria-label="Create release" onSubmit={(e) => {
      e.preventDefault();
      if (!valid) return;
      create.mutate({ projectId, version: version.trim(), title: title.trim(), notes, workItemIds: [...selected], artifacts: parsed.artifacts });
    }}>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm">Project
          <select value={projectId} onChange={(e) => { setProjectId(e.target.value); setSelected(new Set()); }} required>
            {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Version
          <input value={version} onChange={(e) => setVersion(e.target.value)} placeholder="1.4.0" pattern="[0-9A-Za-z][0-9A-Za-z.+_\-]{0,63}" required aria-describedby="version-hint" />
          <span id="version-hint" className="muted text-xs">Unique per project (letters, digits, . + _ -).</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required />
        </label>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Work items <span className="muted font-normal">(release-approved or done; gates are re-checked on submit)</span></legend>
        {candidates.isLoading ? <p className="muted text-sm">Loading work items…</p> : candidates.error ? <MutationStatus error={candidates.error} /> : items.length === 0 ? (
          <Empty>No work item of this project is release-approved or done yet. Work items reach <em>releasing</em> after verification and the release approval.</Empty>
        ) : (
          <ul className="divide-y divide-line rounded-md border border-line dark:divide-line-dark dark:border-line-dark">
            {items.map((c) => (
              <li key={c.workItemId} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <input type="checkbox" id={`wi-${c.workItemId}`} checked={selected.has(c.workItemId)} onChange={() => toggle(c.workItemId)} />
                <label htmlFor={`wi-${c.workItemId}`} className="min-w-0 flex-1"><span className="font-medium">{c.title}</span> <span className="mono muted">{c.workItemId}</span></label>
                <Level value={c.riskTier} /> <Badge value={c.status} />
                {c.releases.length ? <span className="muted text-xs">in {c.releases.map((r) => r.version).join(', ')}</span> : null}
              </li>
            ))}
          </ul>
        )}
        {maxTier ? <p className="muted text-xs">Highest tier selected: <Level value={maxTier} />{maxTier >= 'T3' ? '. These items need production evidence (smoke, canary, telemetry) and two approvers.' : ''}</p> : null}
      </fieldset>
      <label className="flex flex-col gap-1 text-sm">Artifacts <span className="muted text-xs">one per line: <code>name sha256:&lt;64 hex&gt;</code></span>
        <textarea value={artifactsText} onChange={(e) => setArtifactsText(e.target.value)} rows={3} className="font-mono text-xs" aria-invalid={parsed.errors.length > 0} aria-describedby="artifact-errors" />
        {parsed.errors.length ? <span id="artifact-errors" role="alert" className="text-xs text-red-700 dark:text-red-300">{parsed.errors.join('; ')}</span> : null}
      </label>
      <label className="flex flex-col gap-1 text-sm">Release notes
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} maxLength={10000} />
      </label>
      <div className="flex items-center gap-3">
        <button className="btn" disabled={!valid || create.isPending}>Create draft release</button>
        <Link href="/deployments" className="btn-ghost">Cancel</Link>
      </div>
      <MutationStatus error={create.error} pending={create.isPending} />
    </form>
  );
}

// ------------------------------------------------------------------ environments
export function EnvironmentForm({ projects, schemas, env, defaultProjectId }: { projects: { projectId: string; name: string }[]; schemas: TargetSchema[]; env?: EnvironmentView; defaultProjectId?: string | null }) {
  const router = useRouter();
  const editing = !!env;
  const [projectId, setProjectId] = useState(env?.projectId ?? defaultProjectId ?? projects[0]?.projectId ?? '');
  const [name, setName] = useState(env?.name ?? '');
  const [kind, setKind] = useState<(typeof ENV_KINDS)[number]>(env?.kind ?? 'development');
  const [position, setPosition] = useState(env ? String(env.position) : '');
  const [description, setDescription] = useState(env?.description ?? '');
  const [driver, setDriver] = useState(env?.driver ?? schemas[0]?.driver ?? 'noop');
  const [configText, setConfigText] = useState(JSON.stringify(env?.targetConfig ?? EXAMPLE_CONFIG[driver] ?? {}, null, 2));
  const [approvers, setApprovers] = useState(String(env?.protection.requiredApprovers ?? 0));
  const [maxTier, setMaxTier] = useState<(typeof TIERS)[number]>(env?.protection.maxTier ?? 'T4');
  const [freezeText, setFreezeText] = useState(JSON.stringify(env?.protection.freezeWindows ?? [], null, 2));
  const [costMonthly, setCostMonthly] = useState(env?.cost?.estimatedMonthlyCost !== undefined ? String(env.cost.estimatedMonthlyCost) : '');
  const [costCurrency, setCostCurrency] = useState(env?.cost?.currency ?? '');
  const [costMaxReplicas, setCostMaxReplicas] = useState(env?.cost?.maxReplicas !== undefined ? String(env.cost.maxReplicas) : '');
  const [costSize, setCostSize] = useState<string>(env?.cost?.instanceSize ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  const done = (m: string) => { setMsg(m); router.refresh(); };
  const create = trpc.deployments.environments.create.useMutation({ onSuccess: (e) => { done(`Environment ${e.name} created.`); setName(''); } });
  const update = trpc.deployments.environments.update.useMutation({ onSuccess: (e) => done(`Saved (revision ${e.revision}).`) });
  const cfg = parseJsonObject(configText); const fz = parseFreezeWindows(freezeText);
  const cost = parseCost({ estimatedMonthlyCost: costMonthly, currency: costCurrency, maxReplicas: costMaxReplicas, instanceSize: costSize });
  const schema = schemas.find((s) => s.driver === driver);
  const id = env?.environmentId ?? 'new';
  return (
    <form className="space-y-4" aria-label={editing ? `Edit environment ${env!.name}` : 'Create environment'} onSubmit={(e) => {
      e.preventDefault(); setMsg(null);
      if (!cfg.ok || !fz.ok || !cost.ok) return;
      const protection = { requiredApprovers: Number(approvers), maxTier, freezeWindows: fz.value };
      if (editing) update.mutate({ id: env!.environmentId, expectedRevision: env!.revision, kind, description, driver, targetConfig: cfg.value, protection, cost: cost.value, ...(position !== '' ? { position: Number(position) } : {}) });
      else create.mutate({ projectId, name, kind, description, driver, targetConfig: cfg.value, protection, cost: cost.value, ...(position !== '' ? { position: Number(position) } : {}) });
    }}>
      <div className="grid gap-3 sm:grid-cols-4">
        {!editing ? (
          <>
            <label className="flex flex-col gap-1 text-sm">Project
              <select value={projectId} onChange={(e) => setProjectId(e.target.value)} required>{projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}</select>
            </label>
            <label className="flex flex-col gap-1 text-sm">Name
              <input value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z][a-z0-9\-]{0,39}" placeholder="staging" required />
            </label>
          </>
        ) : null}
        <label className="flex flex-col gap-1 text-sm">Kind
          <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>{ENV_KINDS.map((k) => <option key={k} value={k}>{humanize(k)}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Promotion position
          <input type="number" min={0} max={1000} value={position} onChange={(e) => setPosition(e.target.value)} placeholder="next" />
        </label>
      </div>
      <label className="flex flex-col gap-1 text-sm">Description<input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} /></label>
      <fieldset className="grid gap-3 sm:grid-cols-3">
        <legend className="mb-1 text-sm font-medium">Protection rules</legend>
        <label className="flex flex-col gap-1 text-sm">Required approvers (floor)
          <select value={approvers} onChange={(e) => setApprovers(e.target.value)}><option value="0">0</option><option value="1">1</option><option value="2">2</option></select>
          <span className="muted text-xs">Production and T3+ always need 2 distinct approvers.</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">Highest allowed tier
          <select value={maxTier} onChange={(e) => setMaxTier(e.target.value as typeof maxTier)}>{TIERS.map((t) => <option key={t}>{t}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1 text-sm sm:col-span-3">Freeze windows (JSON, UTC)
          <textarea rows={3} className="font-mono text-xs" value={freezeText} onChange={(e) => setFreezeText(e.target.value)} aria-invalid={!fz.ok}
            placeholder='[{"kind":"weekly","days":[5],"startTime":"16:00","endTime":"23:59","reason":"no Friday deploys"},{"kind":"once","start":"2026-12-24T00:00:00Z","end":"2026-12-27T00:00:00Z","reason":"holidays"}]' />
          {!fz.ok ? <span role="alert" className="text-xs text-red-700 dark:text-red-300">{fz.error}</span> : null}
        </label>
      </fieldset>
      <fieldset className="grid gap-3 sm:grid-cols-4">
        <legend className="mb-1 text-sm font-medium">Cost guardrails <span className="muted font-normal">(optional; a cost increase above the project threshold, a scale-up beyond max replicas or a new production environment needs a human approval)</span></legend>
        <label className="flex flex-col gap-1 text-sm">Estimated monthly cost
          <input type="number" min={0} step="0.01" inputMode="decimal" value={costMonthly} onChange={(e) => setCostMonthly(e.target.value)} placeholder="e.g. 450" />
        </label>
        <label className="flex flex-col gap-1 text-sm">Currency
          <input value={costCurrency} onChange={(e) => setCostCurrency(e.target.value.toUpperCase())} maxLength={3} placeholder="USD" pattern="[A-Z]{3}" />
        </label>
        <label className="flex flex-col gap-1 text-sm">Max replicas
          <input type="number" min={0} max={1000} step={1} value={costMaxReplicas} onChange={(e) => setCostMaxReplicas(e.target.value)} placeholder="no limit" />
        </label>
        <label className="flex flex-col gap-1 text-sm">Instance size class
          <select value={costSize} onChange={(e) => setCostSize(e.target.value)}><option value="">-</option>{INSTANCE_SIZES.map((s) => <option key={s} value={s}>{s}</option>)}</select>
        </label>
        {!cost.ok ? <span role="alert" className="text-xs text-red-700 dark:text-red-300 sm:col-span-4">{cost.error}</span> : null}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Deployment target</legend>
        <label className="flex flex-col gap-1 text-sm">Driver
          <select value={driver} onChange={(e) => { setDriver(e.target.value); if (!editing) setConfigText(JSON.stringify(EXAMPLE_CONFIG[e.target.value] ?? {}, null, 2)); }}>
            {schemas.map((s) => <option key={s.driver} value={s.driver}>{s.driver}</option>)}
          </select>
          {schema ? <span className="muted text-xs">{schema.description} (schema v{schema.schemaVersion}, validated by the platform)</span> : null}
          {TOOL_DRIVERS[driver] ? <span className="muted text-xs">{TOOL_DRIVERS[driver]} Set <code>dryRun</code> to log the mutating commands without running them. A worker without the tool reports the target as <em>not configured</em> and the release is blocked.</span> : null}
        </label>
        <label className="flex flex-col gap-1 text-sm">Target configuration (JSON)
          <textarea rows={10} className="font-mono text-xs" value={configText} onChange={(e) => setConfigText(e.target.value)} aria-invalid={!cfg.ok} spellCheck={false} />
          {!cfg.ok ? <span role="alert" className="text-xs text-red-700 dark:text-red-300">{cfg.error}</span> : null}
        </label>
        {schema ? <details><summary className="cursor-pointer text-xs">JSON Schema for {driver}</summary><pre className="mt-1 max-h-64 overflow-auto rounded bg-bubble p-2 text-xs dark:bg-bubble-dark">{JSON.stringify(schema.jsonSchema, null, 2)}</pre></details> : null}
      </fieldset>
      <div className="flex items-center gap-3">
        <button className="btn" disabled={!cfg.ok || !fz.ok || !cost.ok || create.isPending || update.isPending} id={`save-${id}`}>{editing ? 'Save environment' : 'Create environment'}</button>
      </div>
      <MutationStatus error={create.error ?? update.error} pending={create.isPending || update.isPending} success={msg} />
    </form>
  );
}

/** Per-project auto-approve threshold of the estimated monthly cost delta (lead/admin). */
export function CostPolicyForm({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const utils = trpc.useUtils();
  const policy = trpc.deployments.costPolicy.get.useQuery({ projectId });
  const [threshold, setThreshold] = useState<string | null>(null);
  const [currency, setCurrency] = useState<string | null>(null);
  const set = trpc.deployments.costPolicy.set.useMutation({ onSuccess: () => { setThreshold(null); setCurrency(null); void utils.deployments.costPolicy.get.invalidate({ projectId }); } });
  if (policy.isLoading) return <p className="muted text-xs">Loading cost policy…</p>;
  if (policy.error) return <MutationStatus error={policy.error} />;
  const p = policy.data!;
  const t = threshold ?? String(p.autoApproveMonthlyDelta); const c = currency ?? p.currency;
  const n = Number(t); const valid = t.trim() !== '' && Number.isFinite(n) && n >= 0 && /^[A-Z]{3}$/.test(c);
  return (
    <form className="flex flex-wrap items-end gap-3 text-sm" aria-label={`Cost policy of ${projectId}`} onSubmit={(e) => {
      e.preventDefault();
      if (valid) set.mutate({ projectId, autoApproveMonthlyDelta: n, currency: c, expectedRevision: p.revision });
    }}>
      <label className="flex flex-col gap-1">Auto-approve cost increases up to (per month)
        <input type="number" min={0} step="0.01" value={t} onChange={(e) => setThreshold(e.target.value)} disabled={!canEdit} aria-describedby={`cp-hint-${projectId}`} />
      </label>
      <label className="flex flex-col gap-1">Currency
        <input value={c} onChange={(e) => setCurrency(e.target.value.toUpperCase())} maxLength={3} pattern="[A-Z]{3}" disabled={!canEdit} className="w-20" />
      </label>
      {canEdit ? <button className="btn-secondary" disabled={!valid || set.isPending}>Save threshold</button> : null}
      <span id={`cp-hint-${projectId}`} className="muted text-xs">{p.isDefault ? 'Default policy: any estimated cost increase needs a human approval.' : `Revision ${p.revision}${p.updatedBy ? ` by ${p.updatedBy}` : ''}.`}</span>
      <MutationStatus error={set.error} pending={set.isPending} />
    </form>
  );
}

export function ArchiveEnvironmentButton({ environmentId, name }: { environmentId: string; name: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const archive = trpc.deployments.environments.archive.useMutation({ onSuccess: () => { setOpen(false); router.refresh(); } });
  return (
    <>
      <button type="button" className="btn-ghost text-red-700 dark:text-red-300" onClick={() => setOpen(true)}>Archive…</button>
      <ConfirmDialog open={open} title={`Archive ${name}?`} confirmLabel="Archive environment" pending={archive.isPending} onClose={() => setOpen(false)} onConfirm={() => archive.mutate({ id: environmentId })}>
        <p>The environment stops receiving releases. Its history is kept. You cannot archive it during a deployment.</p>
        <MutationStatus error={archive.error} />
      </ConfirmDialog>
    </>
  );
}

export function HealthBadge({ status }: { status: string }) {
  return <Badge value={status} tone={deployTone(status)} />;
}
