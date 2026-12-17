import { ViewModel } from '../webview/viewmodel';
import { layeredLayout, treeLayout, rippleLayout } from '../webview/layouts';
import { compileText, defaultFilters, activeFilterCount } from '../webview/filters';
import type { GFile } from '../src/ext/protocol';
const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const mk = (id: string, module: string, extra: Partial<GFile> = {}): GFile => ({ id, lang: id.endsWith('.py') ? 'python' : 'typescript', loc: 100, rank: 0.1, module, imports: 0, importedBy: 0, symbols: 0, desc: '', roles: [], ...extra });

const files: GFile[] = [];
for (let d = 0; d < 6; d++) for (let k = 0; k < 60; k++) files.push(mk(`pkg${d}/sub${k % 3}/f${k}.ts`, `pkg${d}`, { rank: (k + 1) / 60 }));
files.push(mk('pkg0/sub0/f0.test.ts', 'pkg0'), mk('pkg0/tools/run.py', 'pkg0', { loc: 5 }));
const edges = [
  { s: 'pkg0/sub0/f0.ts', t: 'pkg1/sub1/f1.ts', type: 'imports' as const, w: 1 }, { s: 'pkg0/sub0/f3.ts', t: 'pkg1/sub1/f4.ts', type: 'imports' as const, w: 1 },
  { s: 'pkg0/sub0/f6.ts', t: 'pkg0/sub0/f9.ts', type: 'calls' as const, w: 2 }, { s: 'pkg0/sub0/f0.test.ts', t: 'pkg0/sub0/f0.ts', type: 'imports' as const, w: 1 },
];
const vm = new ViewModel(); vm.setData(files, edges); vm.autoCollapse(120);
let b = vm.build();
assert(b.nodes.length <= 140 && b.nodes.length > 5, `auto-collapse keeps ${files.length} files under the cap (${b.nodes.length} nodes)`);
assert(b.edges.some((e) => e.type === 'imports' && e.w === 2), 'edges between collapsed folders aggregate weights');

// filters
const f = () => { const x = defaultFilters(); return x; };
vm.collapsed.clear(); let x = f(); x.relations.imports = false; vm.setFilters(x); b = vm.build();
assert(!b.edges.some((e) => e.type === 'imports') && b.edges.some((e) => e.type === 'calls'), 'relation toggle hides imports but keeps calls');
x = f(); x.hideTests = true; vm.setFilters(x); assert(![...vm.visibleFiles()].some((i) => i.includes('.test.')), 'hide tests');
x = f(); x.hiddenModules = ['pkg1', 'pkg2', 'pkg3', 'pkg4', 'pkg5']; vm.setFilters(x); assert(vm.visibleFiles().size === 62, 'module filter');
x = f(); x.hiddenLangs = ['python']; vm.setFilters(x); assert(!vm.visibleFiles().has('pkg0/tools/run.py'), 'language filter');
x = f(); x.minLoc = 50; vm.setFilters(x); assert(!vm.visibleFiles().has('pkg0/tools/run.py'), 'min lines filter');
x = f(); x.include = 'pkg0/*, pkg1'; x.exclude = 'sub2'; vm.setFilters(x); assert([...vm.visibleFiles()].every((i) => /^pkg[01]/.test(i) && !i.includes('sub2')), 'include/exclude with wildcard');
x = f(); x.topPercent = 10; vm.setFilters(x); assert(vm.visibleFiles().size > 0 && vm.visibleFiles().size < 60, `top-10% importance keeps ${vm.visibleFiles().size} files`);
x = f(); x.hideIsolated = true; vm.setFilters(x); vm.mode = 'layers'; b = vm.build(); assert(b.nodes.length === 7 && b.nodes.every((n) => n.kind !== 'dir-open'), `hide isolated leaves only connected files (${b.nodes.length})`);
x = f(); x.focus = { id: 'pkg0/sub0/f0.ts', depth: 1, dir: 'both' }; vm.setFilters(x); assert([...vm.visibleFiles()].sort().join() === 'pkg0/sub0/f0.test.ts,pkg0/sub0/f0.ts,pkg1/sub1/f1.ts', 'focus depth 1 shows direct neighbours only');
x.focus = { id: 'pkg0/sub0/f0.ts', depth: 1, dir: 'out' }; vm.setFilters(x); assert(vm.visibleFiles().size === 2, 'focus direction=out');
assert(activeFilterCount(x) === 1 && activeFilterCount(defaultFilters()) === 0, 'active filter counter');
assert(compileText('a*b, c')!('xaZZb') && compileText('a*b, c')!('abc') && !compileText('q')!('zzz'), 'text filter wildcards');

// modes
vm.setFilters(f()); vm.collapsed.clear(); vm.setData(files.slice(0, 20), []); vm.mode = 'groups'; b = vm.build();
assert(b.nodes.some((n) => n.kind === 'file' && n.parent?.startsWith('d:')), 'groups mode nests files in folder compounds');
vm.mode = 'tree'; b = vm.build(); assert(b.nodes.every((n) => !n.parent) && b.edges.some((e) => e.type === 'contains'), 'tree mode is flat with containment edges');
vm.mode = 'layers'; b = vm.build(); assert(!b.nodes.some((n) => n.kind === 'dir-open'), 'layers mode shows no folder boxes');

// layered layout
const ln = ['a', 'b', 'c', 'd', 'x', 'y', 'lone'].map((id) => ({ id, w: 80 }));
const p = layeredLayout(ln, [{ s: 'a', t: 'b' }, { s: 'b', t: 'c' }, { s: 'a', t: 'd' }, { s: 'c', t: 'b' }, { s: 'x', t: 'y' }], { dir: 'down', group: () => 'g' });
assert(p.get('a')!.y < p.get('b')!.y && p.get('b')!.y < p.get('d')!.y + 1 && p.get('lone')!.y > p.get('c')!.y, 'layers: importers above imported, loose nodes at the bottom');
assert(p.get('b')!.y === p.get('c')!.y, 'layers: cycle members share a layer (no crash)');
const pts = [...p.values()]; let overlap = false; for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < 30) overlap = true;
assert(!overlap, 'layers: no overlapping nodes');
const big = Array.from({ length: 300 }, (_, i) => ({ id: 'n' + i, w: 70 })); const be = big.slice(1).map((n, i) => ({ s: 'n' + Math.floor(i / 4), t: n.id }));
const t0 = Date.now(); const bp = layeredLayout(big, be, { dir: 'right', group: () => 'g' }); assert(bp.size === 300 && Date.now() - t0 < 1500, `layers: 300 nodes laid out in ${Date.now() - t0}ms`);
// tree layout
const par = new Map<string, string | undefined>([['r', undefined], ['a', 'r'], ['b', 'r'], ['a1', 'a'], ['a2', 'a']]);
const tp = treeLayout(['r', 'a', 'b', 'a1', 'a2'], par, (m, n) => m.localeCompare(n), { dir: 'right' });
assert(tp.get('r')!.x < tp.get('a')!.x && tp.get('a')!.y > tp.get('a1')!.y && tp.get('a')!.y < tp.get('a2')!.y, 'tree: parent centred among children, depth maps to x');

// ---- impact view
{
  const v = new ViewModel(); v.setData([mk('a.ts', 'm'), mk('b.ts', 'm'), mk('c.ts', 'n'), mk('d.ts', 'n'), mk('z.ts', 'z')], [{ s: 'b.ts', t: 'a.ts', type: 'imports', w: 1 }, { s: 'c.ts', t: 'b.ts', type: 'imports', w: 1 }, { s: 'd.ts', t: 'c.ts', type: 'imports', w: 1 }]);
  v.impact = { levels: new Map([['a.ts', 0], ['b.ts', 1], ['c.ts', 2], ['d.ts', 3]]), symLevels: new Map(), maxShown: 2, only: true, layout: 'ripple' };
  let r = v.build(); assert(r.nodes.map((n) => n.id).sort().join() === 'f:a.ts,f:b.ts,f:c.ts', 'impact view shows only affected files up to the chosen depth');
  assert(r.nodes.find((n) => n.id === 'f:b.ts')!.imp === 1 && r.edges.every((e) => e.ripple), 'nodes carry their ripple level and edges are flagged as ripple edges');
  v.impact.only = false; v.impact.maxShown = 9; r = v.build(); assert(r.nodes.some((n) => n.id === 'f:z.ts' && n.imp === undefined), 'with "only affected" off, unrelated files stay (unlevelled)');
  const nodes = [{ id: 'a', level: 0, group: 'm', w: 60 }, ...Array.from({ length: 12 }, (_, i) => ({ id: 'b' + i, level: 1, group: 'm', w: 60 })), ...Array.from({ length: 30 }, (_, i) => ({ id: 'c' + i, level: 2, group: 'n', w: 60 }))];
  const rp = rippleLayout(nodes); const rad = (id: string) => Math.hypot(rp.get(id)!.x, rp.get(id)!.y);
  assert(rad('a') === 0 && rad('b0') > 100 && rad('c0') > rad('b0') + 100, 'ripple: seed at the centre, each level on a wider ring');
  const rs = [...rp.values()]; let tight = false; for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) if (Math.hypot(rs[i].x - rs[j].x, rs[i].y - rs[j].y) < 45) tight = true;
  assert(!tight, 'ripple: nodes do not overlap, even when a ring is crowded');
}
