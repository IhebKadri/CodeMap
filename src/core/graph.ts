import { Edge, FileNode, ModuleInfo, ProjectGraph, RawFile, SymNode, SymKind } from './types';
import { Resolver } from './resolver';

const CALLABLE = new Set<SymKind>(['function', 'method', 'class', 'struct']);
const TYPEISH = new Set<SymKind>(['class', 'interface', 'struct', 'trait', 'enum', 'type']);
const NOISY = new Set(['main', 'init', 'run', 'get', 'set', 'add', 'map', 'log', 'put', 'new', 'open', 'close', 'read', 'write', 'test', 'start', 'stop', 'size', 'data', 'name', 'value', 'update', 'create', 'delete', 'find', 'print', 'toString', 'equals', 'hashCode']);

export interface BuildInput {
  root: string; name: string; raws: Map<string, RawFile>;
  meta: Map<string, { size: number; hash: string }>;
  readme: string; manifests: Record<string, string>; stats: ProjectGraph['stats'];
}

export function buildGraph(inp: BuildInput): ProjectGraph {
  const { raws } = inp;
  const files = new Map<string, FileNode>(); const symbols = new Map<string, SymNode>();
  const modOf = assignModules([...raws.keys()]);
  const langs: Record<string, number> = {};
  for (const [id, raw] of raws) {
    const fn: FileNode = {
      id, lang: raw.lang, loc: raw.loc, size: inp.meta.get(id)?.size ?? 0, hash: inp.meta.get(id)?.hash ?? '',
      module: modOf.get(id)!, folder: id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '', rank: 0,
      symbols: [], imports: [], typeImports: [], importedBy: [], external: [], headerDoc: raw.headerDoc, terms: raw.terms,
    };
    langs[raw.lang] = (langs[raw.lang] ?? 0) + 1;
    for (const s of raw.symbols) {
      const qname = s.parent ? `${s.parent}.${s.name}` : s.name;
      const node: SymNode = { id: `${id}#${qname}:${s.line}`, fileId: id, name: s.name, qname, kind: s.kind, line: s.line, endLine: s.endLine, signature: s.signature, doc: s.doc, exported: s.exported, terms: s.terms };
      fn.symbols.push(node); symbols.set(node.id, node);
    }
    files.set(id, fn);
  }

  // imports
  const resolver = new Resolver(inp.root, raws);
  const external = new Map<string, number>();
  const fileEdges: Edge[] = [];
  for (const [id, raw] of raws) {
    const fn = files.get(id)!; const r = resolver.resolve(id, raw);
    fn.imports = r.files.filter((f) => files.has(f)); fn.typeImports = r.typeOnly.filter((f) => files.has(f)); fn.external = r.external;
    for (const e of r.external) external.set(e, (external.get(e) ?? 0) + 1);
    for (const t of fn.imports) { fileEdges.push({ s: id, t, type: 'imports', w: 1, conf: fn.typeImports.includes(t) ? 'low' : 'high' }); files.get(t)!.importedBy.push(id); }
  }

  // symbol edges
  const nameIndex = new Map<string, SymNode[]>();
  for (const s of symbols.values()) {
    if (!CALLABLE.has(s.kind) && !TYPEISH.has(s.kind)) continue;
    (nameIndex.get(s.name) ?? nameIndex.set(s.name, []).get(s.name)!).push(s);
  }
  const symOut = new Map<string, Edge[]>(); const symIn = new Map<string, Edge[]>();
  const fileCall = new Map<string, number>();
  const addEdge = (e: Edge) => {
    (symOut.get(e.s) ?? symOut.set(e.s, []).get(e.s)!).push(e);
    (symIn.get(e.t) ?? symIn.set(e.t, []).get(e.t)!).push(e);
    const sf = symbols.get(e.s)!.fileId; const tf = symbols.get(e.t)!.fileId;
    if (sf !== tf && e.type === 'calls') fileCall.set(`${sf}\u0000${tf}`, (fileCall.get(`${sf}\u0000${tf}`) ?? 0) + 1);
  };
  const resolveName = (fromFile: FileNode, self: SymNode | undefined, name: string, typeOnly: boolean): { t: SymNode; conf: 'high' | 'low' }[] => {
    let cands = nameIndex.get(name); if (!cands) return [];
    if (typeOnly) cands = cands.filter((c) => TYPEISH.has(c.kind)); else cands = cands.filter((c) => CALLABLE.has(c.kind));
    cands = cands.filter((c) => c !== self);
    if (!cands.length) return [];
    const local = cands.filter((c) => c.fileId === fromFile.id);
    if (local.length) return local.slice(0, 2).map((t) => ({ t, conf: 'high' as const }));
    const imported = new Set(fromFile.imports);
    const imp = cands.filter((c) => imported.has(c.fileId));
    if (imp.length === 1) return [{ t: imp[0], conf: NOISY.has(name.toLowerCase()) ? 'low' : 'high' }];
    if (imp.length > 1 && imp.length <= 3) return imp.map((t) => ({ t, conf: 'low' as const }));
    if (!imp.length && cands.length === 1 && name.length >= 4 && !NOISY.has(name.toLowerCase())) return [{ t: cands[0], conf: 'low' }];
    return [];
  };
  for (const [id, raw] of raws) {
    const fn = files.get(id)!;
    raw.symbols.forEach((rs, i) => {
      const self = fn.symbols[i]; const seen = new Set<string>();
      for (const c of rs.calls) for (const r of resolveName(fn, self, c, false)) {
        if (seen.has(r.t.id)) continue; seen.add(r.t.id);
        addEdge({ s: self.id, t: r.t.id, type: 'calls', w: 1, conf: r.conf });
      }
      for (const c of rs.inherits) for (const r of resolveName(fn, self, c, true)) {
        if (seen.has('x' + r.t.id)) continue; seen.add('x' + r.t.id);
        addEdge({ s: self.id, t: r.t.id, type: 'extends', w: 1, conf: r.conf });
      }
    });
  }
  for (const [k, w] of fileCall) { const [s, t] = k.split('\u0000'); fileEdges.push({ s, t, type: 'calls', w, conf: 'high' }); }

  // rank + modules + entry points
  pageRank(files, fileEdges);
  const modules = new Map<string, ModuleInfo>();
  for (const f of files.values()) {
    const m = modules.get(f.module) ?? modules.set(f.module, { id: f.module, files: [], loc: 0, rank: 0 }).get(f.module)!;
    m.files.push(f.id); m.loc += f.loc; m.rank += f.rank;
  }
  const entry = [...files.values()]
    .filter((f) => f.id.split('/').length <= 4 && (/^(main|index|app|server|cli|__main__|manage|program|cmd|extension|lib)\.\w+$/i.test(f.id.split('/').pop()!) || (f.importedBy.length === 0 && f.imports.length >= 3)))
    .sort((a, b) => (b.imports.length + b.rank * 100) - (a.imports.length + a.rank * 100)).slice(0, 8).map((f) => f.id);

  return {
    root: inp.root, name: inp.name, files, symbols, fileEdges, symOut, symIn,
    modules: [...modules.values()].sort((a, b) => b.rank - a.rank), entryPoints: entry,
    langs, external, readme: inp.readme, manifests: inp.manifests, stats: inp.stats,
  };
}

function pageRank(files: Map<string, FileNode>, edges: Edge[]): void {
  const ids = [...files.keys()]; const n = ids.length; if (!n) return;
  const idx = new Map(ids.map((id, i) => [id, i]));
  const out: { t: number; w: number }[][] = ids.map(() => []);
  for (const e of edges) {
    const a = idx.get(e.s), b = idx.get(e.t); if (a === undefined || b === undefined) continue;
    out[a].push({ t: b, w: e.type === 'imports' ? 1 : 0.5 * Math.min(e.w, 4) });
  }
  let r = new Float64Array(n).fill(1 / n);
  for (let it = 0; it < 30; it++) {
    const nr = new Float64Array(n).fill(0.15 / n); let dangling = 0;
    for (let i = 0; i < n; i++) {
      const tot = out[i].reduce((s, x) => s + x.w, 0);
      if (!tot) { dangling += r[i]; continue; }
      for (const x of out[i]) nr[x.t] += 0.85 * r[i] * (x.w / tot);
    }
    const add = (0.85 * dangling) / n; for (let i = 0; i < n; i++) nr[i] += add;
    r = nr;
  }
  let max = 0;
  for (let i = 0; i < r.length; i++) if (r[i] > max) max = r[i];
  if (!max) max = 1;
  ids.forEach((id, i) => { files.get(id)!.rank = r[i] / max; });
}

export function assignModules(ids: string[]): Map<string, string> {
  const res = new Map<string, string>(); if (!ids.length) return res;
  let prefix = '';
  for (let depth = 0; depth < 4; depth++) {
    const under = ids.filter((x) => !prefix || x.startsWith(prefix + '/'));
    const counts = new Map<string, number>(); let deeper = 0;
    for (const x of under) {
      const rest = prefix ? x.slice(prefix.length + 1) : x; const i = rest.indexOf('/');
      if (i > 0) { const seg = rest.slice(0, i); counts.set(seg, (counts.get(seg) ?? 0) + 1); deeper++; }
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] / ids.length > 0.8 && counts.size < 6 && deeper === top[1]) prefix = prefix ? `${prefix}/${top[0]}` : top[0]; else break;
  }
  for (const x of ids) {
    if (prefix && x.startsWith(prefix + '/')) {
      const rest = x.slice(prefix.length + 1); const i = rest.indexOf('/');
      res.set(x, i > 0 ? `${prefix}/${rest.slice(0, i)}` : prefix);
    } else { const i = x.indexOf('/'); res.set(x, i > 0 ? x.slice(0, i) : '(root)'); }
  }
  return res;
}

/** Shortest call/extends path between two symbols (BFS, bidirectional-agnostic: follows outgoing edges). */
export function findPath(g: ProjectGraph, from: string, to: string, maxDepth = 6): string[] | undefined {
  if (from === to) return [from];
  const prev = new Map<string, string>([[from, '']]); let frontier = [from];
  for (let d = 0; d < maxDepth && frontier.length; d++) {
    const next: string[] = [];
    for (const u of frontier) for (const e of g.symOut.get(u) ?? []) {
      if (e.type !== 'calls' || prev.has(e.t)) continue;
      prev.set(e.t, u);
      if (e.t === to) { const p = [to]; let c = u; while (c) { p.unshift(c); c = prev.get(c)!; } return p; }
      next.push(e.t);
    }
    frontier = next;
  }
  return undefined;
}
