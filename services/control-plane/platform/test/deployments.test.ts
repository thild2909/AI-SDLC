/** Deployments: pure rules (state machine, approvals, freeze windows, promotion, readiness, rollback plan, evidence mapping) + target-schema validator. */
import { describe, expect, it } from 'vitest';
import { assertSupportedSchema, validateJson, type JsonSchema } from '../src/deployments/json-schema.js';
import {
  canTransitionRelease, evidenceMethod, freezeStatus, itemReadiness, maxTier, previousStage, readiness, releaseGates, requiredApprovals, riskSummary, rollbackPlan, sanitizeLogLine, type ItemFacts,
} from '../src/deployments/rules.js';
import { CreateEnvironmentInput, CreateReleaseInput, FreezeWindow, Protection, type EnvironmentRecord } from '../src/deployments/types.js';

const env = (over: Partial<EnvironmentRecord> = {}): EnvironmentRecord => ({
  environmentId: 'env_s', tenantId: 't', projectId: 'p', name: 'staging', kind: 'staging', position: 1, description: '', protection: Protection.parse({}),
  driver: 'noop', targetConfig: {}, currentReleaseId: null, currentDeploymentId: null, healthStatus: 'unknown', healthDetail: {}, healthCheckedAt: null, revision: 1,
  createdBy: 'u', createdAt: '', updatedAt: '', archivedAt: null, ...over,
});
const passedGates = { G1: { status: 'passed' as const }, G2: { status: 'passed' as const }, G3: { status: 'passed' as const }, G4: { status: 'passed' as const }, GD: { status: 'passed' as const } };
const item = (over: Partial<ItemFacts> = {}): ItemFacts => ({ workItemId: 'wi_1', title: 'Reset', tier: 'T1', status: 'done', tasks: [{ taskId: 't1', status: 'completed', latestGates: passedGates }], ...over });

describe('release state machine', () => {
  it('follows draft → pending_approval → approved → deploying → verifying → released | failed | rolled_back', () => {
    for (const [a, b] of [['draft', 'pending_approval'], ['pending_approval', 'approved'], ['approved', 'deploying'], ['deploying', 'verifying'], ['verifying', 'released'], ['verifying', 'failed'], ['failed', 'rolled_back'], ['released', 'rolled_back'], ['released', 'pending_approval'], ['pending_approval', 'rejected']] as const) {
      expect(canTransitionRelease(a, b), `${a}→${b}`).toBe(true);
    }
    for (const [a, b] of [['draft', 'deploying'], ['pending_approval', 'deploying'], ['released', 'verifying'], ['cancelled', 'pending_approval'], ['rejected', 'approved'], ['deploying', 'released']] as const) {
      expect(canTransitionRelease(a, b), `${a}→${b}`).toBe(false);
    }
  });
});

describe('approvals (2-person rule)', () => {
  it('production or T3+ needs 2 distinct approvers; staging T2 needs 1; development T0–T2 none; the environment raises the floor', () => {
    expect(requiredApprovals(env({ kind: 'production' }), 'T0')).toBe(2);
    expect(requiredApprovals(env({ kind: 'development' }), 'T3')).toBe(2);
    expect(requiredApprovals(env({ kind: 'staging' }), 'T2')).toBe(1);
    expect(requiredApprovals(env({ kind: 'staging' }), 'T1')).toBe(0);
    expect(requiredApprovals(env({ kind: 'development' }), 'T2')).toBe(0);
    expect(requiredApprovals(env({ kind: 'development', protection: Protection.parse({ requiredApprovers: 1 }) }), 'T0')).toBe(1);
    expect(maxTier(['T1', 'T3', 'T0'])).toBe('T3');
  });
});

describe('freeze windows', () => {
  it('once: active inside [start, end), chained windows extend the freeze', () => {
    const p = Protection.parse({ freezeWindows: [
      { kind: 'once', start: '2026-12-24T00:00:00Z', end: '2026-12-26T00:00:00Z', reason: 'holidays' },
      { kind: 'once', start: '2026-12-26T00:00:00Z', end: '2026-12-27T00:00:00Z', reason: 'post-holidays' },
    ] });
    expect(freezeStatus(p, new Date('2026-12-23T23:59:59Z')).frozen).toBe(false);
    const f = freezeStatus(p, new Date('2026-12-25T10:00:00Z'));
    expect(f).toMatchObject({ frozen: true, reasons: ['holidays', 'post-holidays'] });
    expect(f.until?.toISOString()).toBe('2026-12-27T00:00:00.000Z');
    expect(freezeStatus(p, new Date('2026-12-27T00:00:00Z')).frozen).toBe(false);
  });
  it('weekly (UTC), including windows that span midnight', () => {
    const p = Protection.parse({ freezeWindows: [{ kind: 'weekly', days: [5], startTime: '22:00', endTime: '06:00', reason: 'friday night' }] });
    // 2026-12-04 is a Friday
    expect(freezeStatus(p, new Date('2026-12-04T21:59:00Z')).frozen).toBe(false);
    expect(freezeStatus(p, new Date('2026-12-04T23:00:00Z')).until?.toISOString()).toBe('2026-12-05T06:00:00.000Z');
    expect(freezeStatus(p, new Date('2026-12-05T05:00:00Z')).frozen).toBe(true); // Saturday early morning belongs to Friday's window
    expect(freezeStatus(p, new Date('2026-12-05T06:00:00Z')).frozen).toBe(false);
  });
  it('rejects malformed windows', () => {
    expect(FreezeWindow.safeParse({ kind: 'once', start: '2026-12-02T00:00:00Z', end: '2026-12-01T00:00:00Z', reason: 'x' }).success).toBe(false);
    expect(FreezeWindow.safeParse({ kind: 'weekly', days: [1], startTime: '25:00', endTime: '06:00', reason: 'x' }).success).toBe(false);
    expect(FreezeWindow.safeParse({ kind: 'weekly', days: [1], startTime: '06:00', endTime: '06:00', reason: 'x' }).success).toBe(false);
  });
});

describe('promotion order, tier limits and pre-checks', () => {
  const dev = env({ environmentId: 'env_d', name: 'dev', kind: 'development', position: 0 });
  const stg = env({ environmentId: 'env_s', name: 'staging', kind: 'staging', position: 1 });
  const prd = env({ environmentId: 'env_p', name: 'production', kind: 'production', position: 2, protection: Protection.parse({ maxTier: 'T3' }) });
  it('the previous stage must run the release first', () => {
    expect(previousStage([dev, stg, prd], prd)?.name).toBe('staging');
    expect(previousStage([dev, stg, prd], dev)).toBeUndefined();
    const r = readiness({ env: prd, envs: [dev, stg, prd], items: [item()], releaseTier: 'T1', releasedOn: new Set(['env_d']), now: new Date() });
    expect(r.ready).toBe(false);
    expect(r.blockers).toContain('promotion order: release it to staging first');
    expect(readiness({ env: prd, envs: [dev, stg, prd], items: [item()], releaseTier: 'T1', releasedOn: new Set(['env_s']), now: new Date() }).ready).toBe(true);
  });
  it('tier limit of the environment', () => {
    const r = readiness({ env: prd, envs: [prd], items: [item({ tier: 'T4' })], releaseTier: 'T4', releasedOn: new Set(), now: new Date() });
    expect(r.blockers.some((b) => b.includes('exceeds the production limit T3'))).toBe(true);
  });
  it('every included work item passed its gates (not_run / failed / missing gates block; waived needs an approval)', () => {
    expect(itemReadiness(item()).gatesPassed).toBe(true);
    expect(itemReadiness(item({ status: 'in_progress' })).reasons[0]).toContain('needs releasing or done');
    expect(itemReadiness(item({ tasks: [] })).reasons).toContain('work item wi_1 has no executed plan tasks');
    expect(itemReadiness(item({ tasks: [{ taskId: 't1', status: 'running', latestGates: {} }] })).reasons).toContain('task t1 is running');
    expect(itemReadiness(item({ tasks: [{ taskId: 't1', status: 'completed', latestGates: { ...passedGates, G2: { status: 'blocked' } } }] })).reasons).toContain('task t1 gate G2 is blocked');
    expect(itemReadiness(item({ tasks: [{ taskId: 't1', status: 'completed', latestGates: { G1: { status: 'passed' } } }] })).reasons).toContain('task t1 gate G2 not evaluated');
    expect(itemReadiness(item({ tasks: [{ taskId: 't1', status: 'completed', latestGates: { ...passedGates, G3: { status: 'waived' } } }] })).gatesPassed).toBe(false);
    expect(itemReadiness(item({ tasks: [{ taskId: 't1', status: 'completed', latestGates: { ...passedGates, G3: { status: 'waived', waiverApprovalId: 'ap_1' } } }, { taskId: 't2', status: 'cancelled', latestGates: {} }] })).gatesPassed).toBe(true);
  });
});

describe('rollback plan and risk summary', () => {
  it('redeploys the previous release; undeploys a first release when the target can; otherwise none', () => {
    const p = rollbackPlan(env({ driver: 'local-process', targetConfig: { healthUrl: 'http://x/healthz' } }), { releaseId: 'rel_0', version: '1.0.0', artifacts: [{ name: 'app', digest: `sha256:${'a'.repeat(64)}` }], deploymentId: 'dep_0' });
    expect(p).toMatchObject({ strategy: 'redeploy_previous', toReleaseId: 'rel_0', toVersion: '1.0.0', previousDeploymentId: 'dep_0' });
    expect(p.steps[1]).toBe('health-check http://x/healthz');
    expect(rollbackPlan(env({ driver: 'noop' }), null).strategy).toBe('undeploy');
    expect(rollbackPlan(env({ driver: 'local-process', targetConfig: { undeployCommand: ['stop'] } }), null).strategy).toBe('undeploy');
    expect(rollbackPlan(env({ driver: 'local-process', targetConfig: {} }), null).strategy).toBe('none');
  });
  it('summarises the risk of a production deploy', () => {
    const prod = env({ kind: 'production', name: 'production' });
    const s = riskSummary({ version: '2.0.0', env: prod, items: [{ workItemId: 'a', title: 'A', tier: 'T3' }, { workItemId: 'b', title: 'B', tier: 'T1' }], maxTier: 'T3', required: 2, plan: rollbackPlan(prod, null), artifacts: [], now: new Date() });
    expect(s).toMatchObject({ production: true, sideEffectClass: 'SE4', blastRadius: 'high', requiredApprovals: 2, tierCounts: { T3: 1, T1: 1 }, rollbackStrategy: 'undeploy' });
    expect(s.notes.some((n) => n.includes('G6'))).toBe(true);
  });
});

describe('production evidence mapping (G5 / G6)', () => {
  it('only production runs produce P4 proof; non-production smoke is G5 smoke; non-production canary/telemetry are supporting', () => {
    expect(evidenceMethod('smoke', true)).toMatchObject({ method: 'production_smoke', role: 'proof' });
    expect(evidenceMethod('canary', true)).toMatchObject({ method: 'canary', role: 'proof', authority: 'telemetry' });
    expect(evidenceMethod('telemetry', true)).toMatchObject({ method: 'telemetry', role: 'proof' });
    expect(evidenceMethod('smoke', false)).toMatchObject({ method: 'smoke', role: 'proof' });
    expect(evidenceMethod('canary', false)).toMatchObject({ method: 'preprod_canary', role: 'supporting' });
    expect(releaseGates('T1')).toEqual(['G6']);
    expect(releaseGates('T3')).toEqual(['G5', 'G6']);
  });
  it('log lines are sanitised data', () => {
    expect(sanitizeLogLine('ok\u0007\u001b[31mred')).toBe('ok[31mred');
    expect(sanitizeLogLine('x'.repeat(5000))).toHaveLength(4000);
  });
});

describe('inputs', () => {
  it('validates environment names, digests and versions', () => {
    expect(CreateEnvironmentInput.safeParse({ projectId: 'p', name: 'Prod!', kind: 'production', driver: 'noop' }).success).toBe(false);
    expect(CreateReleaseInput.safeParse({ projectId: 'p', version: '1.0.0', title: 't', workItemIds: ['wi_1'], artifacts: [{ name: 'app', digest: 'sha256:abc' }] }).success).toBe(false);
    expect(CreateReleaseInput.safeParse({ projectId: 'p', version: '1.0.0', title: 't', workItemIds: [] }).success).toBe(false);
    expect(CreateReleaseInput.safeParse({ projectId: 'p', version: '1.0.0+build.7', title: 't', workItemIds: ['wi_1'], artifacts: [{ name: 'app', digest: `sha256:${'f'.repeat(64)}` }] }).success).toBe(true);
  });
});

describe('target-config JSON Schema subset', () => {
  const schema: JsonSchema = {
    type: 'object', additionalProperties: false, required: ['command', 'healthUrl'],
    properties: { command: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }, healthUrl: { type: 'string', pattern: '^https?://' }, timeoutSec: { type: 'integer', minimum: 1, maximum: 10 }, env: { type: 'object', additionalProperties: { type: 'string' } }, mode: { type: 'string', enum: ['a', 'b'] } },
  };
  it('accepts a valid config and reports every violation with a path', () => {
    expect(validateJson(schema, { command: ['run'], healthUrl: 'http://localhost:1/h', env: { A: 'b' } })).toEqual([]);
    const errs = validateJson(schema, { command: [], healthUrl: 'ftp://x', timeoutSec: 1.5, extra: 1, env: { A: 2 }, mode: 'c' });
    expect(errs).toEqual(expect.arrayContaining([
      'config.command: needs at least 1 item(s)', 'config.healthUrl: must match ^https?://', 'config.timeoutSec: expected integer, got number', 'config.extra: is not allowed',
      'config.env.A: expected string, got number', 'config.mode: must be one of "a", "b"',
    ]));
    expect(validateJson(schema, {})).toEqual(['config.command: is required', 'config.healthUrl: is required']);
    expect(validateJson(schema, [])).toEqual(['config: expected object, got array']);
  });
  it('refuses schemas with keywords it does not implement', () => {
    expect(() => assertSupportedSchema({ type: 'object', oneOf: [] })).toThrow(/unsupported schema keyword 'oneOf'/);
    expect(() => assertSupportedSchema(schema)).not.toThrow();
  });
});
