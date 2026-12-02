import { describe, expect, it } from 'vitest';
import { computeProfileHash, sealDescriptor } from '../src/work/descriptor.js';
import { orchestratorPlanToDescriptor } from '../src/lifecycle/lifecycle.service.js';

/** Tasks carry a human description (what / why / done when) from the AI planner to the console; it never moves the seal. */
describe('task description', () => {
  const tasks = [
    { id: 'T-contract', role: 'architect', title: 'Define the interface contract', side_effect_class: 'SE0', acceptance_refs: ['AC-1'], output_contract: 'contract://wi/x',
      description: '  Designs the API the other tasks build on. Why: it delivers AC-1. Done when the contract is written.  ' },
    { id: 'T-impl', role: 'backend', title: 'Implement the reset API', side_effect_class: 'SE1', depends_on: ['T-contract'], acceptance_refs: ['AC-1'] },
  ];
  const desc = orchestratorPlanToDescriptor('t1', 'wi_1', { spec_id: 'sp', spec_version: 1 }, tasks);

  it('the orchestrator plan carries the description (trimmed); a task without one has none', () => {
    expect(desc.nodes[0]!.description).toBe('Designs the API the other tasks build on. Why: it delivers AC-1. Done when the contract is written.');
    expect(desc.nodes[1]!.description).toBeUndefined();
  });

  it('adding or rewording a description does not change the profile hash', () => {
    const bare = { ...desc, nodes: desc.nodes.map(({ description: _d, ...n }) => n) };
    expect(computeProfileHash(desc)).toBe(computeProfileHash(bare));
    const sealed = sealDescriptor(desc);
    expect(() => sealDescriptor({ ...sealed, nodes: sealed.nodes.map((n) => ({ ...n, description: 'reworded' })) })).not.toThrow();
    expect(() => sealDescriptor({ ...sealed, nodes: sealed.nodes.map((n) => ({ ...n, title: 'edited' })) })).toThrow(/profileHash mismatch/);
  });
});
