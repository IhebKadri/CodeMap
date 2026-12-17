import { FileNode, ProjectGraph } from './types';
import { tarjan } from './algo';
import { isTestPath, thresholds } from './describe';
import type { ChurnResult } from './git';

export interface Cycle { id: string; files: string[]; size: number; typeOnly: boolean; severity: 'low' | 'medium' | 'high'; path: string[]; culprits: { from: string; to: string; reason: string }[] }
export interface DeadItem { kind: 'unused' | 'over-exported' | 'orphan-file'; fileId: string; symId?: string; name: string; line?: number; confidence: 'high' | 'medium'; reason: string }
export interface Hotspot { fileId: string; commits: number; authors: number; recent90: number; last: number; loc: number; importedBy: number; score: number; tags: string[]; tested: boolean }
export interface GodFile { fileId: string; loc: number; symbols: number; imports: number; reasons: string[] }
export interface HealthPart { key: string; label: string; score: number; weight: number; detail: string; na?: boolean }
export interface HealthReport {
  generatedAt: number; score: number; grade: 'A' | 'B' | 'C' | 'D' | 'F'; parts: HealthPart[];
  cycles: Cycle[]; dead: DeadItem[]; hotspots: Hotspot[]; godFiles: GodFile[];
  testReach: { tested: number; total: number; pct: number; hasTests: boolean }; chain: { depth: number; files: string[] };
  git: { available: boolean; note?: string; commits?: number; days?: number }; recommendations: string[]; stats: { files: number; loc: number; candidates: number };
}
export interface HealthDeps { readFile: (rel: string) => Promise<string | undefined>; churn?: ChurnResult; gitNote?: string; onProgress?: (msg: string, pct: number) => void; signal?: AbortSignal }

const tick = () => new Promise<void>((r) => setImmediate(r));
const CONFIG_OR_SCRIPT = /(^|\/)(conftest|setup|manage|__init__|__main__|index|main|app|server|cli|config|settings|webpack\.config|vite\.config|jest\.config|rollup\.config|gulpfile|Gruntfile)\.\w+$/i;
const SKIP_NAME = /^(main|init|setup|handler|default|index|render|run|configure|register|app|test\w*|Test\w*|get|set|create|update|delete|start|stop|build|load|execute|handle|apply|process)$|^__\w+__$/;
const FRAMEWORK_DIR = /(^|\/)(routes?|handlers?|controllers?|plugins?|commands?|hooks?|migrations?|middlewares?|views?|api|pages|components|extensions?|listeners?|subscribers?)\//i;
const FRAMEWORK_NAME = /(Handler|Controller|Plugin|Command|Middleware|Listener|Subscriber|Provider|Module|Component|View|Resolver)$/;

// ------------------------------------------------------------------ cycles
export function findCycles(g: ProjectGraph): Cycle[] {
  const ids = [...g.files.keys()]; const th = thresholds(g);
  const full = (f: string) => g.files.get(f)!.imports; const real = (f: string) => { const x = g.files.get(f)!; return x.imports.filter((i) => !x.typeImports.includes(i)); };
  const realScc = tarjan(ids, real).filter((c) => c.length > 1); const fullScc = tarjan(ids, full).filter((c) => c.length > 1);
  const inReal = new Set(realScc.flat()); const out: Cycle[] = [];
  const build = (comp: string[], typeOnly: boolean): Cycle => {
    const set = new Set(comp); const adj = (f: string) => (typeOnly ? full(f) : real(f)).filter((x) => set.has(x));
    const start = comp.slice().sort((a, b) => g.files.get(b)!.rank - g.files.get(a)!.rank || a.localeCompare(b))[0];
    // shortest cycle through the most central file
    const prev = new Map<string, string>(); let q = adj(start); for (const n of q) prev.set(n, start); let found = q.includes(start);
    for (let guard = 0; !found && q.length && guard < comp.length + 2; guard++) {
      const nx: string[] = []; for (const u of q) for (const w of adj(u)) { if (w === start) { prev.set(start, u); found = true; break; } if (!prev.has(w)) { prev.set(w, u); nx.push(w); } } if (found) break; q = nx;
    }
    const pth = [start]; if (found) { let c = prev.get(start)!; const rev = [start]; let g2 = 0; while (c && c !== start && g2++ < comp.length + 2) { rev.push(c); c = prev.get(c)!; } pth.push(...rev.slice(1).reverse(), start); }
    const edges: { from: string; to: string; d: number }[] = [];
    for (const a of comp) for (const b of adj(a)) edges.push({ from: a, to: b, d: g.files.get(a)!.rank - g.files.get(b)!.rank });
    const culprits = edges.filter((e) => e.d > 0.02).sort((x, y) => y.d - x.d).slice(0, 3).map((e) => ({ from: e.from, to: e.to, reason: `\`${e.from.split('/').pop()}\` is imported by ${g.files.get(e.from)!.importedBy.length} files but imports \`${e.to.split('/').pop()}\` (imported by ${g.files.get(e.to)!.importedBy.length}): shared code should not depend on code built on top of it.` }));
    if (!culprits.length && pth.length > 1) culprits.push({ from: pth[pth.length - 2], to: start, reason: 'Both files depend on each other equally; extract the shared part into a third file that both import.' });
    const hub = comp.some((f) => g.files.get(f)!.importedBy.length >= th.hub);
    const severity: Cycle['severity'] = typeOnly ? 'low' : comp.length >= 6 || hub ? 'high' : comp.length >= 2 && comp.every((f) => !isTestPath(f)) ? 'medium' : 'low';
    return { id: `cycle:${comp.slice().sort()[0]}`, files: comp.slice().sort((a, b) => g.files.get(b)!.rank - g.files.get(a)!.rank), size: comp.length, typeOnly, severity, path: pth, culprits };
  };
  for (const c of realScc) out.push(build(c, false));
  for (const c of fullScc) if (!c.some((f) => inReal.has(f))) out.push(build(c, true));
  return out.sort((a, b) => Number(a.typeOnly) - Number(b.typeOnly) || b.size - a.size);
}

// ------------------------------------------------------------------ dead code
export async function findDead(g: ProjectGraph, deps: HealthDeps): Promise<{ items: DeadItem[]; candidates: number }> {
  type Cand = { f: FileNode; id: string; name: string; line: number; size: number; kind: string };
  const cands: Cand[] = []; const names = new Set<string>();
  for (const f of g.files.values()) {
    if (isTestPath(f.id) || g.entryPoints.includes(f.id) || CONFIG_OR_SCRIPT.test(f.id)) continue;
    for (const s of f.symbols) if (s.exported && s.qname === s.name && (s.kind === 'function' || s.kind === 'class') && s.name.length >= 3 && !SKIP_NAME.test(s.name)) { cands.push({ f, id: s.id, name: s.name, line: s.line, size: s.endLine - s.line + 1, kind: s.kind }); names.add(s.name); }
  }
  const counts = new Map<string, Map<string, number>>(); let i = 0; const all = [...g.files.keys()]; const re = /[A-Za-z_$][\w$]*/g;
  for (const rel of all) {
    if (deps.signal?.aborted) throw new Error('aborted');
    const src = await deps.readFile(rel); if (src) { re.lastIndex = 0; let m: RegExpExecArray | null; while ((m = re.exec(src))) if (names.has(m[0])) { const per = counts.get(m[0]) ?? counts.set(m[0], new Map()).get(m[0])!; per.set(rel, (per.get(rel) ?? 0) + 1); } }
    if (++i % 40 === 0) { deps.onProgress?.(`Scanning references (${i}/${all.length})…`, 20 + Math.round((i / all.length) * 40)); await tick(); }
  }
  const items: DeadItem[] = []; const unusedByFile = new Map<string, number>(); const candByFile = new Map<string, number>();
  for (const c of cands) {
    candByFile.set(c.f.id, (candByFile.get(c.f.id) ?? 0) + 1);
    const per = counts.get(c.name); let ext = 0; for (const [fid, n] of per ?? []) if (fid !== c.f.id) ext += n; const internal = per?.get(c.f.id) ?? 0;
    if (ext > 0) continue;
    const frameworky = FRAMEWORK_DIR.test(c.f.id) || FRAMEWORK_NAME.test(c.name) || (g.symbols.get(c.id)?.signature.includes(' extends ') ?? false);
    if (internal <= 1) { unusedByFile.set(c.f.id, (unusedByFile.get(c.f.id) ?? 0) + 1); items.push({ kind: 'unused', fileId: c.f.id, symId: c.id, name: c.name, line: c.line, confidence: frameworky ? 'medium' : 'high', reason: `\`${c.name}\` is exported but its name appears nowhere else in the project${frameworky ? ' (it sits where frameworks often call code by convention, so double-check)' : ''}.` }); }
    else items.push({ kind: 'over-exported', fileId: c.f.id, symId: c.id, name: c.name, line: c.line, confidence: 'high', reason: `\`${c.name}\` is only used inside its own file; it does not need to be exported.` });
  }
  for (const f of g.files.values()) {
    const n = candByFile.get(f.id) ?? 0;
    if (f.importedBy.length || isTestPath(f.id) || g.entryPoints.includes(f.id) || CONFIG_OR_SCRIPT.test(f.id) || f.loc < 15 || !f.symbols.length) continue;
    if (n > 0 && unusedByFile.get(f.id) === n) items.push({ kind: 'orphan-file', fileId: f.id, name: f.id.split('/').pop()!, confidence: 'medium', reason: 'No file imports this one and none of its exports are referenced anywhere. It may be dead, or loaded dynamically / by configuration.' });
  }
  const weight = (d: DeadItem) => (d.kind === 'unused' ? 3 : d.kind === 'orphan-file' ? 2 : 1) * 10 + (d.confidence === 'high' ? 5 : 0);
  return { items: items.sort((a, b) => weight(b) - weight(a) || a.fileId.localeCompare(b.fileId)), candidates: cands.length };
}

// ------------------------------------------------------------------ tests, chain, god files, hotspots
export function testReach(g: ProjectGraph): { tested: Set<string>; stat: HealthReport['testReach'] } {
  const tests = [...g.files.keys()].filter(isTestPath); const tested = new Set<string>(); let frontier = tests.slice(); const seen = new Set(tests);
  for (let d = 0; d < 4 && frontier.length; d++) { const nx: string[] = []; for (const f of frontier) for (const i of g.files.get(f)!.imports) if (!seen.has(i)) { seen.add(i); nx.push(i); if (!isTestPath(i)) tested.add(i); } frontier = nx; }
  const total = [...g.files.keys()].filter((f) => !isTestPath(f)).length;
  return { tested, stat: { tested: tested.size, total, pct: total ? Math.round((tested.size / total) * 100) : 0, hasTests: tests.length > 0 } };
}
export function longestChain(g: ProjectGraph): { depth: number; files: string[] } {
  const ids = [...g.files.keys()]; const comps = tarjan(ids, (f) => g.files.get(f)!.imports); const compOf = new Map<string, number>(); comps.forEach((c, i) => c.forEach((f) => compOf.set(f, i)));
  const best = new Array<number>(comps.length).fill(0); const next = new Array<number>(comps.length).fill(-1); // comps are in reverse topological order: dependencies first
  for (let i = 0; i < comps.length; i++) { let b = 0, n = -1; for (const f of comps[i]) for (const t of g.files.get(f)!.imports) { const j = compOf.get(t)!; if (j !== i && best[j] > b) { b = best[j]; n = j; } else if (j !== i && n < 0 && best[j] >= b) { n = j; } } best[i] = b + 1; next[i] = n; }
  let s = 0; for (let i = 1; i < comps.length; i++) if (best[i] > best[s]) s = i;
  const files: string[] = []; for (let c = s; c >= 0 && files.length < 30; c = next[c]) files.push(comps[c].slice().sort((a, b) => g.files.get(b)!.rank - g.files.get(a)!.rank)[0]);
  return { depth: comps.length ? best[s] : 0, files };
}
export function findGodFiles(g: ProjectGraph): GodFile[] {
  const out: (GodFile & { k: number })[] = [];
  for (const f of g.files.values()) {
    if (isTestPath(f.id)) continue; const reasons: string[] = [];
    if (f.loc >= 800) reasons.push(`${f.loc.toLocaleString()} lines`); if (f.symbols.length >= 50) reasons.push(`${f.symbols.length} symbols`); if (f.imports.length >= 25) reasons.push(`imports ${f.imports.length} files`);
    if (reasons.length) out.push({ fileId: f.id, loc: f.loc, symbols: f.symbols.length, imports: f.imports.length, reasons, k: f.loc / 800 + f.symbols.length / 50 + f.imports.length / 25 });
  }
  return out.sort((a, b) => b.k - a.k).slice(0, 12).map(({ k: _k, ...r }) => r);
}
export function findHotspots(g: ProjectGraph, churn: ChurnResult, tested: Set<string>): Hotspot[] {
  const files = [...g.files.values()].filter((f) => !isTestPath(f.id)); if (!files.length) return [];
  const pct = (vals: number[]) => { const s = vals.slice().sort((a, b) => a - b); return (v: number) => { let lo = 0, hi = s.length; while (lo < hi) { const m = (lo + hi) >> 1; if (s[m] < v) lo = m + 1; else hi = m; } return s.length > 1 ? lo / (s.length - 1) : 1; }; };
  const withChurn = files.filter((f) => (churn.files.get(f.id)?.commits ?? 0) > 0);
  const churnP = pct(withChurn.map((f) => churn.files.get(f.id)!.commits));
  const imp = (f: FileNode) => 0.45 * f.rank + 0.3 * Math.min(1, f.loc / 1500) + 0.25 * Math.min(1, f.importedBy.length / 15); const impP = pct(files.map(imp));
  const out: Hotspot[] = [];
  for (const f of withChurn) {
    const c = churn.files.get(f.id)!; if (c.commits < 3) continue; const score = Math.round(100 * churnP(c.commits) * impP(imp(f))); if (score < 20) continue;
    const tags: string[] = []; if (churnP(c.commits) >= 0.75) tags.push('changes often'); if (f.rank >= 0.5 || f.importedBy.length >= 8) tags.push('central'); if (f.loc >= 600) tags.push('large');
    if (c.authors === 1 && c.commits >= 5) tags.push('single author'); const isTested = tested.has(f.id); if (!isTested) tags.push('untested');
    out.push({ fileId: f.id, commits: c.commits, authors: c.authors, recent90: c.recent90, last: c.last, loc: f.loc, importedBy: f.importedBy.length, score, tags, tested: isTested });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 15);
}

// ------------------------------------------------------------------ orchestration
export async function analyzeHealth(g: ProjectGraph, deps: HealthDeps): Promise<HealthReport> {
  deps.onProgress?.('Looking for dependency cycles…', 5); const cycles = findCycles(g); await tick();
  const { tested, stat } = testReach(g); const chain = longestChain(g); const god = findGodFiles(g);
  deps.onProgress?.('Scanning for unused code…', 20); const { items: dead, candidates } = await findDead(g, deps);
  deps.onProgress?.('Ranking hotspots…', 70);
  const gitOk = !!deps.churn && (!deps.churn.shallow || deps.churn.commits >= 30);
  const hotspots = gitOk ? findHotspots(g, deps.churn!, tested) : [];
  const files = g.files.size; const loc = [...g.files.values()].reduce((a, f) => a + f.loc, 0);

  const realCycles = cycles.filter((c) => !c.typeOnly); const inCycles = new Set(realCycles.flatMap((c) => c.files)).size;
  const parts: HealthPart[] = [];
  parts.push({ key: 'cycles', label: 'Dependency cycles', weight: 25, score: Math.max(0, 100 - Math.min(100, realCycles.length * 10 + (inCycles / Math.max(1, files)) * 300)), detail: realCycles.length ? `${realCycles.length} cycle${realCycles.length > 1 ? 's' : ''} involving ${inCycles} files` : 'No circular imports' + (cycles.length ? ` (${cycles.length} harmless type-only)` : '') });
  const unused = dead.filter((d) => d.kind === 'unused' && d.confidence === 'high').length; const orphans = dead.filter((d) => d.kind === 'orphan-file').length;
  parts.push({ key: 'dead', label: 'Unused code', weight: 15, score: Math.max(0, 100 - Math.min(100, (unused / Math.max(20, candidates)) * 250 + orphans * 3)), detail: `${unused} unused exports, ${orphans} possibly orphaned files, ${dead.filter((d) => d.kind === 'over-exported').length} over-exported` });
  const hot = hotspots.filter((h) => h.score >= 50);
  parts.push({ key: 'hotspots', label: 'Risky hotspots', weight: 25, na: !gitOk, score: gitOk ? Math.max(0, 100 - Math.min(100, hot.length * 8 + hot.filter((h) => !h.tested).length * 8 + hot.filter((h) => h.tags.includes('single author')).length * 4)) : 0, detail: gitOk ? `${hot.length} files that change often and many things depend on` : deps.gitNote ?? 'Git history unavailable' });
  parts.push({ key: 'god', label: 'Oversized files', weight: 15, score: Math.max(0, 100 - Math.min(100, god.length * 12 + (god.length / Math.max(1, files)) * 300)), detail: god.length ? `${god.length} very large or over-connected files` : 'No oversized files' });
  parts.push({ key: 'tests', label: 'Test reach', weight: 20, score: stat.hasTests ? Math.min(100, Math.round(stat.pct * 1.25)) : 25, detail: stat.hasTests ? `${stat.pct}% of source files are reachable from a test (import-based estimate, not real coverage)` : 'No test files detected' });
  const wsum = parts.filter((p) => !p.na).reduce((a, p) => a + p.weight, 0); const score = Math.round(parts.filter((p) => !p.na).reduce((a, p) => a + p.score * p.weight, 0) / Math.max(1, wsum));
  const grade: HealthReport['grade'] = score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';

  const rec: string[] = []; const bn = (f: string) => `\`${f.split('/').pop()}\``;
  const c0 = realCycles[0]; if (c0) rec.push(`Break the dependency cycle between ${c0.files.slice(0, 3).map(bn).join(', ')}${c0.size > 3 ? ` and ${c0.size - 3} more` : ''}: ${c0.culprits[0]?.reason ?? 'extract shared code into a new file.'}`);
  const h0 = hotspots.find((h) => !h.tested); if (h0) rec.push(`Add tests for ${bn(h0.fileId)}: it changed ${h0.commits} times, ${h0.importedBy} files depend on it, and no test reaches it.`);
  const g0 = god[0]; if (g0) rec.push(`Split ${bn(g0.fileId)} (${g0.reasons.join(', ')}) into smaller modules.`);
  const d0 = dead.find((d) => d.kind === 'unused' && d.confidence === 'high'); if (d0) rec.push(`Delete or un-export ${dead.filter((d) => d.kind === 'unused' && d.confidence === 'high').length} unused function/class exports, starting with \`${d0.name}\` in ${bn(d0.fileId)}.`);
  if (!stat.hasTests) rec.push('Add a test suite: no test files were detected.'); else if (stat.pct < 50) rec.push(`Only ${stat.pct}% of source files are reachable from tests; cover the most central files first.`);
  return { generatedAt: Date.now(), score, grade, parts, cycles, dead: dead.slice(0, 120), hotspots, godFiles: god, testReach: stat, chain, git: gitOk ? { available: true, commits: deps.churn!.commits, days: deps.churn!.days } : { available: false, note: deps.gitNote ?? (deps.churn?.shallow ? 'History is too short (shallow clone), so hotspots are unavailable.' : 'Git history unavailable.') }, recommendations: rec.slice(0, 6), stats: { files, loc, candidates } };
}

export function healthMarkdown(g: ProjectGraph, r: HealthReport): string {
  const bn = (f: string) => `\`${f}\``; const L: string[] = [`# Code health — ${g.name}`, '', `**Score: ${r.score}/100 (grade ${r.grade})** · ${r.stats.files} files · ${r.stats.loc.toLocaleString()} lines`, '', '| Area | Score | Detail |', '|---|---|---|', ...r.parts.map((p) => `| ${p.label} | ${p.na ? 'n/a' : p.score} | ${p.detail} |`), '', '> Heuristic, not a verdict: static analysis of imports, calls and (when available) git history. Weights: cycles 25, hotspots 25, tests 20, unused code 15, oversized files 15.', ''];
  if (r.recommendations.length) L.push('## What to do first', '', ...r.recommendations.map((x, i) => `${i + 1}. ${x}`), '');
  if (r.cycles.length) { L.push('## Dependency cycles', ''); for (const c of r.cycles.slice(0, 12)) L.push(`- **${c.typeOnly ? 'type-only (harmless)' : c.severity}** · ${c.size} files: ${c.path.map((p) => bn(p)).join(' → ')}`, ...c.culprits.slice(0, 2).map((x) => `  - Suggestion: ${x.reason}`)); L.push(''); }
  if (r.hotspots.length) { L.push('## Hotspots (change often × many dependents)', '', '| File | Score | Commits | Authors | Dependents | Tags |', '|---|---|---|---|---|---|', ...r.hotspots.map((h) => `| ${bn(h.fileId)} | ${h.score} | ${h.commits} | ${h.authors} | ${h.importedBy} | ${h.tags.join(', ')} |`), ''); }
  if (r.dead.length) { L.push('## Unused code', '', ...r.dead.filter((d) => d.kind !== 'over-exported').slice(0, 30).map((d) => `- ${d.kind === 'orphan-file' ? 'file' : 'export'} ${bn(d.fileId)}${d.kind === 'unused' ? ` → \`${d.name}\`` : ''} (${d.confidence} confidence)`), ''); }
  if (r.godFiles.length) L.push('## Oversized files', '', ...r.godFiles.map((f) => `- ${bn(f.fileId)}: ${f.reasons.join(', ')}`), '');
  L.push(`_Longest dependency chain: ${r.chain.depth} files deep. Test reach: ${r.testReach.pct}% (import-based estimate)._`);
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}
