import { describe, expect, it } from 'vitest';
import { canvasPages, codeFiles, dashTabs, dsSections, viewOf } from '../components/deliverables/viewer';

const base = { kind: 'x', state: 'ready' };

describe('viewOf', () => {
  it('uses the platform view, else falls back by format', () => {
    expect(viewOf({ ...base, view: 'canvas' })).toBe('canvas');
    expect(viewOf({ ...base, view: 'bogus', format: 'mermaid' })).toBe('diagram');
    expect(viewOf({ ...base, format: 'html' })).toBe('html');
    expect(viewOf({ ...base })).toBe('document');
  });
});

describe('viewData readers are defensive', () => {
  it('canvas: drops screens without html, defaults names', () => {
    const p = canvasPages({ ...base, viewData: { pages: [{ screens: [{ html: '<p/>' }, { name: 'empty' }] }, { name: 'none', screens: [] }, 'junk'] } });
    expect(p).toEqual([{ name: 'Page 1', screens: [{ id: 'screen-1', name: 'Screen 1', group: undefined, width: undefined, height: undefined, html: '<p/>' }] }]);
  });
  it('design system, dashboard and code', () => {
    expect(dsSections({ ...base, viewData: { sections: [{ key: 'colors', title: 'Colors', tokens: [{ name: 'brand', value: '#d97757' }, {}] }] } })[0]!.tokens).toHaveLength(1);
    const t = dashTabs({ ...base, viewData: { tabs: [{ key: 'o', title: 'Overview', tiles: [{ label: 'Pass', value: 9, tone: 'ok' }, { label: 'x', value: '1', tone: 'evil' }], series: [{ title: 's', points: [{ x: 'a', y: 1 }, { x: 'b', y: 'NaN' }] }] }] } });
    expect(t[0]!.tiles).toEqual([{ label: 'Pass', value: '9', note: undefined, tone: 'ok' }, { label: 'x', value: '1', note: undefined, tone: undefined }]);
    expect(t[0]!.series![0]!.points).toEqual([{ x: 'a', y: 1 }]);
    expect(codeFiles({ ...base, viewData: { files: [{ path: 'a.ts', status: 'added', diff: '+x' }, { status: 'weird' }] } }).files.map((f) => f.status)).toEqual(['added', undefined]);
    expect(canvasPages({ ...base, viewData: null })).toEqual([]);
  });
});
