/** Tool Registry + Capability Router (Agent Reach AR1, Craft Anything CA4/CA5 progressive toolsets). */
import type { z } from 'zod/v4';
import { RETRYABLE_CODES, type ErrorCode } from './errors.js';
import { zodInput, type InputSchema } from './schema.js';
import type {
  BackendRef, DataClassification, Effect, OwnershipRule, RiskLevel, SideEffectClass, ToolSpec,
} from './types.js';

export class ToolRegistryError extends Error {
  constructor(message: string) { super(message); this.name = 'ToolRegistryError'; }
}

export const CORE_TOOLSET = 'core';
const TOOL_ID = /^[a-z0-9][a-z0-9_.-]*$/;
const CAPABILITY = /^[a-z0-9_]+(\.[a-z0-9_-]+)+$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const RISK_ORDER: RiskLevel[] = ['low', 'medium', 'high', 'critical'];

export interface ToolDefinition {
  toolId: string;
  capability: string;
  version: string;
  summaryForAgent: string;
  summaryForHuman?: string;
  /** zod schema (typed tools) or a prepared InputSchema (runtime-discovered tools, e.g. MCP). */
  input: z.ZodType<Record<string, unknown>> | InputSchema;
  effects?: Effect[];
  sideEffectClass: SideEffectClass;
  riskLevel: RiskLevel;
  dataClassification?: DataClassification;
  backends: { id: string; trust: BackendRef['trust']; posture?: number }[];
  timeoutMs?: number;
  retry?: { max: number; on: ErrorCode[] };
  toolset?: string;
  owner?: string;
  ownership?: OwnershipRule;
  callers?: 'system';
}

const isInputSchema = (v: unknown): v is InputSchema =>
  !!v && typeof v === 'object' && typeof (v as InputSchema).validate === 'function' && typeof (v as InputSchema).jsonSchema === 'function' && ((v as InputSchema).kind === 'zod' || (v as InputSchema).kind === 'json');

const cmpSemver = (a: string, b: string): number => {
  const pa = a.split(/[.+-]/).slice(0, 3).map(Number), pb = b.split(/[.+-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
};

/** Normalise + validate a typed tool definition into a ToolSpec. Invalid definitions fail at registration time. */
export function defineTool(def: ToolDefinition): ToolSpec {
  const spec: ToolSpec = {
    toolId: def.toolId,
    capability: def.capability,
    version: def.version,
    summaryForAgent: def.summaryForAgent,
    input: isInputSchema(def.input) ? def.input : zodInput(def.input),
    effects: [...new Set(def.effects ?? [])],
    sideEffectClass: def.sideEffectClass,
    riskLevel: def.riskLevel,
    dataClassification: def.dataClassification ?? 'internal',
    backends: def.backends.map((b) => ({ id: b.id, trust: b.trust, posture: b.posture ?? 2 })),
    timeoutMs: def.timeoutMs ?? 20_000,
    retry: def.retry ?? { max: 1, on: ['TIMEOUT', 'UPSTREAM_TRANSIENT'] },
    toolset: def.toolset ?? CORE_TOOLSET,
    owner: def.owner ?? 'platform-tools',
  };
  if (def.summaryForHuman) spec.summaryForHuman = def.summaryForHuman;
  if (def.ownership) spec.ownership = def.ownership;
  if (def.callers) spec.callers = def.callers;
  validateToolSpec(spec);
  Object.defineProperty(spec, DEFINED, { value: true, enumerable: false });
  return spec;
}

const DEFINED = Symbol('msn.tool.defined');
const isDefined = (x: ToolSpec | ToolDefinition): x is ToolSpec => (x as unknown as Record<symbol, unknown>)[DEFINED] === true;

export function validateToolSpec(spec: ToolSpec): void {
  const fail = (m: string): never => { throw new ToolRegistryError(`${spec.toolId || '<no id>'}: ${m}`); };
  if (!TOOL_ID.test(spec.toolId)) fail(`invalid toolId '${spec.toolId}'`);
  if (!CAPABILITY.test(spec.capability)) fail(`invalid capability '${spec.capability}' (expected dotted lower-case, e.g. code.search)`);
  if (!SEMVER.test(spec.version)) fail(`invalid version '${spec.version}' (semver required)`);
  if (!spec.summaryForAgent.trim()) fail('summaryForAgent is required');
  if (!spec.backends.length) fail('at least one backend is required');
  const ids = new Set<string>();
  for (const b of spec.backends) {
    if (ids.has(b.id)) fail(`duplicate backend '${b.id}'`);
    ids.add(b.id);
    if (!Number.isInteger(b.posture) || b.posture < 0 || b.posture > 3) fail(`backend ${b.id}: posture must be 0..3`);
  }
  if (!Number.isInteger(spec.timeoutMs) || spec.timeoutMs <= 0) fail('timeoutMs must be a positive integer');
  if (!Number.isInteger(spec.retry.max) || spec.retry.max < 0) fail('retry.max must be ≥ 0');
  for (const c of spec.retry.on) if (!RETRYABLE_CODES.has(c)) fail(`retry on non-retryable code ${c} is not allowed`);
  const writes = spec.effects.some((e) => e === 'writes_fs' || e === 'mutates_target' || e === 'may_discard' || e === 'mutates_device');
  if (writes && spec.sideEffectClass === 'SE0') fail('writing tools cannot be SE0');
  if (spec.effects.includes('executes_foreign_code') && spec.sideEffectClass === 'SE0') fail('executes_foreign_code cannot be SE0');
  if (spec.sideEffectClass !== 'SE0' && spec.ownership?.creates === undefined && spec.ownership?.requires === undefined && spec.effects.length === 0) {
    fail('side-effecting tools must declare their effects');
  }
}

export class ToolRegistry {
  private tools = new Map<string, ToolSpec>();

  /** Register (or upgrade to a strictly higher version). */
  register(input: ToolSpec | ToolDefinition): ToolSpec {
    const spec = isDefined(input) ? input : defineTool(input as ToolDefinition);
    const existing = this.tools.get(spec.toolId);
    if (existing && cmpSemver(spec.version, existing.version) <= 0) {
      throw new ToolRegistryError(`tool ${spec.toolId}@${existing.version} already registered; new version must be higher (got ${spec.version})`);
    }
    this.tools.set(spec.toolId, spec);
    return spec;
  }
  unregister(toolId: string): boolean { return this.tools.delete(toolId); }
  /** Remove every tool of a toolset (e.g. an MCP server that was disconnected). */
  unregisterToolset(toolset: string): number {
    let n = 0;
    for (const [id, t] of this.tools) if (t.toolset === toolset) { this.tools.delete(id); n++; }
    return n;
  }
  get(toolId: string): ToolSpec | undefined { return this.tools.get(toolId); }
  all(): ToolSpec[] { return sortTools([...this.tools.values()]); }
  toolsetNames(): string[] {
    return [...new Set([...this.tools.values()].map((t) => t.toolset))].sort((a, b) => (a === CORE_TOOLSET ? -1 : b === CORE_TOOLSET ? 1 : a.localeCompare(b)));
  }
  /** Tools visible to an agent: core + enabled toolsets, core first (CA5 progressive disclosure). */
  listVisible(enabled: ReadonlySet<string>): ToolSpec[] {
    return this.all().filter((t) => t.callers !== 'system' && (t.toolset === CORE_TOOLSET || enabled.has(t.toolset)));
  }
  hiddenToolsets(enabled: ReadonlySet<string>): string[] {
    const agentSets = new Set(this.all().filter((t) => t.callers !== 'system').map((t) => t.toolset));
    return this.toolsetNames().filter((n) => n !== CORE_TOOLSET && !enabled.has(n) && agentSets.has(n));
  }
  byCapability(capability: string): ToolSpec[] { return this.all().filter((t) => t.capability === capability); }
}

function sortTools(ts: ToolSpec[]): ToolSpec[] {
  return [...ts].sort((a, b) =>
    (a.toolset === CORE_TOOLSET ? 0 : 1) - (b.toolset === CORE_TOOLSET ? 0 : 1)
    || a.toolset.localeCompare(b.toolset)
    || RISK_ORDER.indexOf(a.riskLevel) - RISK_ORDER.indexOf(b.riskLevel)
    || a.toolId.localeCompare(b.toolId));
}

export interface RouteResult { tool?: ToolSpec; candidates: ToolSpec[]; autoEnabled: string[] }

/**
 * Capability → tool. Visible tools win; calling a capability whose tools are all in hidden toolsets auto-enables that
 * toolset for the task (CA5 "calling a hidden tool enables it"). Enablement is tracked per (tenant, task).
 */
export class CapabilityRouter {
  private enabled = new Map<string, Set<string>>();
  constructor(private readonly registry: ToolRegistry, private readonly maxTasks = 10_000) {}

  private key(tenantId: string, taskId: string | undefined) { return `${tenantId}\u0000${taskId ?? ''}`; }

  enabledFor(tenantId: string, taskId: string | undefined, extra: readonly string[] = []): Set<string> {
    const s = new Set(this.enabled.get(this.key(tenantId, taskId)) ?? []);
    for (const x of extra) s.add(x);
    return s;
  }

  enable(tenantId: string, taskId: string | undefined, toolsets: readonly string[]): void {
    if (!toolsets.length) return;
    const k = this.key(tenantId, taskId);
    let s = this.enabled.get(k);
    if (!s) {
      if (this.enabled.size >= this.maxTasks) this.enabled.delete(this.enabled.keys().next().value as string);
      s = new Set();
      this.enabled.set(k, s);
    }
    for (const t of toolsets) if (t !== CORE_TOOLSET) s.add(t);
  }

  route(capability: string, tenantId: string, taskId: string | undefined, extraEnabled: readonly string[] = []): RouteResult {
    const all = this.registry.byCapability(capability);
    if (!all.length) return { candidates: [], autoEnabled: [] };
    const enabled = this.enabledFor(tenantId, taskId, extraEnabled);
    const visible = all.filter((t) => t.toolset === CORE_TOOLSET || enabled.has(t.toolset));
    if (visible.length) return { tool: visible[0], candidates: visible, autoEnabled: [] };
    const sets = [...new Set(all.map((t) => t.toolset))];
    this.enable(tenantId, taskId, sets);
    return { tool: all[0], candidates: all, autoEnabled: sets };
  }
}
