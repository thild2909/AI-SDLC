/**
 * Deterministic Mermaid rendering of a diagram model (the stored `mermaid` of every diagram version is produced here,
 * so all versions — manual, repo-generated or agent-drafted — render the same way). Model text is UNTRUSTED: every label
 * is reduced to a single line, stripped of control characters and Mermaid-significant characters are entity-escaped
 * inside a quoted label, so text can never close the label, add a `click` callback or an `%%{init}%%` directive.
 */
import type { DiagramKind, DiagramModel, DiagramNode } from './model.js';

const ENTITIES: Record<string, string> = { '&': '#amp;', '"': '#quot;', '<': '#lt;', '>': '#gt;' };

/** Text inside a double-quoted Mermaid label (single pass: every Mermaid-significant character becomes an entity). */
export function escapeLabel(s: string | undefined, max = 200): string {
  const one = String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return one.replace(/[&"<>%`[\]{}()|;#:]/g, (c) => ENTITIES[c] ?? `#${c.charCodeAt(0)};`);
}

/** Mermaid identifiers: [A-Za-z0-9_] only; a stable short hash suffix keeps sanitised ids unique. */
export function safeId(id: string, prefix = 'n'): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  const base = id.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 48) || 'x';
  return `${prefix}_${base}_${h.toString(36)}`;
}

const nodeText = (n: DiagramNode) => {
  const parts = [escapeLabel(n.label)];
  if (n.technology) parts.push(`#91;${escapeLabel(n.technology, 80)}#93;`);
  return parts.join('<br/>');
};

function shape(n: DiagramNode): [string, string] {
  switch (n.type) {
    case 'person': return ['((', '))'];
    case 'database': case 'datastore': case 'table': return ['[(', ')]'];
    case 'queue': return ['[[', ']]'];
    case 'external': case 'external_system': return ['[/', '/]'];
    case 'process': return ['(', ')'];
    default: return ['[', ']'];
  }
}

function flowchart(model: DiagramModel, dir: 'LR' | 'TB'): string {
  const lines = [`flowchart ${dir}`];
  const groups = new Map<string, DiagramNode[]>();
  const loose: DiagramNode[] = [];
  for (const n of model.nodes) { if (n.group) { const g = groups.get(n.group) ?? []; g.push(n); groups.set(n.group, g); } else loose.push(n); }
  const decl = (n: DiagramNode, indent: string) => { const [a, b] = shape(n); return `${indent}${safeId(n.id)}${a}"${nodeText(n)}"${b}`; };
  for (const n of loose) lines.push(decl(n, '  '));
  for (const [g, ns] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  subgraph ${safeId(g, 'g')}["${escapeLabel(g)}"]`);
    for (const n of ns) lines.push(decl(n, '    '));
    lines.push('  end');
  }
  for (const e of model.edges) {
    const arrow = e.type === 'async' || e.type === 'flow_async' ? '-.->' : '-->';
    lines.push(e.label ? `  ${safeId(e.from)} ${arrow}|"${escapeLabel(e.label, 120)}"| ${safeId(e.to)}` : `  ${safeId(e.from)} ${arrow} ${safeId(e.to)}`);
  }
  const ext = model.nodes.filter((n) => n.type === 'external' || n.type === 'external_system' || n.tags.includes('external')).map((n) => safeId(n.id));
  const proposed = model.nodes.filter((n) => n.tags.includes('proposed')).map((n) => safeId(n.id));
  if (ext.length) { lines.push('  classDef external stroke-dasharray: 4 3'); lines.push(`  class ${ext.join(',')} external`); }
  if (proposed.length) { lines.push('  classDef proposed stroke-width:2px,stroke-dasharray: 2 2'); lines.push(`  class ${proposed.join(',')} proposed`); }
  return lines.join('\n');
}

function sequence(model: DiagramModel): string {
  const lines = ['sequenceDiagram'];
  for (const n of model.nodes) lines.push(`  ${n.type === 'person' ? 'actor' : 'participant'} ${safeId(n.id, 'p')} as ${escapeLabel(n.label)}`);
  const msgs = [...model.edges].sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));
  for (const e of msgs) {
    const arrow = e.type === 'reply' ? '-->>' : e.type === 'async' ? '-)' : '->>';
    lines.push(`  ${safeId(e.from, 'p')}${arrow}${safeId(e.to, 'p')}: ${escapeLabel(e.label ?? e.type ?? 'call', 160) || 'call'}`);
  }
  return lines.join('\n');
}

interface Column { name?: unknown; type?: unknown; pk?: unknown; nullable?: unknown }
const word = (s: unknown) => String(s ?? '').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60) || 'x';

function erd(model: DiagramModel): string {
  const lines = ['erDiagram'];
  for (const n of model.nodes) {
    const cols = Array.isArray(n.attributes.columns) ? (n.attributes.columns as Column[]) : [];
    lines.push(`  ${safeId(n.id, 't')}["${escapeLabel(n.label)}"] {`);
    for (const c of cols.slice(0, 200)) lines.push(`    ${word(String(c.type ?? 'unknown').replace(/\[\]$/, '_array'))} ${word(c.name)}${c.pk === true ? ' PK' : ''}`);
    lines.push('  }');
  }
  for (const e of model.edges) {
    lines.push(`  ${safeId(e.to, 't')} ||--o{ ${safeId(e.from, 't')} : "${escapeLabel(e.label ?? 'fk', 80)}"`);
  }
  return lines.join('\n');
}

interface Rpc { name?: unknown; request?: unknown; response?: unknown; clientStreaming?: unknown; serverStreaming?: unknown }
interface Field { name?: unknown; type?: unknown }
function api(model: DiagramModel): string {
  const lines = ['classDiagram'];
  for (const n of model.nodes) {
    lines.push(`  class ${safeId(n.id, 'c')}["${escapeLabel(n.label)}"] {`);
    if (n.type === 'service') {
      lines.push('    <<service>>');
      for (const r of (Array.isArray(n.attributes.rpcs) ? (n.attributes.rpcs as Rpc[]) : []).slice(0, 200)) {
        lines.push(`    +${word(r.name)}(${r.clientStreaming === true ? 'stream ' : ''}${word(String(r.request ?? '').split('.').pop())}) ${r.serverStreaming === true ? 'stream_' : ''}${word(String(r.response ?? '').split('.').pop())}`);
      }
    } else {
      if (n.type === 'enum') lines.push('    <<enumeration>>');
      for (const f of (Array.isArray(n.attributes.fields) ? (n.attributes.fields as Field[]) : []).slice(0, 200)) lines.push(`    +${word(String(f.type ?? '').split('.').pop())} ${word(f.name)}`);
    }
    lines.push('  }');
  }
  for (const e of model.edges) {
    const rel = e.type === 'field' ? '*--' : '-->';
    lines.push(`  ${safeId(e.from, 'c')} ${rel} ${safeId(e.to, 'c')}${e.label || e.type ? ` : ${escapeLabel(e.label ?? e.type, 60) || 'uses'}` : ''}`);
  }
  return lines.join('\n');
}

export function renderMermaid(kind: DiagramKind, model: DiagramModel): string {
  switch (kind) {
    case 'sequence': return sequence(model);
    case 'erd': return erd(model);
    case 'api': return api(model);
    case 'deployment': return flowchart(model, 'TB');
    default: return flowchart(model, 'LR');
  }
}
