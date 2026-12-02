/** Deployments console logic: tones, RBAC-aware actions, promotion targets, form parsing, timeline, evidence grouping. */
import { describe, expect, it } from 'vitest';
import {
  EXAMPLE_CONFIG, TOOL_DRIVERS, approvalProgress, canApproveRelease, costSummary, parseCost, canManageEnvironments, canWriteRelease, deployTone, duration, groupEvidence, isInFlight, parseArtifacts, parseFreezeWindows, parseJsonObject,
  protectionSummary, releaseActions, releaseTimeline, submitTargets,
} from '../lib/deployments';

const env = (environmentId: string, name: string, position: number, currentReleaseId: string | null = null, archivedAt: string | null = null) => ({ environmentId, name, kind: name === 'production' ? 'production' : 'staging', position, archivedAt, currentReleaseId });

describe('tones', () => {
  it('maps release/deployment/health statuses; unknown is never success', () => {
    expect(deployTone('released')).toBe('ok');
    expect(deployTone('succeeded')).toBe('ok');
    expect(deployTone('rolled_back')).toBe('bad');
    expect(deployTone('pending_approval')).toBe('warn');
    expect(deployTone('degraded')).toBe('warn');
    expect(deployTone('down')).toBe('bad');
    expect(deployTone('unknown')).toBe('warn');
    expect(deployTone('something_new')).toBe('warn');
    expect(isInFlight('verifying')).toBe(true);
    expect(isInFlight('released')).toBe(false);
  });
});

describe('RBAC-aware actions (mirror of the platform roles)', () => {
  const base = { runningOn: [] as { environmentId: string; name: string; kind: string; healthStatus: string }[], approvals: [] as { decision: string | null; deploymentId: string }[], currentDeploymentId: 'dep_1' };
  it('admin implies lead/approver/member; viewers see nothing', () => {
    expect(canWriteRelease(['viewer'])).toBe(false);
    expect(canWriteRelease(['member'])).toBe(true);
    expect(canManageEnvironments(['member'])).toBe(false);
    expect(canManageEnvironments(['admin'])).toBe(true);
    expect(canApproveRelease(['lead'])).toBe(true);
    expect(canApproveRelease(['member'])).toBe(false);
    expect(canApproveRelease(['platform-admin'])).toBe(true);
    const v = releaseActions({ ...base, status: 'draft' }, ['viewer']);
    expect(v).toMatchObject({ edit: false, submit: false, cancel: false, decide: false, rollback: false });
    expect(v.reasons[0]).toContain('Read-only');
  });
  it('draft: member edits/submits/cancels; pending approval: only approvers decide; released + running: approvers roll back', () => {
    expect(releaseActions({ ...base, status: 'draft' }, ['member'])).toMatchObject({ edit: true, submit: true, cancel: true, decide: false, rollback: false });
    const pending = { ...base, status: 'pending_approval' as const, approvals: [{ decision: 'pending', deploymentId: 'dep_1' }] };
    expect(releaseActions(pending, ['member'])).toMatchObject({ submit: false, decide: false, cancel: true });
    expect(releaseActions(pending, ['approver'])).toMatchObject({ decide: true });
    expect(releaseActions({ ...pending, approvals: [{ decision: 'pending', deploymentId: 'dep_old' }] }, ['approver']).decide).toBe(false);
    const released = { ...base, status: 'released' as const, runningOn: [{ environmentId: 'e', name: 'staging', kind: 'staging', healthStatus: 'healthy' }] };
    expect(releaseActions(released, ['approver'])).toMatchObject({ rollback: true, submit: true });
    expect(releaseActions(released, ['member'])).toMatchObject({ rollback: false, submit: true });
    expect(releaseActions(released, ['admin'])).toMatchObject({ rollback: true, submit: true });
    expect(releaseActions({ ...released, runningOn: [] }, ['approver']).rollback).toBe(false);
    expect(releaseActions({ ...base, status: 'verifying' }, ['lead'])).toMatchObject({ rollback: true, cancel: false });
  });
});

describe('promotion targets', () => {
  it('only the first stage or the stage after one that runs the release is allowed; archived environments are hidden', () => {
    const t = submitTargets([env('p', 'production', 2), env('d', 'dev', 0, 'rel_1'), env('s', 'staging', 1), env('x', 'old', 1, null, '2026-01-01')], 'rel_1');
    expect(t.map((x) => [x.name, x.allowed, x.reason])).toEqual([['dev', true, null], ['staging', true, null], ['production', false, 'release it to staging first']]);
  });
});

describe('forms', () => {
  it('parses artifact digests', () => {
    const ok = parseArtifacts(`# images\nweb sha256:${'a'.repeat(64)}\napi@sha256:${'B'.repeat(64)}\n`);
    expect(ok.errors).toEqual([]);
    expect(ok.artifacts).toEqual([{ name: 'web', digest: `sha256:${'a'.repeat(64)}` }, { name: 'api', digest: `sha256:${'b'.repeat(64)}` }]);
    const bad = parseArtifacts(`web\nweb sha256:abc\nx sha256:${'c'.repeat(64)}\nx sha256:${'d'.repeat(64)}`);
    expect(bad.errors).toEqual(['line 1: expected "name sha256:<64 hex>"', 'line 2: digest must be sha256:<64 hex>', 'line 4: duplicate artifact x']);
  });
  it('parses JSON target configs and freeze windows', () => {
    expect(parseJsonObject('')).toEqual({ ok: true, value: {} });
    expect(parseJsonObject('{"command":["x"]}')).toEqual({ ok: true, value: { command: ['x'] } });
    expect(parseJsonObject('[1]')).toEqual({ ok: false, error: 'must be a JSON object' });
    expect(parseJsonObject('{').ok).toBe(false);
    expect(parseFreezeWindows('[]')).toEqual({ ok: true, value: [] });
    expect(parseFreezeWindows('{}')).toEqual({ ok: false, error: 'freeze windows must be a JSON array' });
  });
});

describe('display', () => {
  it('durations', () => {
    expect(duration(null, null)).toBe('-');
    expect(duration('2026-12-01T00:00:00Z', '2026-12-01T00:00:42Z')).toBe('42s');
    expect(duration('2026-12-01T00:00:00Z', '2026-12-01T00:02:05Z')).toBe('2m 5s');
    expect(duration('2026-12-01T00:00:00Z', '2026-12-01T03:10:00Z')).toBe('3h 10m');
    expect(duration('2026-12-01T00:00:00Z', null, Date.parse('2026-12-01T00:01:00Z'))).toBe('1m');
  });
  it('approval progress and protection summary', () => {
    expect(approvalProgress({ requiredApprovals: 2, decisions: [{ decision: 'approved' }], decision: 'pending' })).toBe('1 of 2 approvals');
    expect(approvalProgress({ requiredApprovals: 1, decisions: [], decision: 'rejected' })).toBe('rejected');
    expect(protectionSummary({ requiredApprovers: 0, maxTier: 'T3', freezeWindows: [{}] }, 'production')).toBe('≥ 2 approver(s) (2-person rule) · tiers ≤ T3 · 1 freeze window(s)');
    expect(protectionSummary({ requiredApprovers: 1 }, 'staging')).toBe('≥ 1 approver(s) · tiers ≤ T4');
  });
  it('timeline merges runs and approval decisions, newest first', () => {
    const tl = releaseTimeline({
      deployments: [{ createdAt: '2026-12-01T10:00:00Z', kind: 'deploy', version: '1.0.0', environmentName: 'staging', status: 'succeeded', deploymentId: 'dep_1', error: null },
        { createdAt: '2026-12-01T12:00:00Z', kind: 'rollback', version: '0.9.0', environmentName: 'staging', status: 'succeeded', deploymentId: 'dep_2', error: null }],
      approvals: [{ environmentName: 'staging', deploymentId: 'dep_1', decisions: [{ approver: 'user:carl', decision: 'approved', rationale: 'ok', decidedAt: '2026-12-01T11:00:00Z' }] }],
    } as never);
    expect(tl.map((t) => t.label)).toEqual(['Rollback 0.9.0 → staging', 'Approved by user:carl (staging)', 'Deploy 1.0.0 → staging']);
  });
  it('groups production evidence (G6) apart from readiness checks', () => {
    const g = groupEvidence([
      { method: 'smoke', production: false, createdAt: '1' }, { method: 'canary', production: true, createdAt: '3' }, { method: 'production_smoke', production: false, createdAt: '2' }, { method: 'preprod_canary', production: false, createdAt: '4' },
    ]);
    expect(g.production.map((e) => e.method)).toEqual(['canary', 'production_smoke']);
    expect(g.other.map((e) => e.method)).toEqual(['preprod_canary', 'smoke']);
  });
});

describe('cost guardrail form + cloud driver examples', () => {
  it('parses the cost fields (empty fields omitted, invalid values refused)', () => {
    expect(parseCost({ estimatedMonthlyCost: '', currency: '', maxReplicas: '', instanceSize: '' })).toEqual({ ok: true, value: {} });
    expect(parseCost({ estimatedMonthlyCost: '450.5', currency: 'EUR', maxReplicas: '4', instanceSize: 'm' })).toEqual({ ok: true, value: { estimatedMonthlyCost: 450.5, currency: 'EUR', maxReplicas: 4, instanceSize: 'm' } });
    expect(parseCost({ estimatedMonthlyCost: '-1', currency: '', maxReplicas: '', instanceSize: '' }).ok).toBe(false);
    expect(parseCost({ estimatedMonthlyCost: '', currency: 'euro', maxReplicas: '', instanceSize: '' }).ok).toBe(false);
    expect(parseCost({ estimatedMonthlyCost: '', currency: '', maxReplicas: '2.5', instanceSize: '' }).ok).toBe(false);
    expect(parseCost({ estimatedMonthlyCost: '', currency: '', maxReplicas: '', instanceSize: 'huge' }).ok).toBe(false);
  });
  it('summarises an environment cost config', () => {
    expect(costSummary({})).toBeNull();
    expect(costSummary({ estimatedMonthlyCost: 1250, maxReplicas: 4, instanceSize: 'l' })).toBe('~1,250 USD/month · max 4 replica(s) · size l');
  });
  it('ships examples for the tool drivers that reference secrets, never inline credentials', () => {
    for (const d of ['docker', 'kubernetes', 'aws-ecs']) {
      expect(EXAMPLE_CONFIG[d]).toMatchObject({ dryRun: true });
      expect(TOOL_DRIVERS[d]).toContain('MSN_DEPLOY_SECRET_');
      expect(JSON.stringify(EXAMPLE_CONFIG[d])).not.toMatch(/password|secretAccessKey|accessKeyId|token|apiVersion/i);
    }
  });
});
