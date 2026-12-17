import { JSDOM, VirtualConsole } from 'jsdom';
import * as fs from 'fs';
import * as path from 'path';
import { indexProject } from '../src/core/indexer';
import { blastRadius, impactMarkdown } from '../src/core/impact';
import { analyzeHealth } from '../src/core/health';
import { buildTour } from '../src/core/tour';
import { fileDescription, fileRoles, symDescription, thresholds } from '../src/core/describe';
import type { GraphPayload, SymPayload } from '../src/ext/protocol';

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
(async () => {
  const root = path.resolve('test/fixtures/app');
  const g = await indexProject({ root, wasmDir: path.resolve('dist/wasm'), maxFileBytes: 1e6, maxFiles: 1000, extraIgnore: [] });
  const th = thresholds(g);
  const payload: GraphPayload = {
    name: g.name, entry: g.entryPoints, ai: { ready: false, label: '', provider: 'gemini' },
    files: [...g.files.values()].map((f) => ({ id: f.id, lang: f.lang, loc: f.loc, rank: f.rank, module: f.module, imports: f.imports.length, importedBy: f.importedBy.length, symbols: f.symbols.length, desc: fileDescription(f, g, th), roles: fileRoles(f, g, th) })),
    edges: g.fileEdges.map((e) => ({ s: e.s, t: e.t, type: e.type === 'calls' ? 'calls' : 'imports', w: e.w })),
    modules: g.modules.map((m) => ({ id: m.id, files: m.files.length })), stats: { files: g.files.size, loc: 1, langs: g.langs, truncated: false, ms: 5 },
  };
  assert(payload.files.every((f) => f.desc.length > 0), 'every file has a description');
  assert(fileRoles(g.files.get('src/main.ts')!, g, th).includes('entry point'), 'entry point role detected');
  const sym = [...g.symbols.values()].find((s) => s.name === 'getUser')!;
  console.log('  sample desc:', JSON.stringify(fileDescription(g.files.get('src/service.ts')!, g, th)), '|', JSON.stringify(symDescription(sym, g)));

  // controller HTML body (same template the extension uses)
  const src = fs.readFileSync('src/ext/controller.ts', 'utf8'); const body = src.slice(src.indexOf('<body>') + 6, src.indexOf('<script nonce'));
  const warns: string[] = []; const vc = new VirtualConsole(); vc.on('warn', (m: string) => { if (!/wheel sensitivity/.test(m)) warns.push(m); }); vc.on('jsdomError', (e: Error) => warns.push('JSDOM: ' + e.message));
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://x.test/', virtualConsole: vc });
  const w = dom.window as any; const sent: any[] = []; const errors: string[] = [];
  w.acquireVsCodeApi = () => ({ postMessage: (m: any) => sent.push(m), getState: () => undefined, setState: () => undefined });
  const noop = new Proxy(function () { /* */ }, { get: (_t, k) => (k === 'canvas' ? {} : k === 'measureText' ? () => ({ width: 10 }) : () => undefined), set: () => true, apply: () => undefined });
  w.HTMLCanvasElement.prototype.getContext = () => noop; w.ResizeObserver = class { observe() { /* */ } disconnect() { /* */ } };
  w.addEventListener('error', (e: any) => errors.push(String(e.message))); w.requestAnimationFrame = (f: any) => setTimeout(f, 0);
  w.__CM_TEST__ = true; w.eval(fs.readFileSync('dist/webview.js', 'utf8'));
  assert(sent.some((m) => m.type === 'ready'), 'webview boots and says ready (all element ids exist)');
  const post = (m: unknown) => w.dispatchEvent(new w.MessageEvent('message', { data: m }));
  const stats = () => w.document.getElementById('stats').textContent as string; const tick = () => new Promise((r) => setTimeout(r, 60));
  post({ type: 'graph', data: payload }); await tick();
  console.log('  stats:', stats());
  assert(/Showing \d+ of \d+ files/.test(stats()), 'graph renders and stats line shows counts');
  assert(w.document.querySelectorAll('#pExplorer .trow').length > 0, 'explorer tree is populated');
  assert(w.document.querySelectorAll('#pFilters .fsec').length >= 6, 'filters panel built');
  const click = (id: string) => w.document.getElementById(id).click();
  for (const id of ['lyTree', 'lyGroups', 'lyLayers']) { click(id); await tick(); assert(w.document.getElementById(id).classList.contains('on'), `layout button ${id} works`); }
  // filter interaction: hide tests + python language
  w.document.getElementById('t_filters').click(); await tick();
  const boxes = [...w.document.querySelectorAll('#pFilters label.chk')] as any[]; const lbl = (t: string) => boxes.find((b) => b.textContent.includes(t));
  assert(w.document.querySelectorAll('#pExplorer .trow.file').length > 0, 'explorer lists files'); const before = stats(); const py = lbl('python'); py.querySelector('input').click(); await new Promise((r) => setTimeout(r, 250));
  assert(stats() !== before && /1 filter/.test(stats()), `language filter changes graph: "${stats()}"`);
  w.document.querySelector('#pFilters .reset').click(); await tick(); assert(!/filter/.test(stats()), 'reset filters');
  for (const p of ['architecture', 'flow', 'hotspots', 'all']) { const b = ([...w.document.querySelectorAll('.presets button')] as any[]).find((x) => x.title && x.textContent.toLowerCase().includes(p === 'flow' ? 'entry' : p === 'all' ? 'everything' : p)); b.click(); await new Promise((r) => setTimeout(r, 250)); console.log(`  preset ${p}:`, stats()); }
  // style panel + help + symbols round trip
  w.document.getElementById('t_style').click(); await tick(); const sel = w.document.querySelector('#pStyle select') as any; if (sel) { sel.value = sel.options[sel.options.length - 1].value; sel.dispatchEvent(new w.Event('change')); await tick(); }
  click('bHelp'); await tick(); assert(!w.document.getElementById('help').hidden, 'help card opens');
  const fileId = 'src/service.ts'; const sp: SymPayload = { fileId, symbols: [...g.files.get(fileId)!.symbols].map((s) => ({ id: s.id, name: s.name, qname: s.qname, kind: s.kind, line: s.line, exported: s.exported, desc: symDescription(s, g) })), edges: [] };
  const sf = [...w.document.querySelectorAll('#pExplorer .trow.file')].find((r: any) => r.textContent.includes('service.ts')) as any; sf.click(); await new Promise((r) => setTimeout(r, 700));
  assert(sent.some((m) => m.type === 'detail' && m.fileId === fileId), 'clicking a file in the explorer requests its documentation');
  post({ type: 'detail', data: { ref: fileId, title: fileId, subtitle: 'typescript', badges: [{ label: 'hub', hint: 'x' }], metrics: [{ label: 'Lines', value: '12' }], purpose: 'p', members: sp.symbols.map((s) => ({ id: s.id, name: s.name, kind: s.kind, line: s.line, sig: '', desc: s.desc, exported: s.exported })), groups: [{ title: 'Imports', items: [{ id: 'src/util/format.ts', label: 'src/util/format.ts', kind: 'file' }] }], fileId } }); await tick();
  assert(w.document.querySelectorAll('#detail .mem').length === sp.symbols.length && w.document.querySelector('#detail .metrics'), 'detail card shows members and metrics');
  post({ type: 'symbols', data: sp }); await tick();
  post({ type: 'retrieved', id: 1, sources: [], highlight: { symbols: [sym.id], files: [fileId], path: undefined, cited: false }, broad: false }); await new Promise((r) => setTimeout(r, 700));
  assert(warns.length === 0, `Cytoscape accepted every style value (${warns.slice(0, 2).join(' | ').slice(0, 200)})`);
  // ======================= blast radius / impact view =======================
  const cyw0 = w.__cm.cy; const nodeCount0 = cyw0.nodes().length; const br = blastRadius(g, { files: ['src/util/format.ts'] });
  const impactPayload = { kind: 'node', title: 'Blast radius of format.ts', subtitle: 'src/util/format.ts', risk: br.risk, reasons: br.reasons, seeds: br.seeds, files: Object.fromEntries(br.files), symbols: {}, possible: [], parents: {}, byDepth: br.byDepth.map((b) => ({ depth: b.depth, files: b.files, total: b.files.length })), counts: { files: br.files.size - 1, functions: 0, modules: br.modules.length, tests: br.tests.length }, modules: br.modules, tests: br.tests, maxDepth: br.maxDepth };
  click('bImpact'); await tick(); const menuItems = [...w.document.querySelectorAll('#impactMenu .mi')] as any[];
  assert(menuItems.length === 4, 'impact menu offers blast radius + 3 PR modes');
  menuItems[2].click(); assert(sent.some((m) => m.type === 'prImpact' && m.mode === 'branch'), 'choosing "this branch vs main" asks the host for a PR impact');
  menuItems[0].click(); await tick(); assert(sent.some((m) => m.type === 'impact' && m.fileId === 'src/service.ts'), 'blast radius of the selected node asks the host for that file');
  w.__cm.cy.nodes().removeClass('sel'); w.document.getElementById('detail').querySelector('.x')?.click(); await tick();
  post({ type: 'impact', data: impactPayload }); await new Promise((r) => setTimeout(r, 500));
  const card = w.document.getElementById('impact'); assert(!card.hidden && /Blast radius of format.ts/.test(card.textContent) && card.querySelector('.risk') && card.querySelectorAll('.metrics b').length === 4, 'impact card shows title, risk banner and counts');
  const nodes = cyw0.nodes(); const seed = nodes.filter('[imp = 0]'); const lvl1 = nodes.filter('[imp = 1]');
  assert(seed.length === 1 && lvl1.length >= 2 && cyw0.edges('[?ripple]').length >= 2, `seed + directly-affected nodes are tagged on the graph (${seed.length}/${lvl1.length}), ripple edges flagged`);
  const rr = (n: any) => Math.hypot(n.position().x, n.position().y); const lvl2 = nodes.filter('[imp = 2]');
  assert(rr(seed[0]) < 5 && lvl1.every((n: any) => rr(n) > 80) && (!lvl2.length || rr(lvl2[0]) > rr(lvl1[0])), 'ripple layout: seed in the centre, consequences on outer rings');
  const rng = card.querySelector('input[type=range]'); rng.value = '1'; rng.dispatchEvent(new w.Event('input')); await new Promise((r) => setTimeout(r, 400));
  assert(cyw0.nodes().length < nodes.length || lvl2.length === 0, 'depth slider hides farther dependents');
  card.querySelector('.acts .primary').click(); assert(sent.some((m) => m.type === 'export' && m.what === 'impact' && m.how === 'copy'), 'copy-as-Markdown asks the host to put the report on the clipboard');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise((r) => setTimeout(r, 400));
  assert(card.hidden && cyw0.nodes('[imp]').length === 0 && cyw0.nodes().length === nodeCount0, 'Esc exits impact mode and restores the previous graph exactly');
  assert(/Risk: /.test(impactMarkdown(g, br, 'x')), 'impact markdown available');

  // ======================= health tab =======================
  const rep = await analyzeHealth(g, { readFile: async (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return undefined; } } });
  w.document.getElementById('t_health').click(); await tick(); assert(/Run health check/.test(w.document.getElementById('pHealth').textContent), 'health tab starts with an explanation and a run button');
  w.document.querySelector('#pHealth .primary').click(); assert(sent.some((m) => m.type === 'health' && m.force), 'run button asks the host');
  post({ type: 'busy', what: 'health', msg: 'Scanning…', pct: 40 }); await tick(); assert(!!w.document.querySelector('#pHealth progress'), 'health shows progress while running');
  post({ type: 'idle', what: 'health' }); post({ type: 'health', data: rep }); await tick();
  const hp = w.document.getElementById('pHealth'); assert(hp.querySelector('.ring') && hp.querySelectorAll('.part').length === 5 && /Health · [A-F]/.test(w.document.getElementById('t_health').textContent), `health report renders score ring, 5 sub-scores and tab grade (${w.document.getElementById('t_health').textContent})`);
  assert(hp.querySelectorAll('.hsec').length >= 4 && /Dependency cycles/.test(hp.textContent) && /neverUsed/.test(hp.textContent), 'sections list cycles and unused code');
  const cycRow = hp.querySelector('.hsec .hrow2') as any; cycRow.click(); await new Promise((r) => setTimeout(r, 700));
  assert(cyw0.elements('.path').length > 0 || cyw0.nodes('.pathnode').length > 0, 'clicking a cycle highlights its files and import path on the graph');
  ([...hp.querySelectorAll('.mini button')] as any[]).find((b) => /badge/.test(b.textContent)).click(); assert(sent.some((m) => m.type === 'copyText' && /img\.shields\.io/.test(m.text)), 'README badge can be copied');
  w.document.getElementById('bClear').click();

  // ======================= guided tour =======================
  const tour = buildTour(g); click('bTour'); assert(sent.some((m) => m.type === 'tour'), 'Tour button asks the host for a tour');
  post({ type: 'tour', data: tour, aiReady: true }); await new Promise((r) => setTimeout(r, 600));
  const tc = w.document.getElementById('tour'); assert(!tc.hidden && /Stop 1 of/.test(tc.textContent) && tc.querySelectorAll('.dot2').length === tour.stops.length, 'tour overlay shows stop 1 with a dot per stop');
  assert(sent.some((m) => m.type === 'tourExplain' && m.stopId === tour.stops[0].id), 'AI narration is requested for the first stop when AI is ready');
  post({ type: 'tourAi', stopId: tour.stops[0].id, state: 'token', text: 'This project formats names' }); await tick(); assert(/formats names/.test(tc.textContent), 'AI narration streams into the card');
  post({ type: 'tourAi', stopId: tour.stops[0].id, state: 'done', text: 'This project formats names [1].', result: { answer: '', sources: [{ n: 1, kind: 'file', label: 'x', fileId: 'src/main.ts' }], highlight: { symbols: [], files: [], cited: true }, confidence: 'high', unverified: [] } }); await tick();
  assert(tc.querySelectorAll('.cite').length === 1, 'citations in the narration are clickable');
  const nextBtn = () => [...tc.querySelectorAll('.tnav button')].find((b: any) => /Next|Finish/.test(b.textContent)) as any;
  nextBtn().click(); await new Promise((r) => setTimeout(r, 700)); assert(/Stop 2 of/.test(tc.textContent) && cyw0.nodes('.hl, .hlr').length > 0, 'Next moves to stop 2 and highlights its files on the graph');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); await new Promise((r) => setTimeout(r, 300)); assert(/Stop 3 of/.test(tc.textContent), 'right-arrow key advances');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); await new Promise((r) => setTimeout(r, 300)); assert(/Stop 2 of/.test(tc.textContent), 'left-arrow key goes back');
  [...tc.querySelectorAll('.tnav .mini-act')].find((b: any) => /Copy/.test(b.textContent)).click(); assert(sent.some((m) => m.type === 'export' && m.what === 'tour'), 'tour can be exported');
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await tick(); assert(tc.hidden, 'Esc ends the tour');

  // zoom: wheel is intercepted, coalesced per frame, and changes zoom in the right direction at a snappy rate
  const cyw = w.__cm.cy; const el = w.document.getElementById('cy'); const z0 = cyw.zoom();
  const ev = (dy: number) => new w.WheelEvent('wheel', { deltaY: dy, deltaMode: 0, clientX: 10, clientY: 10, bubbles: true, cancelable: true });
  const e1 = ev(-100); el.dispatchEvent(e1); await new Promise((r) => setTimeout(r, 40)); const z1 = cyw.zoom();
  assert(e1.defaultPrevented && z1 / z0 > 1.15 && z1 / z0 < 1.35, `one wheel tick zooms in ~${(z1 / z0).toFixed(2)}x and page scroll is prevented`);
  for (let i = 0; i < 10; i++) el.dispatchEvent(ev(100)); await new Promise((r) => setTimeout(r, 40)); const z2 = cyw.zoom();
  assert(z2 < z1 && z2 >= cyw.minZoom(), `10 rapid ticks are coalesced into a single frame update (zoom ${z1.toFixed(2)} -> ${z2.toFixed(2)})`);
  // adaptive layout classes at different widths
  for (const [width, expect] of [[1400, { side: false, ovSide: false, chat: false }], [900, { side: true, ovSide: false, chat: false }], [500, { side: true, ovSide: false, chat: true }]] as const) {
    const d2 = new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://x.test/', virtualConsole: vc });
    const w2 = d2.window as any; Object.defineProperty(w2.document.getElementById('app'), 'clientWidth', { value: width });
    w2.acquireVsCodeApi = () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined }); w2.HTMLCanvasElement.prototype.getContext = () => noop; w2.ResizeObserver = class { observe() { /* */ } disconnect() { /* */ } }; w2.requestAnimationFrame = (f: any) => setTimeout(f, 0);
    w2.eval(fs.readFileSync('dist/webview.js', 'utf8')); const cl = w2.document.getElementById('app').classList;
    assert(cl.contains('hide-side') === expect.side && cl.contains('ov-side') === expect.ovSide && cl.contains('hide-chat') === expect.chat, `panels at ${width}px -> ${[...cl].join(' ') || '(all inline)'}`);
    if (width === 900) { w2.document.getElementById('bPanels').click(); assert(cl.contains('ov-side') && !cl.contains('hide-side'), 'side panel opens as overlay at 900px so the graph keeps its space'); }
  }
  assert(errors.length === 0, `no runtime errors in the webview (${errors.join('; ')})`);
  process.exit(process.exitCode ?? 0);
})().catch((e) => { console.error(e); process.exit(1); });
