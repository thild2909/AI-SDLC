import { describe, expect, it } from 'vitest';
import { healthTone, incidentActions, incidentTone, severityTone, since } from '../lib/monitoring';

const base = { status: 'open' as const, bugWorkItemId: null, environmentId: 'env_p', rca: { suspectedReleaseId: 'rel_1' } as never };

describe('monitoring view model', () => {
  it('gates actions by role and incident state (rollback needs approver/lead/admin and a suspected release)', () => {
    expect(incidentActions(base, { roles: ['viewer'] })).toEqual({ acknowledge: false, mitigate: false, resolve: false, createBug: false, analyze: false, rollback: false });
    expect(incidentActions(base, { roles: ['member'] })).toMatchObject({ acknowledge: true, mitigate: true, resolve: true, createBug: true, rollback: false });
    expect(incidentActions(base, { roles: ['approver'] }).rollback).toBe(true);
    expect(incidentActions({ ...base, rca: null }, { roles: ['admin'] }).rollback).toBe(false);
    expect(incidentActions({ ...base, status: 'resolved', bugWorkItemId: 'wi_1' }, { roles: ['admin'] })).toMatchObject({ resolve: false, createBug: false, rollback: false, analyze: false });
    expect(incidentActions({ ...base, status: 'acknowledged' }, { roles: ['member'] })).toMatchObject({ acknowledge: false, mitigate: true });
  });
  it('tones and durations', () => {
    expect([severityTone('sev1'), severityTone('sev3'), severityTone('sev4')]).toEqual(['bad', 'warn', 'muted']);
    expect([incidentTone('open'), incidentTone('resolved'), healthTone('down')]).toEqual(['bad', 'ok', 'bad']);
    expect(since('2026-12-01T10:00:00Z', '2026-12-01T10:20:00Z')).toBe('20 min');
    expect(since('2026-12-01T10:00:00Z', '2026-12-01T13:30:00Z')).toBe('3.5 h');
    expect(since('2026-12-01T10:00:00Z', '2026-12-03T10:00:00Z')).toBe('2 d');
  });
});
