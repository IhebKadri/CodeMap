import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { indexProject } from '../src/core/indexer';
import { analyzeHealth, findCycles, findGodFiles, findHotspots, healthMarkdown, longestChain, testReach } from '../src/core/health';
import type { ChurnResult } from '../src/core/git';

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const opts = (root: string) => ({ root, wasmDir: path.resolve('dist/wasm'), maxFileBytes: 1e6, maxFiles: 1000, extraIgnore: [] as string[] });

(async () => {
  const root = path.resolve('test/fixtures/app'); const g = await indexProject(opts(root));
  const readFile = async (rel: string) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return undefined; } };
  // cycles
  const cyc = findCycles(g); const real = cyc.filter((c) => !c.typeOnly); const typed = cyc.filter((c) => c.typeOnly);
  assert(real.length === 1 && real[0].files.sort().join() === 'src/cycle/a.ts,src/cycle/b.ts', 'real import cycle detected');
  assert(typed.length === 1 && typed[0].severity === 'low' && typed[0].files.some((f) => f.endsWith('painter.ts')), 'type-only cycle is reported separately as harmless (low)');
  assert(real[0].path[0] === real[0].path[real[0].path.length - 1] && real[0].path.length === 3 && real[0].culprits.length > 0, `cycle has a closed path and a fix suggestion (${real[0].path.map((p) => p.split('/').pop()).join('>')})`);
  // dead code
  const events: string[] = []; const rep = await analyzeHealth(g, { readFile, onProgress: (m) => events.push(m) });
  const byName = (n: string) => rep.dead.find((d) => d.name === n);
  assert(byName('neverUsed')?.kind === 'unused' && byName('neverUsed')?.confidence === 'high', 'unused export found with high confidence');
  assert(byName('wrapper')?.kind === 'unused', 'second unused export found');
  assert(byName('usedInternally')?.kind === 'over-exported', 'export used only inside its own file is "over-exported", not dead');
  assert(!byName('formatName') && !byName('UserService') && !byName('a') && !byName('b'), 'functions referenced from other files are never flagged');
  assert(!rep.dead.some((d) => d.fileId === 'src/main.ts' || d.fileId.startsWith('test/')), 'entry points and test files are skipped');
  assert(rep.dead.some((d) => d.kind === 'orphan-file' && d.fileId === 'src/deadcode.ts') === false, 'a file with a used export is not called an orphan');
  // test reach
  const tr = testReach(g); assert(tr.stat.hasTests && tr.tested.has('src/service.ts') && tr.tested.has('src/util/format.ts') && !tr.tested.has('src/deadcode.ts'), `test reach follows imports from tests (${tr.stat.pct}%)`);
  // hotspots
  const churn: ChurnResult = { commits: 80, shallow: false, days: 365, files: new Map() };
  for (const f of g.files.keys()) churn.files.set(f, { commits: 1, authors: 3, last: Date.now() / 1000, recent90: 0 });
  churn.files.set('src/service.ts', { commits: 40, authors: 1, last: Date.now() / 1000, recent90: 12 }); churn.files.set('src/deadcode.ts', { commits: 30, authors: 4, last: 0, recent90: 0 });
  churn.files.set('src/util/format.ts', { commits: 25, authors: 2, last: 0, recent90: 3 });
  const hs = findHotspots(g, churn, tr.tested);
  const svc = hs.find((h) => h.fileId === 'src/service.ts');
  assert(hs.slice(0, 2).map((h) => h.fileId).sort().join() === 'src/service.ts,src/util/format.ts' && !!svc && svc.tags.includes('single author') && svc.tags.includes('changes often'), `busy + central files lead the ranking (${hs.map((h) => h.fileId.split('/').pop() + ':' + h.score).join(', ')})`);
  assert(hs.every((h) => h.score >= 20) && !hs.some((h) => h.fileId.startsWith('test/')), 'hotspots exclude tests and noise');
  const rep2 = await analyzeHealth(g, { readFile, churn });
  assert(rep2.git.available && rep2.parts.find((p) => p.key === 'hotspots')!.na === false, 'hotspots score is active when git history exists');
  assert(rep.git.available === false && rep.parts.find((p) => p.key === 'hotspots')!.na === true, 'without git the hotspot part is marked n/a and excluded from the score');
  const shallow = await analyzeHealth(g, { readFile, churn: { ...churn, shallow: true, commits: 1 } }); assert(!shallow.git.available && /shallow/.test(shallow.git.note!), 'shallow clone is detected and explained');
  assert(rep.score >= 0 && rep.score <= 100 && 'ABCDF'.includes(rep.grade) && rep.parts.reduce((a, p) => a + p.weight, 0) === 100, `score ${rep.score}/${rep.grade}, weights sum to 100`);
  assert(rep.recommendations.length > 0 && /cycle/i.test(rep.recommendations[0]), 'recommendations lead with the most serious issue');
  assert(longestChain(g).depth >= 3, `longest chain computed (${longestChain(g).depth})`);
  const md = healthMarkdown(g, rep2); assert(/# Code health/.test(md) && /Dependency cycles/.test(md) && /Hotspots/.test(md), 'markdown report has all sections');
  assert(events.length > 0, 'progress callbacks fire');
  // god files
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-god-')); fs.writeFileSync(path.join(tmp, 'big.ts'), Array.from({ length: 900 }, (_, i) => `export function f${i}() { return ${i}; }`).join('\n')); fs.writeFileSync(path.join(tmp, 'small.ts'), 'export const a = 1;\n');
  const g2 = await indexProject(opts(tmp)); const god = findGodFiles(g2); assert(god.length === 1 && god[0].fileId === 'big.ts' && god[0].reasons.length === 2, `god file detected (${god[0]?.reasons.join(', ')})`);
  fs.rmSync(tmp, { recursive: true, force: true });
  // scale: health on a large synthetic project stays fast
  const big = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-big-')); for (let d = 0; d < 20; d++) { fs.mkdirSync(path.join(big, `m${d}`)); for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(big, `m${d}`, `f${i}.ts`), `import { f${(i + 1) % 100} } from './f${(i + 1) % 100}';\nexport function f${i}() { return f${(i + 1) % 100}(); }\n`); }
  const g3 = await indexProject(opts(big)); const t0 = Date.now(); const rep3 = await analyzeHealth(g3, { readFile: async (rel) => fs.readFileSync(path.join(big, rel), 'utf8') });
  assert(Date.now() - t0 < 8000 && rep3.cycles.some((c) => c.size === 100), `2000-file ring cycles analysed in ${Date.now() - t0}ms`);
  fs.rmSync(big, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
