/** Minimal HTML parser for graders (no dependencies): elements, attributes, text; enough for markup assertions. */
export interface El {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
  parent: El | null;
}
export type Node = El | string;

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style']);

export function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|#39|apos|nbsp);/gi, (_, e: string) => {
    const l = e.toLowerCase();
    if (l.startsWith('#x')) return String.fromCodePoint(parseInt(l.slice(2), 16));
    if (l.startsWith('#')) return String.fromCodePoint(Number(l.slice(1)));
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[l] ?? _;
  });
}

export function parse(html: string): El {
  const root: El = { tag: '#root', attrs: {}, children: [], parent: null };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>|([^<]+|<)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[1]) {
      const tag = m[1].toLowerCase();
      let n: El | null = cur;
      while (n && n.tag !== tag) n = n.parent;
      if (n && n.parent) cur = n.parent;
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs: Record<string, string> = {};
      const ar = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let a: RegExpExecArray | null;
      while ((a = ar.exec(m[3] ?? ''))) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
      const el: El = { tag, attrs, children: [], parent: cur };
      cur.children.push(el);
      if (RAW.has(tag)) {
        const end = html.toLowerCase().indexOf(`</${tag}`, re.lastIndex);
        const stop = end < 0 ? html.length : end;
        el.children.push(html.slice(re.lastIndex, stop));
        re.lastIndex = stop;
      } else if (!VOID.has(tag) && !m[4]) cur = el;
    } else if (m[5] !== undefined && !m[0].startsWith('<!')) {
      cur.children.push(decode(m[5]));
    }
  }
  return root;
}

export function all(root: El, pred: (e: El) => boolean = () => true): El[] {
  const out: El[] = [];
  const visit = (e: El) => {
    for (const c of e.children) {
      if (typeof c === 'string') continue;
      if (pred(c)) out.push(c);
      visit(c);
    }
  };
  visit(root);
  return out;
}

export const byTag = (root: El, tag: string) => all(root, (e) => e.tag === tag);
export const byId = (root: El, id: string) => all(root, (e) => e.attrs.id === id)[0];
export const hasClass = (e: El, c: string) => (e.attrs.class ?? '').split(/\s+/).includes(c);
export const byClass = (root: El, c: string) => all(root, (e) => hasClass(e, c));
export const byAttr = (root: El, name: string, value?: string) =>
  all(root, (e) => name in e.attrs && (value === undefined || e.attrs[name] === value));

export function text(e: Node): string {
  if (typeof e === 'string') return e;
  if (e.tag === 'script' || e.tag === 'style') return '';
  return e.children.map(text).join('');
}
export const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

export function closest(e: El, pred: (x: El) => boolean): El | null {
  let n: El | null = e;
  while (n) {
    if (pred(n)) return n;
    n = n.parent;
  }
  return null;
}
