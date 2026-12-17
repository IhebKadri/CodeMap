import { ProjectGraph } from './types';
import { isTestPath, thresholds } from './describe';

export type Risk = 'low' | 'medium' | 'high' | 'critical';
export interface ImpactSeeds { files?: string[]; symbols?: string[] }
export interface ImpactResult {
  seeds: { files: string[]; symbols: string[] };
  /** fileId -> hops from a changed file (0 = changed). */
  files: Map<string, number>;
  /** symbolId -> hops from a changed symbol (0 = changed). */
  symbols: Map<string, number>;
  /** child -> the node closer to the change that explains why it is affected. */
  parent: Map<string, string>;
  /** files affected only because they import a changed file (no call to the changed code was found). */
  possible: Set<string>;
  byDepth: { depth: number; files: string[]; symbols: string[] }[];
  modules: string[]; tests: string[]; maxDepth: number;
  risk: Risk; reasons: string[];
}

const RISK_ORDER: Risk[] = ['low', 'medium', 'high', 'critical'];

/** Everything that may break when the seeds change: reverse reachability over imports, calls and inheritance. */
export function blastRadius(g: ProjectGraph, seeds: ImpactSeeds, opts: { maxDepth?: number } = {}): ImpactResult {
  const maxDepth = opts.maxDepth ?? 8;
  const files = new Map<string, number>(); const symbols = new Map<string, number>(); const parent = new Map<string, string>(); const possible = new Set<string>();
  const seedFiles = [...new Set((seeds.files ?? []).filter((f) => g.files.has(f)))]; const seedSyms = [...new Set((seeds.symbols ?? []).filter((s) => g.symbols.has(s)))];

  // reverse file graph (importers + callers), built once per call from the edge list
  const rev = new Map<string, string[]>();
  for (const e of g.fileEdges) { if (e.s === e.t) continue; const a = rev.get(e.t) ?? []; if (!a.includes(e.s)) a.push(e.s); rev.set(e.t, a); }

  const setFile = (id: string, d: number, from?: string) => { const c = files.get(id); if (c === undefined || d < c) { files.set(id, d); if (from) parent.set(id, from); return true; } return false; };

  // 1) file-level seeds: breadth-first over importers/callers
  let frontier: string[] = [];
  for (const f of seedFiles) { files.set(f, 0); frontier.push(f); }
  for (let d = 1; d <= maxDepth && frontier.length; d++) {
    const next: string[] = [];
    for (const f of frontier) for (const imp of rev.get(f) ?? []) if (!files.has(imp)) { files.set(imp, d); parent.set(imp, f); next.push(imp); }
    frontier = next;
  }

  // 2) symbol-level seeds: precise caller chains, plus importers of the file as "possible"
  let sf: string[] = [];
  for (const s of seedSyms) { symbols.set(s, 0); sf.push(s); const fid = g.symbols.get(s)!.fileId; if (!files.has(fid)) files.set(fid, 0); }
  for (let d = 1; d <= maxDepth && sf.length; d++) {
    const next: string[] = [];
    for (const s of sf) for (const e of g.symIn.get(s) ?? []) {
      if (e.type === 'imports' || symbols.has(e.s)) continue;
      symbols.set(e.s, d); parent.set(e.s, s); next.push(e.s);
      const cf = g.symbols.get(e.s)!.fileId; const sfid = g.symbols.get(s)!.fileId;
      if (!files.has(cf) || files.get(cf)! > d) { files.set(cf, d); parent.set(cf, sfid); possible.delete(cf); }
    }
    sf = next;
  }
  if (seedSyms.length && !seedFiles.length) {
    for (const s of seedSyms) { const fid = g.symbols.get(s)!.fileId; for (const imp of rev.get(fid) ?? []) if (!files.has(imp)) { files.set(imp, 1); parent.set(imp, fid); possible.add(imp); } }
  }

  const levels = new Map<number, { files: string[]; symbols: string[] }>();
  const at = (d: number) => levels.get(d) ?? levels.set(d, { files: [], symbols: [] }).get(d)!;
  for (const [f, d] of files) at(d).files.push(f); for (const [s, d] of symbols) at(d).symbols.push(s);
  const byDepth = [...levels.entries()].sort((a, b) => a[0] - b[0]).map(([depth, v]) => ({ depth, files: v.files.sort((a, b) => (g.files.get(b)?.rank ?? 0) - (g.files.get(a)?.rank ?? 0)), symbols: v.symbols.sort() }));
  const impacted = [...files.entries()].filter(([, d]) => d > 0).map(([f]) => f);
  const modules = [...new Set([...files.keys()].map((f) => g.files.get(f)!.module))];
  const tests = [...files.keys()].filter((f) => isTestPath(f)).sort();
  const seedTests = seedFiles.filter(isTestPath).length === seedFiles.length && seedFiles.length > 0;

  // risk: breadth of impact, spread across modules, hubs, and missing test coverage
  const n = impacted.filter((f) => !isTestPath(f)).length; const m = modules.length; const th = thresholds(g);
  const hub = [...files.entries()].filter(([, d]) => d === 0).some(([f]) => (g.files.get(f)?.importedBy.length ?? 0) >= th.hub);
  let lvl = n >= 40 || m >= 6 ? 3 : n >= 15 || m >= 3 ? 2 : n >= 5 ? 1 : 0; const reasons: string[] = [];
  if (n === 0) reasons.push('Nothing else in the project depends on this change (as far as static analysis can see).');
  else reasons.push(`${n} other file${n > 1 ? 's' : ''} across ${m} module${m > 1 ? 's' : ''} depend${n > 1 ? '' : 's'} on it${possible.size ? ` (${possible.size} only through imports, so possibly unaffected)` : ''}.`);
  if (hub) { lvl++; reasons.push('It includes a hub file that many files import.'); }
  if (n >= 5 && !tests.length && !seedTests) { lvl++; reasons.push('No test file is connected to the affected code, so regressions may go unnoticed.'); }
  else if (tests.length) reasons.push(`${tests.length} test file${tests.length > 1 ? 's' : ''} touch the affected code and should be run.`);
  const maxD = Math.max(0, ...byDepth.map((b) => b.depth));
  if (maxD >= 4) reasons.push(`The effect travels ${maxD} steps through the dependency chain.`);
  return { seeds: { files: seedFiles, symbols: seedSyms }, files, symbols, parent, possible, byDepth, modules, tests, maxDepth: maxD, risk: RISK_ORDER[Math.min(3, lvl)], reasons };
}

/** Chain explaining why `id` is affected: id -> ... -> changed code. */
export function explainChain(res: ImpactResult, id: string): string[] {
  const out = [id]; const seen = new Set(out); let cur = res.parent.get(id);
  while (cur && !seen.has(cur) && out.length < 12) { out.push(cur); seen.add(cur); cur = res.parent.get(cur); }
  return out;
}

export function impactMarkdown(g: ProjectGraph, res: ImpactResult, title: string, extra?: string[]): string {
  const L: string[] = [`## ${title}`, '', `**Risk: ${res.risk.toUpperCase()}**`, '', ...res.reasons.map((r) => `- ${r}`), ''];
  if (extra?.length) L.push(...extra, '');
  const changed = res.byDepth.find((b) => b.depth === 0);
  if (changed) L.push('### Changed', '', ...changed.files.slice(0, 30).map((f) => `- \`${f}\``), changed.files.length > 30 ? `- … and ${changed.files.length - 30} more` : '', '');
  for (const b of res.byDepth.filter((x) => x.depth > 0)) {
    L.push(`### ${b.depth === 1 ? 'Directly affected' : `${b.depth} steps away`} (${b.files.length} files)`, '');
    L.push(...b.files.slice(0, 25).map((f) => `- \`${f}\`${res.possible.has(f) ? ' _(imports the file; no direct call found)_' : ''}`), b.files.length > 25 ? `- … and ${b.files.length - 25} more` : '', '');
  }
  if (res.tests.length) L.push('### Tests to run', '', ...res.tests.slice(0, 30).map((t) => `- \`${t}\``), '');
  L.push(`_Generated by CodeMap from static analysis of imports, calls and inheritance across ${g.files.size} files. It can miss dynamic usage (reflection, string-based lookups)._`);
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}
