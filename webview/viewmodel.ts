import type { GEdge, GFile, SymPayload } from '../src/ext/protocol';
import { compileText, defaultFilters, FilterState, LayoutMode, TEST_PATH } from './filters';

export interface NodeDef {
  id: string; label: string; kind: 'dir-open' | 'dir-closed' | 'file' | 'symbol'; parent?: string; treeParent?: string;
  module?: string; lang?: string; rank?: number; loc?: number; size: number; count?: number; symKind?: string; exported?: boolean;
  fileId?: string; desc?: string; roles?: string[]; folder?: string; imp?: number;
}
export interface EdgeDef { id: string; s: string; t: string; type: 'imports' | 'calls' | 'extends' | 'contains'; w: number; conf?: string; ripple?: boolean }
export interface ImpactView { levels: Map<string, number>; symLevels: Map<string, number>; maxShown: number; only: boolean; layout: 'ripple' | 'layers' }
export interface Built { nodes: NodeDef[]; edges: EdgeDef[]; shown: { files: number; total: number; edges: number } }

/** DOM-free model of what is visible: filters → folder collapsing → symbol expansion. */
export class ViewModel {
  files = new Map<string, GFile>(); edges: GEdge[] = [];
  collapsed = new Set<string>(); expanded = new Set<string>(); sym = new Map<string, SymPayload>();
  filters: FilterState = defaultFilters(); mode: LayoutMode = 'layers'; impact: ImpactView | null = null;
  private anc = new Map<string, string[]>(); private dirFiles = new Map<string, number>(); private rankCut = 0;
  private adj = new Map<string, { out: string[]; in: string[] }>();

  setData(files: GFile[], edges: GEdge[]) {
    this.files = new Map(files.map((f) => [f.id, f])); this.edges = edges; this.anc.clear(); this.dirFiles.clear(); this.adj.clear();
    for (const f of files) {
      const parts = f.id.split('/'); parts.pop(); const a: string[] = [];
      for (let i = 0; i < parts.length; i++) { const p = parts.slice(0, i + 1).join('/'); a.push(p); this.dirFiles.set(p, (this.dirFiles.get(p) ?? 0) + 1); }
      this.anc.set(f.id, a); this.adj.set(f.id, { out: [], in: [] });
    }
    for (const e of edges) { this.adj.get(e.s)?.out.push(e.t); this.adj.get(e.t)?.in.push(e.s); }
    for (const id of [...this.expanded]) if (!this.files.has(id)) this.expanded.delete(id);
    for (const id of [...this.sym.keys()]) if (!this.files.has(id)) this.sym.delete(id);
    this.updateRankCut();
  }
  private updateRankCut() {
    const r = [...this.files.values()].map((f) => f.rank).sort((a, b) => b - a);
    const keep = Math.max(Math.min(r.length, 8), Math.ceil((r.length * this.filters.topPercent) / 100));
    this.rankCut = this.filters.topPercent >= 100 || !r.length ? -1 : r[Math.max(0, keep - 1)];
  }
  setFilters(f: FilterState) { this.filters = f; this.updateRankCut(); }
  ancestors(fileId: string): string[] { return this.anc.get(fileId) ?? []; }

  /** Files that survive every static filter and the focus neighbourhood. */
  visibleFiles(): Set<string> {
    const f = this.filters; const inc = compileText(f.include); const exc = compileText(f.exclude);
    const hl = new Set(f.hiddenLangs); const hm = new Set(f.hiddenModules); const out = new Set<string>();
    for (const x of this.files.values()) {
      if (hl.has(x.lang) || hm.has(x.module) || x.loc < f.minLoc) continue;
      if (f.hideTests && TEST_PATH.test(x.id)) continue;
      if (inc && !inc(x.id)) continue; if (exc && exc(x.id)) continue;
      if (this.rankCut >= 0 && x.rank < this.rankCut && f.focus?.id !== x.id) continue;
      out.add(x.id);
    }
    if (this.impact?.only) for (const id of [...out]) { const l = this.impact.levels.get(id); if (l === undefined || l > this.impact.maxShown) out.delete(id); }
    if (f.focus && this.files.has(f.focus.id)) {
      const keep = new Set([f.focus.id]); let frontier = [f.focus.id];
      for (let d = 0; d < f.focus.depth; d++) {
        const next: string[] = [];
        for (const id of frontier) { const a = this.adj.get(id)!; for (const n of [...(f.focus.dir !== 'in' ? a.out : []), ...(f.focus.dir !== 'out' ? a.in : [])]) if (!keep.has(n)) { keep.add(n); next.push(n); } }
        frontier = next;
      }
      for (const id of [...out]) if (!keep.has(id)) out.delete(id);
      out.add(f.focus.id);
    }
    return out;
  }

  rep(fileId: string): string {
    for (const d of this.ancestors(fileId)) if (this.collapsed.has(d)) return 'd:' + d;
    return 'f:' + fileId;
  }
  repSymbol(symId: string): string {
    const fileId = symId.slice(0, symId.indexOf('#'));
    return this.expanded.has(fileId) && this.rep(fileId) === 'f:' + fileId && this.sym.get(fileId)?.symbols.some((s) => s.id === symId) ? 's:' + symId : this.rep(fileId);
  }
  /** Collapse folders at the deepest level that keeps the visible node count under `max`. */
  autoCollapse(max = 120) {
    this.collapsed.clear(); const vis = this.visibleFiles(); if (vis.size <= max) return;
    const depthOf = (d: string) => d.split('/').length; const dirs = [...this.dirFiles.keys()]; const maxDepth = Math.max(1, ...dirs.map(depthOf));
    let best = 1;
    for (let lim = maxDepth; lim >= 1; lim--) {
      const reps = new Set<string>(); for (const id of vis) { const a = this.ancestors(id); reps.add(a.length >= lim ? 'd:' + a[lim - 1] : 'f:' + id); }
      if (reps.size <= max) { best = lim; break; }
    }
    for (const d of dirs) if (depthOf(d) === best) this.collapsed.add(d);
  }
  reveal(fileId: string) { for (const d of this.ancestors(fileId)) this.collapsed.delete(d); }
  collapseAll() { for (const d of this.dirFiles.keys()) if (!d.includes('/')) this.collapsed.add(d); }
  expandAllFolders() { this.collapsed.clear(); }
  filesUnder(dir: string): GFile[] { return [...this.files.values()].filter((f) => f.id.startsWith(dir + '/')); }

  build(): Built {
    const flt = this.filters; const vis = this.visibleFiles(); const mode = this.mode; const compound = mode === 'groups';
    const base = (p: string) => p.split('/').pop()!;
    const leaves = new Map<string, NodeDef>(); const counts = new Map<string, number>(); const closedLoc = new Map<string, number>(); const closedImp = new Map<string, number>(); const imp = this.impact;
    for (const id of vis) {
      const f = this.files.get(id)!; const r = this.rep(id);
      if (r.startsWith('d:')) { counts.set(r, (counts.get(r) ?? 0) + 1); closedLoc.set(r, (closedLoc.get(r) ?? 0) + f.loc); const il = imp?.levels.get(id); if (il !== undefined) closedImp.set(r, Math.min(closedImp.get(r) ?? 99, il)); continue; }
      leaves.set(r, { id: r, label: base(id), kind: 'file', module: f.module, lang: f.lang, rank: f.rank, loc: f.loc, size: 18, fileId: id, desc: f.desc, roles: f.roles, folder: this.ancestors(id).slice(-1)[0], imp: imp?.levels.get(id) });
    }
    const edges = new Map<string, EdgeDef>();
    const bump = (s: string, t: string, type: EdgeDef['type'], w: number, conf?: string) => {
      const k = `${s}>${t}:${type}`; const c = edges.get(k); if (c) c.w += w; else edges.set(k, { id: 'e:' + k, s, t, type, w, conf });
    };
    for (const e of this.edges) {
      if (!vis.has(e.s) || !vis.has(e.t) || !flt.relations[e.type]) continue;
      if (e.type === 'calls' && (this.expanded.has(e.s) || this.expanded.has(e.t))) continue;
      const a = this.rep(e.s), b = this.rep(e.t); if (a !== b) bump(a, b, e.type, e.w);
    }
    const symNodes: NodeDef[] = [];
    for (const fileId of this.expanded) {
      const sp = this.sym.get(fileId); const f = this.files.get(fileId); const r = 'f:' + fileId;
      if (!sp || !f || !leaves.has(r)) continue;
      for (const s of sp.symbols) {
        if (imp && !imp.symLevels.has(s.id)) continue;
        if (flt.symbolKinds[s.kind] === false || (flt.exportedOnly && !s.exported)) continue;
        symNodes.push({ id: 's:' + s.id, label: s.name, kind: 'symbol', module: f.module, lang: f.lang, size: 11, symKind: s.kind, exported: s.exported, fileId, desc: s.desc, parent: compound ? r : undefined, treeParent: r, imp: imp?.symLevels.get(s.id) });
      }
    }
    const symIds = new Set(symNodes.map((n) => n.id));
    const symRep = (id: string) => { const fileId = id.slice(0, id.indexOf('#')); return symIds.has('s:' + id) ? 's:' + id : this.files.has(fileId) && vis.has(fileId) ? this.rep(fileId) : undefined; };
    for (const sp of this.sym.values()) if (this.expanded.has(sp.fileId)) for (const e of sp.edges) {
      if (!flt.relations[e.type] || (flt.hideLowConf && e.conf === 'low')) continue;
      const a = symRep(e.s), b = symRep(e.t); if (a && b && a !== b) bump(a, b, e.type, 1, e.conf);
    }
    // weight filter (collapsed folders aggregate many imports into one edge)
    for (const [k, e] of edges) if (e.w < flt.minWeight && !symIds.has(e.s) && !symIds.has(e.t)) edges.delete(k);
    // closed-folder nodes
    for (const [id, n] of counts) {
      const path = id.slice(2); const sample = [...vis].find((x) => x.startsWith(path + '/')); const sf = sample ? this.files.get(sample) : undefined;
      leaves.set(id, { id, label: `${base(path)} (${n})`, kind: 'dir-closed', module: sf?.module, size: Math.min(54, 26 + 6 * Math.log2(n + 1)), count: n, loc: closedLoc.get(id), imp: closedImp.get(id), desc: `${n} files, ${(closedLoc.get(id) ?? 0).toLocaleString()} lines — double-click to open`, folder: path });
    }
    // drop isolated leaves
    if (flt.hideIsolated) {
      const deg = new Map<string, number>(); for (const e of edges.values()) { deg.set(e.s, (deg.get(e.s) ?? 0) + 1); deg.set(e.t, (deg.get(e.t) ?? 0) + 1); }
      for (const id of [...leaves.keys()]) if (!deg.get(id) && !(leaves.get(id)!.fileId && this.expanded.has(leaves.get(id)!.fileId!)) && flt.focus?.id !== leaves.get(id)!.fileId) leaves.delete(id);
    }
    const nodes = new Map<string, NodeDef>();
    const ensureDir = (path: string) => {
      const id = 'd:' + path; if (nodes.has(id)) return; const i = path.lastIndexOf('/');
      if (i > 0) ensureDir(path.slice(0, i));
      const pid = i > 0 ? 'd:' + path.slice(0, i) : undefined;
      const n = this.filesUnder(path).filter((f) => vis.has(f.id)).length;
      nodes.set(id, { id, label: base(path), kind: 'dir-open', parent: compound ? pid : undefined, treeParent: pid, size: 20, count: n, desc: `${n} files in this folder`, folder: path });
    };
    const useDirs = compound || mode === 'tree';
    for (const [id, n] of leaves) {
      if (useDirs) {
        const dir = n.kind === 'file' ? n.folder : n.folder && n.folder.includes('/') ? n.folder.slice(0, n.folder.lastIndexOf('/')) : undefined;
        if (dir) { ensureDir(dir); n.parent = compound ? 'd:' + dir : undefined; n.treeParent = 'd:' + dir; }
      }
      nodes.set(id, n);
    }
    for (const s of symNodes) if (leaves.has(s.treeParent!)) nodes.set(s.id, s);
    // containment edges: symbols under their file (always), folders under folders (tree mode)
    const contains: EdgeDef[] = [];
    if (!compound) for (const n of nodes.values()) if (n.treeParent && nodes.has(n.treeParent) && (n.kind === 'symbol' || mode === 'tree')) contains.push({ id: `c:${n.treeParent}>${n.id}`, s: n.treeParent, t: n.id, type: 'contains', w: 1 });
    const out = [...edges.values()].filter((e) => nodes.has(e.s) && nodes.has(e.t)).concat(contains);
    if (imp) for (const e of out) { const a = nodes.get(e.s)?.imp, b = nodes.get(e.t)?.imp; e.ripple = e.type !== 'contains' && a !== undefined && b !== undefined && a > b; }
    return { nodes: [...nodes.values()], edges: out, shown: { files: [...nodes.values()].reduce((a, n) => a + (n.kind === 'file' ? 1 : n.kind === 'dir-closed' ? n.count ?? 0 : 0), 0), total: this.files.size, edges: out.length - contains.length } };
  }
}
