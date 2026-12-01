/** Architecture module — pure parts: model validation + canonical hashing, Mermaid rendering (escaping), version diff, AI draft decoding. */
import { describe, expect, it } from 'vitest';
import { fromProtoDraft, aiError } from '../src/architecture/ai.client.js';
import { diffElements, diffModels, diffVersions } from '../src/architecture/diff.js';
import { escapeLabel, renderMermaid, safeId } from '../src/architecture/mermaid.js';
import { DiagramModel, modelHash, needsApproval, normalizeModel, parseDiagrams, versionContentHash, adrContentHash } from '../src/architecture/model.js';
import { jsonToStruct } from '../src/grpc/codec.js';

const model = (over: Partial<DiagramModel> = {}): DiagramModel => DiagramModel.parse({
  nodes: [
    { id: 'ctr:platform', label: 'platform', type: 'container', technology: 'TypeScript / NestJS', group: 'control-plane' },
    { id: 'ctr:guard', label: 'guard', type: 'container', technology: 'Rust', group: 'execution-plane' },
    { id: 'ds:postgres', label: 'PostgreSQL', type: 'database' },
  ],
  edges: [
    { id: 'ctr:platform->ctr:guard', from: 'ctr:platform', to: 'ctr:guard', label: 'gRPC: GuardService' },
    { id: 'ctr:platform->ds:postgres', from: 'ctr:platform', to: 'ds:postgres', label: 'SQL' },
  ],
  ...over,
});

describe('diagram model', () => {
  it('fills defaults and validates references / duplicates', () => {
    const m = model();
    expect(m.nodes[0]!.attributes).toEqual({});
    expect(m.nodes[0]!.tags).toEqual([]);
    const bad = DiagramModel.safeParse({ nodes: [{ id: 'a', label: 'A' }, { id: 'a', label: 'A2' }], edges: [{ id: 'e', from: 'a', to: 'ghost' }] });
    expect(bad.success).toBe(false);
    const msgs = bad.success ? [] : bad.error.issues.map((i) => i.message);
    expect(msgs).toEqual(expect.arrayContaining(['duplicate node id a', 'edge e references unknown node ghost']));
  });
  it('rejects ids that could break out of a renderer', () => {
    expect(DiagramModel.safeParse({ nodes: [{ id: 'a"]; click a', label: 'x' }] }).success).toBe(false);
    expect(DiagramModel.safeParse({ nodes: [{ id: 'a b', label: 'x' }] }).success).toBe(false);
  });
  it('hash is independent of key / array order and of empty optional fields', () => {
    const a = model();
    const b = DiagramModel.parse({ attributes: {}, edges: [...a.edges].reverse(), nodes: [...a.nodes].reverse().map((n) => ({ ...n, description: '' })) });
    expect(modelHash(a)).toBe(modelHash(b));
    expect(normalizeModel(b).nodes.map((n) => n.id)).toEqual(['ctr:guard', 'ctr:platform', 'ds:postgres']);
    const c = model(); c.nodes[0]!.label = 'platform (BFF)';
    expect(modelHash(c)).not.toBe(modelHash(a));
  });
  it('parseDiagrams → BAD_INPUT with paths; content hash covers summary and diagram order', () => {
    expect(() => parseDiagrams([{ key: 'bad key!', kind: 'erd', title: 't', model: {} }])).toThrow(/invalid diagrams/);
    expect(() => parseDiagrams([{ key: 'k', kind: 'nope', title: 't', model: {} }])).toThrow(/kind/);
    expect(() => parseDiagrams([{ key: 'k', kind: 'erd', title: 't', model: {} }, { key: 'k', kind: 'api', title: 't', model: {} }])).toThrow(/duplicate diagram key/);
    const d = parseDiagrams([{ key: 'ctr', kind: 'c4_container', title: 'Containers', model: model() }, { key: 'e', kind: 'erd', title: 'ERD', model: {} }]);
    expect(d[0]!.modelHash).toMatch(/^[0-9a-f]{64}$/);
    expect(versionContentHash('s', d)).not.toBe(versionContentHash('s2', d));
    expect(versionContentHash('s', d)).not.toBe(versionContentHash('s', [...d].reverse()));
    expect(versionContentHash('s', d)).toBe(versionContentHash('s', parseDiagrams([{ key: 'ctr', kind: 'c4_container', title: 'Containers', model: model() }, { key: 'e', kind: 'erd', title: 'ERD', model: { nodes: [], edges: [] } }])));
  });
  it('approval threshold and ADR hash', () => {
    expect(['T0', 'T1', 'T2', 'T3', 'T4'].map(needsApproval)).toEqual([false, false, true, true, true]);
    const a = { title: 't', context: 'c', options: [], decision: 'd', consequences: 'x', supersedesAdrId: null };
    expect(adrContentHash(a)).toBe(adrContentHash({ ...a }));
    expect(adrContentHash(a)).not.toBe(adrContentHash({ ...a, decision: 'd2' }));
  });
});

describe('mermaid rendering', () => {
  it('renders each kind deterministically', () => {
    const c4 = renderMermaid('c4_container', model());
    expect(c4.split('\n')[0]).toBe('flowchart LR');
    expect(c4).toContain('subgraph');
    expect(c4).toContain('-->|"gRPC#58; GuardService"|');
    expect(c4).toMatch(/\[\("PostgreSQL"\)\]/);
    expect(renderMermaid('c4_container', model())).toBe(c4);
    expect(renderMermaid('deployment', model()).split('\n')[0]).toBe('flowchart TB');
    const seq = renderMermaid('sequence', DiagramModel.parse({
      nodes: [{ id: 'u', label: 'User', type: 'person' }, { id: 'api', label: 'API', type: 'participant' }],
      edges: [{ id: 'm2', from: 'api', to: 'u', label: 'ok', type: 'reply', order: 2 }, { id: 'm1', from: 'u', to: 'api', label: 'POST /reset', order: 1 }],
    }));
    const lines = seq.split('\n');
    expect(lines[0]).toBe('sequenceDiagram');
    expect(lines[1]).toMatch(/^ {2}actor p_u_/);
    expect(lines[3]).toMatch(/->>.*: POST \/reset$/);
    expect(lines[4]).toMatch(/-->>.*: ok$/);
    const erd = renderMermaid('erd', DiagramModel.parse({
      nodes: [{ id: 'table:core.projects', label: 'core.projects', type: 'table', attributes: { columns: [{ name: 'project_id', type: 'text', pk: true }, { name: 'tags', type: 'text[]' }] } },
        { id: 'table:core.tenants', label: 'core.tenants', type: 'table', attributes: { columns: [{ name: 'tenant_id', type: 'text', pk: true }] } }],
      edges: [{ id: 'fk:core.projects(tenant_id)->core.tenants', from: 'table:core.projects', to: 'table:core.tenants', type: 'fk', label: 'tenant_id' }],
    }));
    expect(erd).toContain('erDiagram');
    expect(erd).toContain('text project_id PK');
    expect(erd).toContain('text_array tags');
    expect(erd).toMatch(/\|\|--o\{/);
    const api = renderMermaid('api', DiagramModel.parse({
      nodes: [{ id: 'svc:msn.ai.v1.KnowledgeService', label: 'KnowledgeService', type: 'service', attributes: { rpcs: [{ name: 'Search', request: 'msn.ai.v1.SearchRequest', response: 'msn.ai.v1.SearchResult' }] } },
        { id: 'msg:msn.ai.v1.SearchRequest', label: 'SearchRequest', type: 'message', attributes: { fields: [{ name: 'query', type: 'string', number: 2 }] } }],
      edges: [{ id: 'req', from: 'svc:msn.ai.v1.KnowledgeService', to: 'msg:msn.ai.v1.SearchRequest', type: 'request' }],
    }));
    expect(api).toContain('<<service>>');
    expect(api).toContain('+Search(SearchRequest) SearchResult');
    expect(api).toContain('+string query');
  });
  it('model text cannot escape its label (untrusted content is data)', () => {
    const evil = 'x"] ; click n call evil()\n%%{init: {"theme":"dark"}}%%';
    expect(escapeLabel(evil)).not.toMatch(/["\n%[\]{}()]/);
    const out = renderMermaid('c4_context', DiagramModel.parse({ nodes: [{ id: 'a', label: evil, type: 'system', technology: '<img src=x onerror=1>' }], edges: [] }));
    const body = out.split('\n').slice(1);
    expect(body.length).toBe(1);
    expect(out).not.toContain('%%{');
    expect(out).not.toMatch(/^\s*click /m);
    expect(out).not.toContain('<img');
    expect(body[0]).toMatch(/^ {2}n_a_[0-9a-z]+\["[^"]*"\]$/);
    expect(safeId('a.b-c')).toMatch(/^n_a_b_c_[0-9a-z]+$/);
    expect(safeId('a.b')).not.toBe(safeId('a_b')); // sanitised ids stay unique
  });
});

describe('version diff', () => {
  it('reports added / removed / changed elements with changed fields', () => {
    const before = model();
    const after = DiagramModel.parse({
      nodes: [
        { ...before.nodes[0]!, technology: 'TypeScript / NestJS 11', attributes: { replicas: 2 } },
        before.nodes[2]!,
        { id: 'ctr:ai', label: 'ai', type: 'container', technology: 'Python' },
      ],
      edges: [before.edges[1]!, { id: 'ctr:platform->ctr:ai', from: 'ctr:platform', to: 'ctr:ai', label: 'gRPC: ArchitectureService' }],
    });
    const d = diffModels(normalizeModel(before), normalizeModel(after));
    expect(d.nodes.added.map((n) => n.id)).toEqual(['ctr:ai']);
    expect(d.nodes.removed.map((n) => n.id)).toEqual(['ctr:guard']);
    expect(d.nodes.changed).toEqual([expect.objectContaining({ id: 'ctr:platform', fields: ['attributes.replicas', 'technology'] })]);
    expect(d.nodes.unchanged).toBe(1);
    expect(d.edges.added.map((e) => e.id)).toEqual(['ctr:platform->ctr:ai']);
    expect(d.edges.removed.map((e) => e.id)).toEqual(['ctr:platform->ctr:guard']);
    expect(diffElements([{ id: 'a', v: 1 }], [{ id: 'a', v: 1 }])).toEqual({ added: [], removed: [], changed: [], unchanged: 1 });
  });
  it('diffs versions by diagram key: added / removed / changed / unchanged / kind change', () => {
    const m = normalizeModel(model());
    const m2 = normalizeModel(DiagramModel.parse({ ...m, nodes: m.nodes.filter((n) => n.id !== 'ds:postgres'), edges: m.edges.filter((e) => e.to !== 'ds:postgres') }));
    const v1 = { version: 1, summary: 'a', diagrams: [{ key: 'ctr', kind: 'c4_container' as const, title: 'C', model: m }, { key: 'same', kind: 'erd' as const, title: 'E', model: m }, { key: 'old', kind: 'api' as const, title: 'A', model: m }, { key: 'k', kind: 'api' as const, title: 'K', model: m }] };
    const v2 = { version: 2, summary: 'a', diagrams: [{ key: 'ctr', kind: 'c4_container' as const, title: 'C', model: m2 }, { key: 'same', kind: 'erd' as const, title: 'E', model: m }, { key: 'new', kind: 'sequence' as const, title: 'S', model: m }, { key: 'k', kind: 'erd' as const, title: 'K', model: m }] };
    const d = diffVersions(v1, v2);
    const st = Object.fromEntries(d.diagrams.map((x) => [`${x.key}:${x.kind}`, x.status]));
    expect(st).toEqual({ 'ctr:c4_container': 'changed', 'same:erd': 'unchanged', 'new:sequence': 'added', 'k:api': 'removed', 'k:erd': 'added', 'old:api': 'removed' });
    expect(d.totals.diagrams).toEqual({ added: 2, removed: 2, changed: 1 });
    expect(d.diagrams.find((x) => x.key === 'ctr')!.counts).toEqual({ nodes: { added: 0, removed: 1, changed: 0 }, edges: { added: 0, removed: 1, changed: 0 } });
    expect(d.identical).toBe(false);
    expect(diffVersions(v1, { ...v1, version: 3 }).identical).toBe(true);
    expect(diffVersions(v1, { ...v1, version: 3, summary: 'b' })).toMatchObject({ identical: false, summaryChanged: true });
  });
});

describe('AI client decoding', () => {
  it('decodes a proto draft (Struct models) and maps gRPC errors without fallback', () => {
    const d = fromProtoDraft({ diagrams: [{ key: 'erd', kind: 'erd', title: 'ERD', model: jsonToStruct({ nodes: [{ id: 'table:a.b', label: 'a.b', type: 'table', attributes: { columns: [{ name: 'x', pk: true }] } }], edges: [] }), mermaid: 'erDiagram', sources: ['db/x.sql'] }],
      links: [{ componentKey: 'table:a.b', repo: 'r', paths: ['db/x.sql'], source: '' }], generator: 'repo-extractors@1' });
    expect(d.diagrams[0]!.model).toEqual({ nodes: [{ id: 'table:a.b', label: 'a.b', type: 'table', attributes: { columns: [{ name: 'x', pk: true }] } }], edges: [] });
    expect(d.links[0]).toEqual({ componentKey: 'table:a.b', repo: 'r', paths: ['db/x.sql'], owners: [], source: 'extractor' });
    expect(parseDiagrams(d.diagrams.map((x) => ({ ...x })))[0]!.kind).toBe('erd');
    expect(aiError({ code: 14, details: 'connect failed' })).toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
    expect(aiError({ code: 3, details: 'unknown repo' })).toMatchObject({ code: 'BAD_INPUT' });
    expect(aiError({ code: 4 })).toMatchObject({ code: 'TIMEOUT' });
  });
});
