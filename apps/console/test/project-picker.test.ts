import { describe, expect, it } from 'vitest';
import { projectPickerSections } from '../lib/project-picker';

const projects = [
  { projectId: 'a', name: 'Zeta portal' },
  { projectId: 'b', name: 'Đơn hàng' },
  { projectId: 'c', name: 'Alpha API' },
];

describe('projectPickerSections', () => {
  it('pinned first in pin order, then the rest by name; unknown pins ignored', () => {
    const s = projectPickerSections(projects, ['b', 'gone', 'a']);
    expect(s.pinned.map((p) => p.projectId)).toEqual(['b', 'a']);
    expect(s.others.map((p) => p.projectId)).toEqual(['c']);
  });
  it('search narrows both sections, accent-insensitive', () => {
    const s = projectPickerSections(projects, ['b'], 'don');
    expect(s.pinned.map((p) => p.projectId)).toEqual(['b']);
    expect(s.others).toEqual([]);
    expect(projectPickerSections(projects, ['b'], 'api').others.map((p) => p.projectId)).toEqual(['c']);
  });
});
