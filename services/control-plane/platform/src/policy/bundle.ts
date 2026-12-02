/**
 * The platform policy bundle, defined in CODE. Tenants may only tune typed PARAMETERS (zod-validated, stored in
 * policy.bundle_settings); they can never add behaviour. bundleVersion = `<name>@<code version>+t<settings version>`.
 */
import { z } from 'zod';
import { AutonomyLevel, RiskTier, SideEffectClass } from '../common/contracts.js';
import { hashObject } from '../common/util.js';
import type { GuardClient } from '../clients/guard.client.js';
import {
  BudgetExtensionPolicy, BudgetPolicy, DEFAULT_EGRESS_ALLOW, DEFAULT_ROLE_CAPABILITIES, DEFAULT_SENSITIVE_PATTERNS, EgressPolicy, GIT_OPERATIONS, GitGuardrailsPolicy,
  IntentAnchoringPolicy, MaxToolCallsPolicy, ProtectedPathsPolicy, RedactionPolicy, SessionRiskPolicy, ShellSafetyPolicy, SideEffectDefaultsPolicy,
  DEFAULT_PROTECTED_PATHS, type GitOperation,
} from './builtins.js';
import {
  AskInfraApplyPolicy, AskPermissionChangePolicy, AutoRemediationPolicy, BulkMessagingPolicy, DEFAULT_TOOL_RESULT_SCREENING, DenyDbDropPolicy, DenyPackagePublishPolicy, EgressAfterSecretPolicy,
  MemoryWriteUntrustedPolicy, ToolResultInjectionPolicy,
} from './platform-rules.js';
import type { Policy } from './types.js';

export const DEFAULT_BUNDLE = { name: 'msn-default', version: '2026.12.0' } as const;

const ScreeningAction = z.enum(['allow', 'ask', 'deny']);
const TierScreening = z.object({ high: ScreeningAction, medium: ScreeningAction }).strict();
const GitReq = z.object({ autonomy: AutonomyLevel, ask: z.boolean().optional() }).strict();
export const PolicySettings = z.object({
  defaultVerdict: z.enum(['allow', 'deny']).default('allow'),
  denialRisk: z.number().nonnegative().max(100).default(10),
  compoundCommandFloor: z.enum(['ask']).nullable().default(null),
  protectedPathsExtra: z.array(z.string().min(1)).max(200).default([]),
  gitRequirements: z.record(z.string(), GitReq).default({}).refine((r) => Object.keys(r).every((k) => (GIT_OPERATIONS as readonly string[]).includes(k)), 'unknown git operation'),
  roleCapabilities: z.record(z.string(), z.array(z.string())).default(DEFAULT_ROLE_CAPABILITIES),
  budgetAskAtFraction: z.number().min(0).max(1).default(0.8),
  /** Harness REQUEST `budget.extend` (in-session extension at the threshold) asks for an approval. */
  budgetExtensionAsk: z.boolean().default(true),
  sessionRisk: z.object({
    askThreshold: z.number().positive().default(60),
    weights: z.object({ sensitiveFile: z.number().nonnegative().optional(), newEgressHost: z.number().nonnegative().optional(), highSideEffect: z.number().nonnegative().optional() }).strict().default({}),
    sensitivePatterns: z.array(z.string()).optional(),
  }).strict().default({}),
  maxToolCalls: z.number().int().positive().default(300),
  redaction: z.object({ pii: z.boolean().default(true), secrets: z.boolean().default(true) }).strict().default({}),
  egressAllow: z.array(z.string().min(3)).max(500).default([...DEFAULT_EGRESS_ALLOW]),
  /** Human-in-the-loop rules: permission/IAM changes and bulk messaging (SE3) ask for approval. */
  humanInTheLoop: z.object({
    permissionChanges: z.boolean().default(true),
    bulkMessaging: z.object({ enabled: z.boolean().default(true), maxMessages: z.number().int().positive().default(5), maxRecipients: z.number().int().positive().default(10) }).strict().default({}),
  }).strict().default({}),
  /** TOOL_RESULT prompt-injection screening (findings come from the Tool Gateway): per-risk-tier action on governed capabilities. */
  toolResultScreening: z.object({
    enabled: z.boolean().default(true),
    minSideEffect: SideEffectClass.default(DEFAULT_TOOL_RESULT_SCREENING.minSideEffect),
    unknownTier: RiskTier.default(DEFAULT_TOOL_RESULT_SCREENING.unknownTier),
    tiers: z.object({ T0: TierScreening.optional(), T1: TierScreening.optional(), T2: TierScreening.optional(), T3: TierScreening.optional(), T4: TierScreening.optional() }).strict().default({}),
  }).strict().default({}),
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
    new BudgetExtensionPolicy(settings.budgetExtensionAsk),
    new SessionRiskPolicy(settings.sessionRisk.askThreshold, settings.sessionRisk.weights, settings.sessionRisk.sensitivePatterns ?? DEFAULT_SENSITIVE_PATTERNS),
    new MaxToolCallsPolicy(settings.maxToolCalls),
    new RedactionPolicy(guard, settings.redaction, undefined, t),
    new EgressPolicy(guard, settings.egressAllow, t),
    new DenyPackagePublishPolicy(),
    new AskInfraApplyPolicy(),
    new DenyDbDropPolicy(),
    new EgressAfterSecretPolicy(),
    new MemoryWriteUntrustedPolicy(),
    new AutoRemediationPolicy(),
    new AskPermissionChangePolicy(settings.protectedPathsExtra, settings.humanInTheLoop.permissionChanges),
    new BulkMessagingPolicy(settings.humanInTheLoop.bulkMessaging),
    new ToolResultInjectionPolicy({
      enabled: settings.toolResultScreening.enabled, minSideEffect: settings.toolResultScreening.minSideEffect, unknownTier: settings.toolResultScreening.unknownTier,
      tiers: { ...DEFAULT_TOOL_RESULT_SCREENING.tiers, ...Object.fromEntries(Object.entries(settings.toolResultScreening.tiers).filter(([, v]) => v !== undefined)) },
    }),
  ];
  const settingsHash = hashObject(settings);
  return {
    name: DEFAULT_BUNDLE.name, version: DEFAULT_BUNDLE.version, settings, settingsHash, policies,
    bundleVersion: `${DEFAULT_BUNDLE.name}@${DEFAULT_BUNDLE.version}${opts.settingsVersion ? `+t${opts.settingsVersion}` : ''}`,
    protectedPaths: [...DEFAULT_PROTECTED_PATHS, ...settings.protectedPathsExtra],
  };
}
