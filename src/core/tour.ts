import { FileNode, ProjectGraph } from './types';
import { fileDescription, fileRoles, isTestPath, symDescription, thresholds } from './describe';
import type { HealthReport } from './health';
import type { Hits } from './search';

export type StopKind = 'overview' | 'entry' | 'flow' | 'module' | 'foundation' | 'tests' | 'wrap';
export interface TourStop {
  id: string; kind: StopKind; title: string; subtitle: string; files: string[]; symbols: string[]; pathFromPrev?: string[];
  text: string; why: string; facts: { label: string; value: string }[]; tryIt: string[]; question: string;
}
export interface Tour { title: string; stops: TourStop[] }

const bn = (f: string) => f.split('/').pop()!;
const tk = (s: string) => '`' + s + '`';
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function shortestFilePath(g: ProjectGraph, from: string, to: string, maxDepth = 6): string[] | undefined {
  if (from === to) return [from];
  const out = new Map<string, string[]>(); for (const e of g.fileEdges) (out.get(e.s) ?? out.set(e.s, []).get(e.s)!).push(e.t);
  const prev = new Map<string, string>([[from, '']]); let fr = [from];
  for (let d = 0; d < maxDepth && fr.length; d++) { const nx: string[] = []; for (const u of fr) for (const w of out.get(u) ?? []) if (!prev.has(w)) { prev.set(w, u); if (w === to) { const p = [to]; let c = u; while (c) { p.unshift(c); c = prev.get(c)!; } return p; } nx.push(w); } fr = nx; }
  return undefined;
}

export function runCommands(g: ProjectGraph): string[] {
  const out: string[] = []; const m = g.manifests;
  if (m['package.json']) { try { const sc = JSON.parse(m['package.json']).scripts ?? {}; for (const k of ['dev', 'start', 'build', 'test', 'lint']) if (sc[k]) out.push(k === 'start' || k === 'test' ? `npm ${k === 'test' ? 'test' : 'start'}` : `npm run ${k}`); } catch { /* truncated manifest */ } }
  if (m['Cargo.toml']) out.push('cargo run', 'cargo test'); if (m['go.mod']) out.push('go run .', 'go test ./...');
  if (m['pyproject.toml'] || m['requirements.txt'] || m['setup.py']) out.push('pytest'); if (m['pom.xml']) out.push('mvn test'); if (m['Gemfile']) out.push('bundle exec rspec'); if (m['build.gradle']) out.push('./gradlew test');
  return [...new Set(out)].slice(0, 6);
}

function keySymbols(f: FileNode, n = 4) { return f.symbols.filter((s) => s.exported && s.qname === s.name).sort((a, b) => (b.endLine - b.line) - (a.endLine - a.line)).slice(0, n); }

export function buildTour(g: ProjectGraph, opts: { maxStops?: number; health?: HealthReport } = {}): Tour {
  const max = Math.max(4, Math.min(10, opts.maxStops ?? 10)); const th = thresholds(g);
  const files = [...g.files.values()]; const nonTest = files.filter((f) => !isTestPath(f.id)).sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id));
  if (!nonTest.length) return { title: `Tour of ${g.name}`, stops: [{ id: 'overview', kind: 'overview', title: `Welcome to ${g.name}`, subtitle: 'Project overview', files: [], symbols: [], text: 'No supported source files were found to tour.', why: '', facts: [], tryIt: [], question: 'What does this project do?' }] };
  const used = new Set<string>(); const stops: TourStop[] = []; const modulesSeen = new Set<string>();
  const entry = [...g.entryPoints.map((id) => g.files.get(id)!), ...nonTest.filter((f) => !f.importedBy.length && f.imports.length > 0)].find((f) => f && !isTestPath(f.id)) ?? nonTest[0];
  const out = new Map<string, string[]>(); for (const e of g.fileEdges) (out.get(e.s) ?? out.set(e.s, []).get(e.s)!).push(e.t);
  // flow candidates: breadth-first from the entry point
  const dist = new Map<string, number>([[entry.id, 0]]); let fr = [entry.id];
  for (let d = 1; d <= 3 && fr.length; d++) { const nx: string[] = []; for (const u of fr) for (const w of out.get(u) ?? []) if (!dist.has(w)) { dist.set(w, d); nx.push(w); } fr = nx; }
  const flowPool = [...dist.keys()].filter((id) => id !== entry.id && !isTestPath(id)).map((id) => g.files.get(id)!);
  const tests = files.filter((f) => isTestPath(f.id)); const testPick = tests.slice().sort((a, b) => b.imports.length - a.imports.length || a.id.localeCompare(b.id))[0];

  const fixed = 3 + (testPick ? 1 : 0); const slots = Math.max(0, max - fixed);
  const flowN = Math.min(flowPool.length, Math.ceil(slots * 0.4)); const picks: { f: FileNode; kind: StopKind }[] = [];
  const pickBest = (pool: FileNode[], bonus: (f: FileNode) => number) => { let best: FileNode | undefined, bs = -1; for (const f of pool) { if (used.has(f.id)) continue; const s = f.rank + bonus(f); if (s > bs) { bs = s; best = f; } } return best; };
  used.add(entry.id); modulesSeen.add(entry.module);
  for (let i = 0; i < flowN; i++) { const f = pickBest(flowPool, (x) => (modulesSeen.has(x.module) ? 0 : 0.25) - (dist.get(x.id)! - 1) * 0.05); if (!f) break; used.add(f.id); modulesSeen.add(f.module); picks.push({ f, kind: 'flow' }); }
  const foundPool = nonTest.filter((f) => f.importedBy.length >= 3 && !used.has(f.id)).sort((a, b) => b.importedBy.length - a.importedBy.length);
  const foundN = Math.min(foundPool.length, Math.max(1, Math.floor(slots * 0.25)), slots - picks.length);
  for (const f of foundPool.slice(0, Math.max(0, foundN))) { used.add(f.id); picks.push({ f, kind: 'foundation' }); }
  const modPool = g.modules.slice().sort((a, b) => b.rank - a.rank);
  for (const m of modPool) { if (picks.length >= slots) break; if (modulesSeen.has(m.id)) continue; const cand = m.files.map((id) => g.files.get(id)!).filter((f) => !isTestPath(f.id) && !used.has(f.id)).sort((a, b) => b.rank - a.rank)[0]; if (!cand) continue; used.add(cand.id); modulesSeen.add(m.id); picks.push({ f: cand, kind: 'module' }); }
  for (const f of nonTest) { if (picks.length >= Math.min(slots, Math.max(0, 6 - fixed))) break; if (!used.has(f.id)) { used.add(f.id); picks.push({ f, kind: 'flow' }); } } // keep at least ~6 stops when the project is big enough
  const order: StopKind[] = ['flow', 'module', 'foundation']; picks.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (dist.get(a.f.id) ?? 9) - (dist.get(b.f.id) ?? 9) || b.f.rank - a.f.rank);

  const langs = Object.entries(g.langs).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} (${n})`); const loc = files.reduce((a, f) => a + f.loc, 0);
  const deps = [...g.external.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k);
  const topMods = g.modules.slice().sort((a, b) => b.rank - a.rank).slice(0, 5);
  const readmeIntro = g.readme.replace(/^#.*\n+/, '').split(/\n\s*\n/).find((p) => p.trim().length > 40 && !/^[!\[<|`]/.test(p.trim()))?.trim().replace(/\s+/g, ' ').slice(0, 280);
  const pkgDesc = g.manifests['package.json']?.match(/"description"\s*:\s*"([^"]+)"/)?.[1];

  stops.push({ id: 'overview', kind: 'overview', title: `Welcome to ${g.name}`, subtitle: 'The big picture', files: topMods.map((m) => m.files.slice().sort((a, b) => g.files.get(b)!.rank - g.files.get(a)!.rank)[0]), symbols: [],
    text: `${pkgDesc ?? readmeIntro ?? `${g.name} is a ${langs[0]?.split(' ')[0] ?? 'source'} codebase.`} It has ${plural(files.length, 'source file')} (${loc.toLocaleString()} lines) in ${plural(g.modules.length, 'module')}: ${list(topMods.map((m) => tk(m.id)))}.${deps.length ? ` It leans on ${list(deps.map(tk))}.` : ''} This tour visits ${Math.min(max, fixed + picks.length)} places, from the entry point inward, so you build a mental model in a few minutes.`,
    why: 'A map first: knowing the main modules makes every file you open later easier to place.', facts: [{ label: 'Files', value: String(files.length) }, { label: 'Lines', value: loc.toLocaleString() }, { label: 'Languages', value: langs.slice(0, 3).join(', ') }, { label: 'Modules', value: String(g.modules.length) }],
    tryIt: ['Look at the colours: each colour is one module.', 'Press `?` for the legend and shortcuts.'], question: 'What does this project do, and how is it organised?' });

  const describe = (f: FileNode) => fileDescription(f, g, th);
  const sym = (f: FileNode) => keySymbols(f).map((s) => `${tk(s.name)} (${symDescription(s, g).replace(/\.$/, '').slice(0, 70)})`);
  const consumers = (f: FileNode) => `${plural(f.importedBy.length, 'file')} in ${plural(new Set(f.importedBy.map((i) => g.files.get(i)!.module)).size, 'module')}`;
  const ids = new Set<string>();
  const mk = (kind: StopKind, f: FileNode, title: string, subtitle: string, text: string, why: string, prevFile?: string): TourStop => {
    let id = `${kind}:${f.id}`; if (ids.has(id)) id += '#'; ids.add(id);
    return { id, kind, title, subtitle, files: [f.id], symbols: keySymbols(f, 3).map((s) => s.id), pathFromPrev: prevFile && prevFile !== f.id ? shortestFilePath(g, prevFile, f.id) : undefined, text, why,
      facts: [{ label: 'Lines', value: String(f.loc) }, { label: 'Imports', value: String(f.imports.length) }, { label: 'Used by', value: String(f.importedBy.length) }, { label: 'Module', value: f.module }],
      tryIt: [`Open ${tk(bn(f.id))} and skim the top: ${plural(f.symbols.length, 'symbol')} are defined.`, `Select it and press \`b\` to see its blast radius.`], question: '' };
  };
  const imp = (f: FileNode) => f.imports.map((i) => g.files.get(i)!).sort((a, b) => b.rank - a.rank).slice(0, 3);
  stops.push(mk('entry', entry, `Start here: ${bn(entry.id)}`, 'The entry point',
    `${tk(entry.id)} is where this project starts. ${describe(entry)}${imp(entry).length ? ` It pulls in ${plural(entry.imports.length, 'file')}, most importantly ${list(imp(entry).map((x) => tk(bn(x.id))))}.` : ''}${sym(entry).length ? ` Key definitions: ${list(sym(entry))}.` : ''}`,
    'Everything else in the tour is reachable from here, so reading this file first gives you the skeleton of the whole program.'));
  let prev = entry.id;
  for (const { f, kind } of picks) {
    const via = [...used].map((u) => g.files.get(u)!).find((u) => u && u.id !== f.id && u.imports.includes(f.id) && stops.some((s) => s.files[0] === u.id));
    if (kind === 'flow') stops.push(mk('flow', f, `Following the flow: ${bn(f.id)}`, via ? `Used by ${bn(via.id)}` : `${dist.get(f.id) ?? '?'} steps from the entry point`,
      `${tk(f.id)}${via ? ` is used by ${tk(bn(via.id))}, which you just saw` : ' sits close to the entry point'}. ${describe(f)}${sym(f).length ? ` It defines ${list(sym(f))}.` : ''}${imp(f).length ? ` In turn it relies on ${list(imp(f).map((x) => tk(bn(x.id))))}.` : ''}`,
      'This is the main path through the code: the pink line on the graph shows how you got here from the previous stop.', via && stops.some((s) => s.files[0] === via.id) ? via.id : prev));
    else if (kind === 'module') { const m = g.modules.find((x) => x.id === f.module)!; stops.push(mk('module', f, `The ${f.module} module`, `${plural(m.files.length, 'file')}, ${m.loc.toLocaleString()} lines`,
      `${tk(f.module)} is a separate area of the codebase (${plural(m.files.length, 'file')}). Its most central file is ${tk(bn(f.id))}: ${describe(f)}${sym(f).length ? ` Look for ${list(sym(f).slice(0, 3))}.` : ''} It is used by ${consumers(f)}.`,
      'Modules are the unit you will usually work in. Knowing each one\'s purpose tells you where a change belongs.', undefined)); }
    else stops.push(mk('foundation', f, `Foundation: ${bn(f.id)}`, `Used by ${consumers(f)}`,
      `${tk(f.id)} is relied on by ${consumers(f)}. ${describe(f)}${sym(f).length ? ` It provides ${list(sym(f))}.` : ''}`,
      'Changes here ripple outward, so read it carefully before editing it. Use the blast-radius view to see exactly who is affected.', undefined));
    prev = f.id;
  }
  if (testPick) { const dirs = [...new Set(tests.map((t) => (t.id.includes('/') ? t.id.slice(0, t.id.lastIndexOf('/')) : '.')))].slice(0, 3); const covers = testPick.imports.map((i) => g.files.get(i)!).filter((x) => !isTestPath(x.id)).slice(0, 3);
    stops.push({ ...mk('tests', testPick, 'How it is tested', `${plural(tests.length, 'test file')}`, `Tests live in ${list(dirs.map(tk))} (${plural(tests.length, 'file')}). A good example is ${tk(testPick.id)}${covers.length ? `, which exercises ${list(covers.map((x) => tk(bn(x.id))))}` : ''}. Read a test before the code it covers: it shows how the code is meant to be used.`, 'Tests are the most reliable documentation, and they tell you which commands to run before sending a change.'), files: [testPick.id, ...covers.map((c) => c.id)] }); }
  const cmds = runCommands(g); const hot = opts.health?.hotspots[0]; const cyc = opts.health?.cycles.find((c) => !c.typeOnly);
  const firstEdit = nonTest.find((f) => f.module === (topMods[0]?.id ?? '')) ?? nonTest[0];
  stops.push({ id: 'wrap', kind: 'wrap', title: 'Run it, then explore', subtitle: 'Where to go next', files: [entry.id], symbols: [],
    text: `${cmds.length ? `Useful commands: ${list(cmds.map(tk))}. ` : ''}${hot ? `Careful with ${tk(bn(hot.fileId))}: it changes often and ${hot.importedBy} files depend on it. ` : ''}${cyc ? `Known wart: a dependency cycle between ${list(cyc.files.slice(0, 3).map((f) => tk(bn(f))))}. ` : ''}To go deeper, search for a feature name with the box at the top, or ask a question in the chat; answers are cited and light up on the map.`,
    why: 'You now know the entry point, the main flow, the key modules and the foundations. The rest is detail you can look up as needed.',
    facts: cmds.slice(0, 3).map((c, i) => ({ label: ['Run', 'Then', 'And'][i], value: c })), tryIt: ['Open the Health tab to see risky files and cycles.', `Try asking: "Where would I add a new feature in ${firstEdit?.module ?? g.name}?"`], question: 'Where should a new contributor start, and what are the riskiest areas to change?' });

  const n = stops.length;
  stops.forEach((s, i) => { s.question = s.question || `This is stop ${i + 1} of ${n} in an onboarding tour, titled "${s.title}". Explain to a developer who is new to this project, in 4 to 6 sentences: what this part is for, how it works at a high level, and how it connects to the rest of the code. Mention two or three key names.`; if (s.kind === 'overview' || s.kind === 'wrap') s.question = i === 0 ? 'What does this project do, and how is it organised? Answer for a developer who has just joined (4 to 6 sentences).' : s.question; });
  return { title: `Onboarding tour of ${g.name}`, stops };
}

/** Retrieval hits for a stop, so the AI explains exactly this part of the code. */
export function tourHits(s: TourStop): Hits { return { symbols: s.symbols.map((id) => ({ id, score: 1 })), files: s.files.map((id) => ({ id, score: 1 })), broad: s.kind === 'overview', tokens: [] }; }

export function tourMarkdown(t: Tour, ai: Record<string, string> = {}): string {
  const L = [`# ${t.title}`, '', `${t.stops.length} stops, in reading order. Generated by CodeMap.`, ''];
  t.stops.forEach((s, i) => { L.push(`## ${i + 1}. ${s.title}`, '', `_${s.subtitle}_`, '', s.text, ''); if (ai[s.id]) L.push('**Explained:**', '', ai[s.id], ''); L.push(`**Why it matters:** ${s.why}`, ''); if (s.files.length) L.push(`**Files:** ${s.files.map((f) => '`' + f + '`').join(', ')}`, ''); if (s.facts.length) L.push(s.facts.map((f) => `${f.label}: ${f.value}`).join(' · '), ''); if (s.tryIt.length) L.push('**Try it:**', ...s.tryIt.map((x) => `- ${x}`), ''); });
  return L.join('\n').replace(/\n{3,}/g, '\n\n');
}
