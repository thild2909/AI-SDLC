/**
 * Former YAML rules of the v2 default bundle (aeip/packages/policy/bundles/default.yaml `rules:`), now typed policies.
 */
import { atLeast, defaultSideEffectVerdict, type PolicyPhase, type PolicyVerdict, type RiskTier, type SideEffectClass } from '../common/contracts.js';
import { DEFAULT_PROTECTED_PATHS, DEFAULT_SENSITIVE_PATTERNS } from './builtins.js';
import { effectiveAutonomy } from './engine.js';
import { matchesAny } from './glob.js';
import type { Policy, PolicyContext, PolicyInput, PolicyOutcome } from './types.js';

/** Agents never publish packages or images; the release pipeline does. */
export class DenyPackagePublishPolicy implements Policy {
  readonly id = 'platform.deny-package-publish'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Agents never publish packages or images; the release pipeline does';
  evaluate({ shellPart }: PolicyInput): PolicyOutcome | null {
    const a = shellPart?.argv ?? [];
    if (a.length < 2) return null;
    const publish = (['npm', 'pnpm', 'yarn', 'cargo', 'gem', 'twine', 'poetry', 'uv'].includes(a[0]!) && ['publish', 'upload'].includes(a[1]!))
      || (['docker', 'podman'].includes(a[0]!) && a[1] === 'push') || (a[0] === 'helm' && a[1] === 'push');
    return publish ? { verdict: 'deny', reason: 'publishing packages/images is reserved for the release pipeline', labels: ['release:publish'] } : null;
  }
}

/** Infrastructure mutations always need a human. */
export class AskInfraApplyPolicy implements Policy {
  readonly id = 'platform.ask-infra-apply'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Infrastructure mutations (terraform/pulumi/cdk apply, kubectl mutate) need approval';
  evaluate({ shellPart }: PolicyInput): PolicyOutcome | null {
    const a = shellPart?.argv ?? [];
    if (a.length < 2) return null;
    const infra = (['terraform', 'tofu', 'pulumi', 'cdk'].includes(a[0]!) && ['apply', 'destroy', 'deploy', 'up', 'import'].includes(a[1]!))
      || (a[0] === 'kubectl' && ['apply', 'delete', 'replace', 'patch', 'scale', 'drain', 'create', 'edit'].includes(a[1]!))
      || (a[0] === 'helm' && ['install', 'upgrade', 'uninstall', 'rollback'].includes(a[1]!));
    return infra ? { verdict: 'ask', reason: 'infrastructure change requires approval', labels: ['infra:mutation'], stateUpdates: [{ op: 'risk', delta: 10, reason: this.id }] } : null;
  }
}

/** Destructive DDL only through reviewed migrations. */
export class DenyDbDropPolicy implements Policy {
  readonly id = 'platform.deny-db-drop'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Destructive DDL (DROP/TRUNCATE TABLE|DATABASE|SCHEMA) is only allowed through reviewed migrations';
  private static readonly RE = /\b(drop|truncate)\s+(table|database|schema)\b/i;
  evaluate({ ctx, shellPart }: PolicyInput): PolicyOutcome | null {
    const texts = [shellPart?.text ?? '', typeof ctx.args?.sql === 'string' ? ctx.args.sql : '', typeof ctx.args?.query === 'string' ? ctx.args.query : ''];
    return texts.some((t) => DenyDbDropPolicy.RE.test(t)) ? { verdict: 'deny', reason: 'destructive DDL is only allowed through reviewed migrations', labels: ['db:destructive'] } : null;
  }
}

/** Label gating (taint): once a secret was observed in the session, new egress needs approval. */
export class EgressAfterSecretPolicy implements Policy {
  readonly id = 'platform.egress-after-secret'; readonly scope = 'session' as const; readonly phases: readonly PolicyPhase[] = ['EGRESS'];
  readonly description = 'Once a secret was observed in this session, egress needs approval (taint)';
  evaluate({ state }: PolicyInput): PolicyOutcome | null {
    return state.labels.includes('secret_seen') ? { verdict: 'ask', reason: 'egress after a secret was observed in this session', labels: ['taint:secret'] } : null;
  }
}

/** Untrusted content may only become a memory candidate, never approved memory directly. */
export class MemoryWriteUntrustedPolicy implements Policy {
  readonly id = 'platform.memory-write-untrusted'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['MEMORY_WRITE'];
  readonly description = 'Untrusted content cannot be written as approved memory';
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    const trust = ctx.attrs?.trust ?? ctx.args?.trust;
    const target = ctx.attrs?.targetStatus ?? ctx.args?.targetStatus ?? ctx.args?.target_status;
    return trust === 'untrusted' && target === 'approved' ? { verdict: 'deny', reason: 'untrusted content cannot be written as approved memory', labels: ['memory:untrusted'] } : null;
  }
}

// ------------------------------------------------------------------ human-in-the-loop: permission / IAM changes
/** Absolute system locations whose ownership/mode is never changed without a human (checked on absolute/home paths only). */
const SYSTEM_DIRS = new Set(['etc', 'usr', 'bin', 'sbin', 'lib', 'lib64', 'boot', 'root', 'var', 'opt', 'srv', 'sys', 'proc', 'dev', 'windows', 'program files', 'program files (x86)', 'programdata']);
const PERM_COMMANDS = new Set(['chmod', 'chown', 'chgrp', 'setfacl', 'chattr', 'icacls', 'takeown']);
const K8S_RBAC_KINDS = /^(?:cluster)?role(?:binding)?s?(?:\.rbac\.authorization\.k8s\.io)?(?:\/|$)|^(?:sa|serviceaccounts?)(?:\/|$)/i;
const KUBECTL_VALUE_FLAGS = new Set(['-n', '--namespace', '--context', '--cluster', '--kubeconfig', '--user', '-s', '--server', '--as', '--as-group', '-o', '--output', '-f', '--filename', '-l', '--selector']);
const AWS_IAM_MUTATING = /^(create|attach|detach|put|update|delete|add|remove|set|tag|untag|upload|change|reset|enable|deactivate|associate|disassociate)-/;
const IAM_CAPABILITY = /(^|[._-])(iam|rbac|roles?|permissions?|acls?|collaborators?|grants?|memberships?|policy[_-]?bindings?|access[_-]?(?:control|grants?|policy|policies)|privileges?)([._-]|$)/i;

function positional(argv: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) { if (valueFlags.has(a)) i++; continue; }
    out.push(a);
  }
  return out;
}

/** Why a shell segment changes permissions/IAM (null when it does not). Exported for tests. */
export function classifyPermissionChange(argv: readonly string[], protectedGlobs: readonly string[]): string | null {
  const cmd = argv[0];
  if (!cmd) return null;
  if (PERM_COMMANDS.has(cmd)) {
    const args = argv.slice(1);
    // the first operand of chmod (mode), chown/chgrp (owner) and chattr (attributes) is not a path
    const specIdx = cmd === 'chmod' ? args.findIndex((a) => !a.startsWith('-') || /^-[rwxXst]+$/.test(a))
      : ['chown', 'chgrp', 'chattr'].includes(cmd) ? args.findIndex((a) => !a.startsWith('-') || (cmd === 'chattr' && /^-[a-zA-Z]+$/.test(a) && !/^-[RVf]+$/.test(a))) : -1;
    const mode = cmd === 'chmod' && specIdx >= 0 ? args[specIdx]! : '';
    const setid = /^[0-7]{4}$/.test(mode) ? (Number(mode[0]) & 6) !== 0 : /[+=][rwxXt]*s/.test(mode);
    if (setid) return `chmod ${mode} sets setuid/setgid`;
    const valueOpts = cmd === 'setfacl' ? new Set(['-m', '-x', '-M', '-X', '--modify', '--remove', '--set', '--set-file']) : new Set<string>();
    const targets = args.filter((a, i) => i !== specIdx && !a.startsWith('-') && !(i > 0 && valueOpts.has(args[i - 1]!)) && !(cmd === 'icacls' && /^[/]/.test(a) && /^\/[a-z]+$/i.test(a)));
    const recursive = args.some((a) => a === '-R' || a === '--recursive' || /^-[a-zA-Z]*R/.test(a));
    for (const t of targets) {
      const raw = t.replace(/\\/g, '/');
      if (/^(\/|~|[A-Za-z]:\/)/.test(raw)) {
        const top = raw.replace(/^[A-Za-z]:\//, '/').replace(/^~\/?/, '').replace(/^\/+/, '').split('/')[0] ?? '';
        if (raw === '/' || raw === '~' || raw.startsWith('~') && recursive) return `${cmd} on '${t}' (home/root)`;
        if (!raw.startsWith('~') && SYSTEM_DIRS.has(top.toLowerCase())) return `${cmd} on system path '${t}'`;
      }
      const hit = matchesAny(raw, protectedGlobs);
      if (hit) return `${cmd} on protected path '${t}'${hit === '<path-escapes-root>' ? ' (escapes the workspace)' : ` (matches ${hit})`}`;
      if (recursive && (raw === '.' || raw === './' || raw === '*')) return `recursive ${cmd} on the whole workspace`;
    }
    return null;
  }
  if (cmd === 'kubectl' || cmd === 'oc') {
    const pos = positional(argv, KUBECTL_VALUE_FLAGS);
    const verb = pos[0];
    if (verb === 'create' && pos[1] && K8S_RBAC_KINDS.test(pos[1])) return `${cmd} create ${pos[1]}`;
    if (verb === 'auth' && pos[1] === 'reconcile') return `${cmd} auth reconcile`;
    if (['apply', 'patch', 'edit', 'replace', 'delete', 'set', 'label', 'annotate'].includes(verb ?? '') && pos.slice(1).some((p) => K8S_RBAC_KINDS.test(p))) return `${cmd} ${verb} on RBAC resources`;
    if (verb === 'adm' && pos[1] === 'policy') return `${cmd} adm policy`;
    return null;
  }
  if (cmd === 'aws') {
    const pos = positional(argv, new Set(['--profile', '--region', '--output', '--endpoint-url', '--query']));
    if (['iam', 'sso-admin', 'identitystore'].includes(pos[0] ?? '') && pos[1] && AWS_IAM_MUTATING.test(pos[1])) return `aws ${pos[0]} ${pos[1]}`;
    if (['s3api', 'kms', 'lambda', 'sns', 'sqs', 'secretsmanager', 'ecr'].includes(pos[0] ?? '') && pos[1] && /^(put-.*(policy|acl)|add-permission|remove-permission|create-grant|set-.*attributes|set-repository-policy)/.test(pos[1])) return `aws ${pos[0]} ${pos[1]} (resource policy/ACL)`;
    return null;
  }
  if (cmd === 'gcloud') {
    const pos = positional(argv, new Set(['--project', '--account', '--format', '--configuration', '--member', '--role', '--region', '--zone']));
    const sub = pos.find((p) => /^(add|remove)-iam-policy-binding$|^set-iam-policy$/.test(p));
    if (sub) return `gcloud ${pos.slice(0, pos.indexOf(sub) + 1).join(' ')}`;
    if (pos[0] === 'iam' && ['roles', 'service-accounts', 'workload-identity-pools'].includes(pos[1] ?? '') && pos.slice(2).some((p) => /^(create|update|delete|undelete|enable|disable)$/.test(p) || p === 'keys')) return `gcloud iam ${pos[1]} ${pos.slice(2).join(' ')}`.trim();
    return null;
  }
  if (cmd === 'az') {
    const pos = positional(argv, new Set(['--subscription', '--output', '-o', '--query', '--assignee', '--role', '--scope', '-g', '--resource-group', '--name', '-n']));
    if (pos[0] === 'role' && ['assignment', 'definition'].includes(pos[1] ?? '') && ['create', 'delete', 'update'].includes(pos[2] ?? '')) return `az role ${pos[1]} ${pos[2]}`;
    if (pos[0] === 'ad' && pos.some((p) => ['create-for-rbac', 'grant', 'admin-consent'].includes(p) || p === 'permission' && pos.includes('add'))) return `az ad ${pos.slice(1).join(' ')}`;
    if (pos[0] === 'keyvault' && pos[1] === 'set-policy') return 'az keyvault set-policy';
    return null;
  }
  return null;
}

/**
 * Permission / IAM changes always need a human: chmod/chown on protected or system paths (and setuid bits),
 * Kubernetes RBAC (`kubectl create rolebinding|clusterrolebinding|role|clusterrole`, RBAC apply/patch), cloud IAM CLIs
 * (aws iam, gcloud *-iam-policy-binding, az role assignment) and any writing tool capability that touches
 * roles/permissions (iam/rbac/role/permission/acl/collaborator/grant/membership).
 */
export class AskPermissionChangePolicy implements Policy {
  readonly id = 'platform.ask-permission-change'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL']; readonly shellAware = true;
  readonly description = 'Permission/IAM changes (chmod/chown on protected paths, k8s RBAC, cloud IAM CLIs, role/permission capabilities) need approval';
  private readonly globs: string[];
  constructor(extraProtected: readonly string[] = [], private readonly enabled = true) { this.globs = [...DEFAULT_PROTECTED_PATHS, ...DEFAULT_SENSITIVE_PATTERNS, ...extraProtected]; }
  evaluate({ ctx, shellPart }: PolicyInput): PolicyOutcome | null {
    if (!this.enabled) return null;
    const ask = (why: string): PolicyOutcome => ({ verdict: 'ask', reason: `permission/IAM change requires approval: ${why}`, labels: ['iam:change'], stateUpdates: [{ op: 'risk', delta: 15, reason: this.id }] });
    if (shellPart) {
      const why = classifyPermissionChange(shellPart.argv, [...this.globs, ...(ctx.task?.protectedPaths ?? [])]);
      return why ? ask(why) : null;
    }
    const tool = ctx.tool;
    if (!tool || !atLeast.sideEffect(tool.sideEffectClass, 'SE2')) return null; // read-only role listings are fine
    if (IAM_CAPABILITY.test(tool.capability) || IAM_CAPABILITY.test(tool.toolId)) return ask(`capability '${tool.capability}' changes roles/permissions`);
    return null;
  }
}

// ------------------------------------------------------------------ human-in-the-loop: bulk messaging
const MSG_DOMAINS = new Set(['email', 'mail', 'smtp', 'slack', 'chat', 'teams', 'discord', 'sms', 'notify', 'notification', 'notifications', 'message', 'messages', 'messaging',
  'jira', 'issue', 'issues', 'comment', 'comments', 'pr', 'confluence', 'webhook', 'pager', 'pagerduty', 'announcement', 'newsletter']);
const MSG_VERBS = /^(send|post|comment|comments|create|notify|message|broadcast|publish|reply|invite|mention|bulk.*|batch.*|.*_bulk|.*_batch|bulk|batch|announce|dm|blast|email|mail)$/i;
const RECIPIENT_KEYS = ['to', 'cc', 'bcc', 'recipients', 'emails', 'users', 'user_ids', 'userIds', 'members', 'channels', 'channel_ids', 'channelIds', 'mentions', 'assignees', 'watchers', 'audience'];
const ITEM_KEYS = ['messages', 'comments', 'issues', 'issue_keys', 'issueKeys', 'items', 'targets', 'tickets', 'notifications', 'posts', 'batch', 'records'];

/** Is this capability a messaging / notification / ticket-writing one? Exported for tests. */
export function isMessagingCapability(capability: string): boolean {
  const segs = capability.toLowerCase().split(/[.:/]/);
  if (segs.some((s) => /bulk|broadcast|blast|mass[_-]?(mail|message)/.test(s)) && segs.some((s) => MSG_DOMAINS.has(s) || /mail|message|notif|comment|slack|jira/.test(s))) return true;
  return segs.some((s) => MSG_DOMAINS.has(s)) && segs.some((s) => MSG_VERBS.test(s) || s.split(/[_-]/).some((w) => MSG_VERBS.test(w)));
}

/** Number of outgoing messages and distinct recipients a call would produce (from its args). Exported for tests. */
export function messagingFanout(args: Record<string, unknown> = {}): { messages: number; recipients: number } {
  const countOf = (v: unknown): number => (Array.isArray(v) ? v.length : typeof v === 'string' ? v.split(/[,;]/).map((s) => s.trim()).filter(Boolean).length : 0);
  let recipients = 0;
  for (const k of RECIPIENT_KEYS) recipients += countOf(args[k]);
  let messages = 0;
  for (const k of ITEM_KEYS) if (Array.isArray(args[k])) messages = Math.max(messages, (args[k] as unknown[]).length);
  for (const k of ['count', 'repeat', 'times', 'quantity']) { const v = args[k]; if (typeof v === 'number' && Number.isFinite(v)) messages = Math.max(messages, Math.trunc(v)); }
  return { messages: Math.max(messages, 1), recipients };
}

/**
 * Bulk messaging is SE3 (external, hard-to-retract blast radius): a messaging/notification capability (email, Slack,
 * Jira/issue bulk comment/create …) above `maxMessages` messages or `maxRecipients` recipients gets the SE3 default —
 * ask at autonomy ≥ L2, deny below.
 */
export class BulkMessagingPolicy implements Policy {
  readonly id = 'platform.bulk-messaging'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Bulk messaging/notifications (above a count or recipient threshold) are SE3 and need approval';
  constructor(private readonly o: { enabled: boolean; maxMessages: number; maxRecipients: number } = { enabled: true, maxMessages: 5, maxRecipients: 10 }) {}
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    const tool = ctx.tool;
    if (!this.o.enabled || !tool || tool.sideEffectClass === 'SE0') return null;
    if (!isMessagingCapability(tool.capability) && !isMessagingCapability(tool.toolId)) return null;
    const f = messagingFanout((ctx.args?.args && typeof ctx.args.args === 'object' && !Array.isArray(ctx.args.args) ? ctx.args.args : ctx.args) as Record<string, unknown>);
    const named = /bulk|broadcast|blast/i.test(`${tool.capability} ${tool.toolId}`);
    const reasons: string[] = [];
    if (named) reasons.push(`'${tool.capability}' is a bulk operation`);
    if (f.messages > this.o.maxMessages) reasons.push(`${f.messages} messages > ${this.o.maxMessages}`);
    if (f.recipients > this.o.maxRecipients) reasons.push(`${f.recipients} recipients > ${this.o.maxRecipients}`);
    if (!reasons.length) return null;
    const verdict: PolicyVerdict = defaultSideEffectVerdict('SE3', effectiveAutonomy(ctx));
    return { verdict, reason: `bulk messaging classified SE3 (${reasons.join(', ')}) ⇒ ${verdict}`, labels: ['messaging:bulk', 'se:SE3'], stateUpdates: [{ op: 'risk', delta: 10, reason: this.id }] };
  }
}

// ------------------------------------------------------------------ TOOL_RESULT: prompt-injection screening
export type ScreeningAction = 'allow' | 'ask' | 'deny';
export interface ToolResultScreeningSettings {
  enabled: boolean;
  /** Results of tools at/above this side-effect class are governed (lower classes are only tainted + labelled). */
  minSideEffect: SideEffectClass;
  /** Tier used when the request carries none and the task's tier cannot be resolved. */
  unknownTier: RiskTier;
  tiers: Record<RiskTier, { high: ScreeningAction; medium: ScreeningAction }>;
}
export const DEFAULT_TOOL_RESULT_SCREENING: ToolResultScreeningSettings = {
  enabled: true, minSideEffect: 'SE2', unknownTier: 'T2',
  tiers: {
    T0: { high: 'allow', medium: 'allow' }, T1: { high: 'ask', medium: 'allow' }, T2: { high: 'ask', medium: 'allow' },
    T3: { high: 'deny', medium: 'ask' }, T4: { high: 'deny', medium: 'ask' },
  },
};

interface Screening { score: number; severity: 'none' | 'low' | 'medium' | 'high'; findings: Array<{ kind: string; severity: string }> }
function screeningOf(ctx: PolicyContext): Screening | null {
  const raw = (ctx.attrs?.injection ?? ctx.args?.injection ?? (ctx.content && typeof ctx.content === 'object' ? (ctx.content as Record<string, unknown>).injection : undefined)) as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return null;
  const sev = raw.severity;
  const findings = Array.isArray(raw.findings) ? raw.findings.filter((f): f is { kind: string; severity: string } => !!f && typeof f === 'object' && typeof (f as { kind?: unknown }).kind === 'string') : [];
  return { score: typeof raw.score === 'number' ? raw.score : 0, severity: sev === 'high' || sev === 'medium' || sev === 'low' ? sev : 'none', findings };
}

/**
 * Tool results flagged by the Tool Gateway's prompt-injection screen (attrs.injection = {score, severity, findings}).
 * On governed capabilities (SE ≥ minSideEffect) the per-risk-tier action applies: `ask` routes the result to human
 * review, `deny` withholds it. Every flagged result taints the session (`untrusted_instructions_seen`) and adds risk.
 */
export class ToolResultInjectionPolicy implements Policy {
  readonly id = 'platform.tool-result-injection'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_RESULT'];
  readonly description = 'Prompt-injection findings in tool results: per risk tier ask (human review) or deny on SE≥2 capabilities; taint the session';
  constructor(private readonly s: ToolResultScreeningSettings = DEFAULT_TOOL_RESULT_SCREENING) {}
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    if (!this.s.enabled) return null;
    const sc = screeningOf(ctx);
    if (!sc || sc.severity === 'none' || sc.severity === 'low') return null;
    const kinds = [...new Set(sc.findings.map((f) => f.kind))].sort();
    const labels = ['injection:flagged', `injection:${sc.severity}`, ...kinds.map((k) => `injection:${k}`)];
    const stateUpdates = [{ op: 'addLabel' as const, label: 'untrusted_instructions_seen' }, { op: 'risk' as const, delta: sc.severity === 'high' ? 20 : 10, reason: this.id }];
    const what = `${sc.severity} prompt-injection findings (score ${sc.score}${kinds.length ? `: ${kinds.join(', ')}` : ''})`;
    const se = ctx.tool?.sideEffectClass ?? 'SE4';
    const tier = ctx.riskTier ?? this.s.unknownTier;
    if (!atLeast.sideEffect(se, this.s.minSideEffect)) return { verdict: 'allow', reason: `${what} in a ${se} result (below ${this.s.minSideEffect}): flagged, delivered as untrusted`, labels, stateUpdates };
    const action = this.s.tiers[tier][sc.severity];
    if (action === 'allow') return { verdict: 'allow', reason: `${what} on ${se} at ${tier}: flagged, delivered as untrusted`, labels, stateUpdates };
    return { verdict: action, reason: `${what} on ${se} capability at risk tier ${tier}${ctx.riskTier ? '' : ' (assumed)'} ⇒ ${action === 'ask' ? 'human review' : 'result withheld'}`, labels, stateUpdates };
  }
}

/**
 * Automatic incident remediation (monitoring/remediation.ts): `deploy.auto_rollback` is only ever performed by the
 * platform's auto-remediation actor for an environment a human opted in, after every gate passed. The caller sends the
 * gate facts as attrs; this policy re-checks them (defence in depth) — any other caller or a failed gate is denied.
 */
export const AUTO_ROLLBACK_CAPABILITY = 'deploy.auto_rollback';
export class AutoRemediationPolicy implements Policy {
  readonly id = 'platform.auto-remediation'; readonly scope = 'platform' as const; readonly phases: readonly PolicyPhase[] = ['TOOL_CALL'];
  readonly description = 'Automatic rollback only by the auto-remediation actor, on an opted-in environment, with every gate passed';
  evaluate({ ctx }: PolicyInput): PolicyOutcome | null {
    if (ctx.tool?.capability !== AUTO_ROLLBACK_CAPABILITY && ctx.action !== AUTO_ROLLBACK_CAPABILITY) return null;
    const a = ctx.attrs ?? {};
    const labels = ['remediation:auto_rollback'];
    if (ctx.actor !== 'system:auto-remediation') return { verdict: 'deny', reason: `${AUTO_ROLLBACK_CAPABILITY} is reserved to the platform auto-remediation actor (got ${ctx.actor})`, labels };
    if (a.optedIn !== true) return { verdict: 'deny', reason: 'automatic rollback is not enabled for this environment', labels };
    if (a.allGatesPassed !== true) {
      const failed = Array.isArray(a.failedGates) ? a.failedGates.filter((x): x is string => typeof x === 'string') : [];
      return { verdict: 'deny', reason: `automatic rollback gates failed${failed.length ? `: ${failed.join(', ')}` : ''}`, labels };
    }
    const conf = typeof a.confidence === 'number' ? a.confidence : 0; const min = typeof a.minConfidence === 'number' ? a.minConfidence : 1;
    if (!(conf >= min) || min < 0.5) return { verdict: 'deny', reason: `RCA confidence ${conf} below the minimum ${min} (floor 0.5)`, labels };
    return { verdict: 'allow', reason: `opted-in environment, RCA confidence ${conf} ≥ ${min}, all gates passed`, labels };
  }
}
