import { FileNode, ProjectGraph, SymNode } from './types';
import { isStop, splitIdent, stem, tokenize } from './tokenize';

export interface Scored<T = string> { id: T; score: number }
export interface Hits { symbols: Scored[]; files: Scored[]; broad: boolean; tokens: string[] }

interface Doc { id: string; tf: Map<string, number>; len: number }
const K1 = 1.2, B = 0.75;

function addTokens(tf: Map<string, number>, toks: string[], w: number) { for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + w); }

class Bm25 {
  docs: Doc[] = []; df = new Map<string, number>(); avg = 1;
  add(id: string, fields: [string[], number][]) {
    const tf = new Map<string, number>(); let len = 0;
    for (const [toks, w] of fields) { addTokens(tf, toks, w); len += toks.length * w; }
    for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    this.docs.push({ id, tf, len });
  }
  finish() { this.avg = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length) || 1; }
  score(q: Map<string, number>): Map<string, number> {
    const N = this.docs.length; const out = new Map<string, number>();
    for (const d of this.docs) {
      let s = 0;
      for (const [t, qw] of q) {
        const f = d.tf.get(t); if (!f) continue;
        const n = this.df.get(t) ?? 0; const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        s += qw * idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / this.avg)));
      }
      if (s > 0) out.set(d.id, s);
    }
    return out;
  }
}

const BROAD_RE = /\b(overview|architecture|structure|high.?level|tech(nology)? stack|entry ?points?|main flow|big picture|summar(y|ize|ise)|what (does|is) (this|the) (project|repo|repository|codebase|app|application|library|package)|how (does|is) (this|the) (project|repo|codebase|app|application|system) (work|built|organi[sz]ed)|explain (this|the) (project|repo|codebase)|what.s in (this|the) (repo|codebase))\b/i;

export class SearchIndex {
  private sym = new Bm25(); private file = new Bm25();
  constructor(private g: ProjectGraph) {
    for (const f of g.files.values()) {
      const pathToks = tokenize(f.id.replace(/\./g, ' '), true).filter((t) => !isStop(t));
      this.file.add(f.id, [[pathToks, 3], [f.symbols.flatMap((s) => tokenize(s.name)), 1.5], [tokenize(f.headerDoc), 1.5], [tokenize(f.summary ?? ''), 1.5], [f.terms.split(' ').filter(Boolean), 0.7]]);
      for (const s of f.symbols) {
        this.sym.add(s.id, [
          [tokenize(s.name), 4], [tokenize(s.qname.replace(s.name, '')), 1.5], [tokenize(s.signature), 1.2], [tokenize(s.doc), 1.5],
          [s.terms.split(' ').filter(Boolean), 1], [pathToks, 0.8],
        ]);
      }
    }
    this.sym.finish(); this.file.finish();
  }

  /** Re-index a file summary after docs generation. */
  static queryTokens(q: string): { tokens: string[]; weights: Map<string, number> } {
    const base = tokenize(q);
    const w = new Map<string, number>();
    for (const t of base) w.set(t, 1);
    // glued bigrams catch identifiers like authService
    const raw = [...q.matchAll(/[A-Za-z][A-Za-z0-9]*/g)].map((m) => stem(m[0].toLowerCase())).filter((t) => !isStop(t));
    for (let i = 0; i + 1 < raw.length; i++) { const j = raw[i] + raw[i + 1]; if (j.length >= 5) w.set(j, 1.2); }
    // explicit identifiers / paths in the question get extra weight
    for (const m of q.matchAll(/`([^`]+)`|\b([A-Za-z_]\w*(?:[A-Z_]\w*)+)\b|\b([\w./-]+\.\w{1,5})\b/g)) {
      const frag = m[1] ?? m[2] ?? m[3]; if (!frag) continue;
      for (const t of tokenize(frag)) w.set(t, Math.max(w.get(t) ?? 0, 2));
    }
    return { tokens: [...w.keys()], weights: w };
  }

  query(question: string, limitSyms = 8, limitFiles = 5): Hits {
    const g = this.g; const { tokens, weights } = SearchIndex.queryTokens(question);
    const exact = new Set<string>();
    for (const m of question.matchAll(/`([^`]+)`|\b([A-Za-z_]\w*(?:[A-Z_]\w*)+)\b/g)) { const n = (m[1] ?? m[2]).split(/[.:]/).pop()!.replace(/\(.*$/, '').toLowerCase(); if (n.length > 2) exact.add(n); }

    const ss = this.sym.score(weights); const fs = this.file.score(weights);
    const maxS = Math.max(0, ...ss.values()) || 1; const maxF = Math.max(0, ...fs.values()) || 1;
    const sym = new Map<string, number>(); for (const [id, v] of ss) sym.set(id, v / maxS);
    for (const s of g.symbols.values()) if (exact.has(s.name.toLowerCase())) sym.set(s.id, (sym.get(s.id) ?? 0) + 1.0);
    // path mention
    const lq = question.toLowerCase(); const file = new Map<string, number>(); for (const [id, v] of fs) file.set(id, v / maxF);
    for (const f of g.files.values()) { const base = f.id.split('/').pop()!.toLowerCase(); if (base.includes('.') && lq.includes(base)) file.set(f.id, (file.get(f.id) ?? 0) + 1); }
    // graph expansion: neighbours of the strongest hits inherit a fraction of the score
    const top = [...sym.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    for (const [id, v] of top) {
      for (const e of [...(g.symOut.get(id) ?? []), ...(g.symIn.get(id) ?? [])]) {
        const n = e.s === id ? e.t : e.s; const add = v * (e.conf === 'high' ? 0.35 : 0.2);
        if ((sym.get(n) ?? 0) < add) sym.set(n, add);
      }
    }
    // files: own score + best symbol inside + small centrality prior
    for (const [id, v] of sym) { const fid = g.symbols.get(id)!.fileId; file.set(fid, Math.max(file.get(fid) ?? 0, 0.6 * v)); }
    for (const f of g.files.values()) if (file.has(f.id)) file.set(f.id, file.get(f.id)! + 0.05 * f.rank);

    const sortTop = (m: Map<string, number>, n: number, min: number): Scored[] =>
      [...m.entries()].filter(([, v]) => v >= min).sort((a, b) => b[1] - a[1]).slice(0, n).map(([id, score]) => ({ id, score }));
    const symbols = sortTop(sym, limitSyms, 0.12); const files = sortTop(file, limitFiles, 0.12);
    const meaningful = tokens.filter((t) => !isStop(t));
    const broad = BROAD_RE.test(question) || meaningful.length <= 1 || (symbols.length === 0 && files.length === 0) || (symbols[0]?.score ?? 0) < 0.25 && !exact.size;
    return { symbols, files, broad, tokens };
  }

  static describeFile(f: FileNode): string { return `${f.id} (${f.lang}, ${f.loc} lines)`; }
  static symLabel(s: SymNode): string { return `${s.kind} ${s.qname}`; }
}
export { splitIdent };
