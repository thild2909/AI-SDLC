/**
 * The platform policy bundle, defined in CODE. Tenants may only tune typed PARAMETERS (zod-validated, stored in
 * policy.bundle_settings); they can never add behaviour. bundleVersion = `<name>@<code version>+t<settings version>`.
 */
import { z } from 'zod';
import { AutonomyLevel } from '../common/contracts.js';
import { hashObject } from '../common/util.js';
import type { GuardClient } from '../clients/guard.client.js';
import {
  BudgetPolicy, DEFAULT_EGRESS_ALLOW, DEFAULT_ROLE_CAPABILITIES, DEFAULT_SENSITIVE_PATTERNS, EgressPolicy, GIT_OPERATIONS, GitGuardrailsPolicy,
  IntentAnchoringPolicy, MaxToolCallsPolicy, ProtectedPathsPolicy, RedactionPolicy, SessionRiskPolicy, ShellSafetyPolicy, SideEffectDefaultsPolicy,
  DEFAULT_PROTECTED_PATHS, type GitOperation,
} from './builtins.js';
import { AskInfraApplyPolicy, DenyDbDropPolicy, DenyPackagePublishPolicy, EgressAfterSecretPolicy, MemoryWriteUntrustedPolicy } from './platform-rules.js';
import type { Policy } from './types.js';

export const DEFAULT_BUNDLE = { name: 'msn-default', version: '2026.12.0' } as const;

const GitReq = z.object({ autonomy: AutonomyLevel, ask: z.boolean().optional() }).strict();
export const PolicySettings = z.object({
  defaultVerdict: z.enum(['allow', 'deny']).default('allow'),
  denialRisk: z.number().nonnegative().max(100).default(10),
  compoundCommandFloor: z.enum(['ask']).nullable().default(null),
  protectedPathsExtra: z.array(z.string().min(1)).max(200).default([]),
  gitRequirements: z.record(z.string(), GitReq).default({}).refine((r) => Object.keys(r).every((k) => (GIT_OPERATIONS as readonly string[]).includes(k)), 'unknown git operation'),
  roleCapabilities: z.record(z.string(), z.array(z.string())).default(DEFAULT_ROLE_CAPABILITIES),
  budgetAskAtFraction: z.number().min(0).max(1).default(0.8),
  sessionRisk: z.object({
    askThreshold: z.number().positive().default(60),
    weights: z.object({ sensitiveFile: z.number().nonnegative().optional(), newEgressHost: z.number().nonnegative().optional(), highSideEffect: z.number().nonnegative().optional() }).strict().default({}),
    sensitivePatterns: z.array(z.string()).optional(),
  }).strict().default({}),
  maxToolCalls: z.number().int().positive().default(300),
  redaction: z.object({ pii: z.boolean().default(true), secrets: z.boolean().default(true) }).strict().default({}),
  egressAllow: z.array(z.string().min(3)).max(500).default([...DEFAULT_EGRESS_ALLOW]),
}).strict();
export type PolicySettings = z.infer<typeof PolicySettings>;
export type PolicySettingsInput = z.input<typeof PolicySettings>;

export const defaultSettings = (): PolicySettings => PolicySettings.parse({});

export interface BuiltBundle { name: string; version: string; bundleVersion: string; settings: PolicySettings; settingsHash: string; policies: Policy[]; protectedPaths: string[] }

/** Composes the typed policies with the given parameters. Platform-scope safety policies cannot be disabled. */
export function buildBundle(guard: GuardClient, settings: PolicySettings = defaultSettings(), opts: { settingsVersion?: number; guardTimeoutMs?: number } = {}): BuiltBundle {
  const t = opts.guardTimeoutMs ?? 1500;
  const policies: Policy[] = [
    new SideEffectDefaultsPolicy(),
    new ProtectedPathsPolicy(settings.protectedPathsExtra),
    new GitGuardrailsPolicy(settings.gitRequirements as Partial<Record<GitOperation, { autonomy: z.infer<typeof AutonomyLevel>; ask?: boolean }>>),
    new ShellSafetyPolicy(),
    new IntentAnchoringPolicy(settings.roleCapabilities),
    new BudgetPolicy(settings.budgetAskAtFraction),
    new SessionRiskPolicy(settings.sessionRisk.askThreshold, settings.sessionRisk.weights, settings.sessionRisk.sensitivePatterns ?? DEFAULT_SENSITIVE_PATTERNS),
    new MaxToolCallsPolicy(settings.maxToolCalls),
    new RedactionPolicy(guard, settings.redaction, undefined, t),
    new EgressPolicy(guard, settings.egressAllow, t),
    new DenyPackagePublishPolicy(),
    new AskInfraApplyPolicy(),
    new DenyDbDropPolicy(),
    new EgressAfterSecretPolicy(),
    new MemoryWriteUntrustedPolicy(),
  ];
  const settingsHash = hashObject(settings);
  return {
    name: DEFAULT_BUNDLE.name, version: DEFAULT_BUNDLE.version, settings, settingsHash, policies,
    bundleVersion: `${DEFAULT_BUNDLE.name}@${DEFAULT_BUNDLE.version}${opts.settingsVersion ? `+t${opts.settingsVersion}` : ''}`,
    protectedPaths: [...DEFAULT_PROTECTED_PATHS, ...settings.protectedPathsExtra],
  };
}
