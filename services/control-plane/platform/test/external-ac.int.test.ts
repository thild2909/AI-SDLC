/**
 * External spec (AI service) + a plan task WITHOUT acceptance_refs: the harness contract covers all ACs of the spec, so
 * the platform must as well — per-AC checks bind to the spec-qualified ACs and G3 evaluates them (it was "no acceptance
 * criteria", blocked forever). The ACs come from the work item's spec_replay evidence.
 */
import type * as grpc from '@grpc/grpc-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jsonToStruct, structToJson } from '../src/grpc/codec.js';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('external spec: task without acceptance_refs proves all spec ACs', () => {
  let h: Harness;
  let work: grpc.Client; let evidence: grpc.Client;
  let wi = ''; let prj = '';
  const scope = () => ({ tenantId: h.tenantA, projectId: prj, principal: 'orchestrator', role: 'AGENT_ROLE_ORCHESTRATOR' });

  beforeAll(async () => {
    h = await startHarness();
    work = h.grpcClient('WorkService'); evidence = h.grpcClient('EvidenceService');
    prj = `p-${h.tenantA.slice(-8)}`;
    await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'P', projectId: prj } });
    wi = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'All ACs' } })).json.workItemId;
  });
  afterAll(async () => { await h?.close(); });

  it('G3 of the task covers AC-1 and AC-2 from spec_replay; per-AC checks bind to them', async () => {
    await h.call(evidence, 'Record', { scope: scope(), evidence: jsonToStruct({ kind: 'spec_replay', work_item_id: wi, spec_id: 'spec_all', spec_version: 1, tier: 'T1', ambiguity_score: 0.1, replay_score: 0.95, blocking_open_questions: 0, acceptance: ['AC-1', 'AC-2'] }) });
    expect(await h.call(evidence, 'EvaluateGates', { scope: scope(), workItemId: wi, gates: ['G1'] })).toMatchObject({ allPassed: true });
    const plan = structToJson(await h.call(work, 'UpsertPlan', { scope: scope(), workItemId: wi, descriptor: jsonToStruct({ work_item_id: wi, tier: 'T1', spec_id: 'spec_all', spec_version: 1, plan_hash: 'ph', tasks: [
      { id: 'D1', role: 'developer', title: 'implement everything', side_effect_class: 'SE2', ownership_paths: ['src/**'] },
    ] }) }));
    const task = (plan.task_ids as Record<string, string>).D1!;
    const check = (check_id: string, result: string, n: number) => h.call(evidence, 'Record', { scope: scope(), evidence: jsonToStruct({
      kind: 'check_result', task_id: task, work_item_id: wi, contract_hash: 'ch', produced_by: 'harness', session_id: 'hs', agent_run_id: 'ar', at: `2026-12-01T00:00:0${n}Z`,
      data: { check_id, result, tool_call_id: `c${n}`, capability: 'test.run' } }) });
    await check('unit:AC-1', 'passed', 1);
    const before = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: task, gates: ['G3'] });
    expect(before.gates[0]).toMatchObject({ gate: 'G3', status: 'blocked' });
    expect(before.gates[0].reasons.join(' ')).toMatch(/AC-2 unexamined/);
    await check('unit:AC-2', 'passed', 2);
    const after = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: task, gates: ['G3'] });
    expect(after).toMatchObject({ allPassed: true, gates: [{ gate: 'G3', status: 'passed' }] });
  });
});
