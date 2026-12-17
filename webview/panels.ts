import { $, debounce, h } from './dom';
import { ViewModel } from './viewmodel';
import { activeFilterCount, defaultFilters, FilterState, StyleState, SYMBOL_KINDS } from './filters';
import type { GraphPayload } from '../src/ext/protocol';

export interface PanelCtx {
  vm: ViewModel; style: StyleState; graph(): GraphPayload | undefined;
  modColor(m: string): string; langColor(l: string): string;
  apply(what: 'filters' | 'style' | 'layout'): void; resetFilters(): void; applyPreset(name: string): void;
  reveal(t: { fileId?: string; symId?: string }): void; focusFolder(p: string): void;
  collapseAll(): void; expandAll(): void; autoFit(): void; clearFocus(): void; showSide(): void;
}
type Tab = 'explorer' | 'filters' | 'style' | 'health';

export function initSide(ctx: PanelCtx) {
  const side = $('side'); const panes: Record<Tab, HTMLElement> = { explorer: $('pExplorer'), filters: $('pFilters'), style: $('pStyle'), health: $('pHealth') };
  let tab: Tab = 'explorer';
  const setTab = (t: Tab) => {
    tab = t; for (const k of Object.keys(panes) as Tab[]) { panes[k].hidden = k !== t; $(`t_${k}`).classList.toggle('on', k === t); $(`t_${k}`).setAttribute('aria-selected', String(k === t)); }
  };
  for (const t of Object.keys(panes) as Tab[]) $(`t_${t}`).onclick = () => { setTab(t); ctx.showSide(); };

  // ---------------- explorer
  const open = new Set<string>(); const sel = { id: '' };
  const drawExplorer = () => {
    const g = ctx.graph(); const root = panes.explorer; root.textContent = ''; if (!g) return;
    const vis = ctx.vm.visibleFiles();
    type Dir = { name: string; path: string; dirs: Map<string, Dir>; files: string[]; count: number };
    const top: Dir = { name: '', path: '', dirs: new Map(), files: [], count: 0 };
    for (const f of g.files) { let d = top; d.count++; const parts = f.id.split('/'); parts.pop(); let p = ''; for (const s of parts) { p = p ? `${p}/${s}` : s; let n = d.dirs.get(s); if (!n) { n = { name: s, path: p, dirs: new Map(), files: [], count: 0 }; d.dirs.set(s, n); } n.count++; d = n; } d.files.push(f.id); }
    const info = new Map(g.files.map((f) => [f.id, f]));
    const list = h('div', { class: 'tree', role: 'tree' });
    const render = (d: Dir, into: HTMLElement, depth: number) => {
      for (const sub of [...d.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        const isOpen = open.has(sub.path); const row = h('div', { class: 'trow dir', style: `padding-left:${6 + depth * 14}px`, role: 'treeitem', 'aria-expanded': String(isOpen) }, h('span', { class: 'car' }, isOpen ? '▾' : '▸'), h('span', { class: 'nm' }, sub.name), h('span', { class: 'ct' }, String(sub.count)));
        row.onclick = () => { if (open.has(sub.path)) open.delete(sub.path); else open.add(sub.path); drawExplorer(); };
        const loc = h('button', { class: 'loc', title: 'Show this folder in the graph' }, '◎'); loc.onclick = (e) => { e.stopPropagation(); ctx.focusFolder(sub.path); }; row.append(loc);
        into.append(row); if (isOpen) render(sub, into, depth + 1);
      }
      for (const id of d.files.sort()) {
        const f = info.get(id)!; const hidden = !vis.has(id); const row = h('div', { class: `trow file${hidden ? ' hid' : ''}${sel.id === id ? ' on' : ''}`, style: `padding-left:${6 + depth * 14 + 12}px`, role: 'treeitem', title: `${id}\n${f.desc}${hidden ? '\n(hidden by filters)' : ''}` },
          h('i', { class: 'dot' }), h('span', { class: 'nm' }, id.split('/').pop()), ...f.roles.filter((r) => ['entry point', 'hub', 'test'].includes(r)).map((r) => h('span', { class: `tag ${r.replace(' ', '-')}` }, r === 'entry point' ? 'entry' : r)));
        (row.firstChild as HTMLElement).style.background = ctx.modColor(f.module);
        row.onclick = () => { sel.id = id; ctx.reveal({ fileId: id }); drawExplorer(); };
        into.append(row);
      }
    };
    const bar = h('div', { class: 'ebar' }); const ea = h('button', {}, 'Expand all'); ea.onclick = () => { const walk = (d: Dir) => { for (const s of d.dirs.values()) { open.add(s.path); walk(s); } }; walk(top); drawExplorer(); };
    const ca = h('button', {}, 'Collapse all'); ca.onclick = () => { open.clear(); drawExplorer(); }; bar.append(ea, ca);
    if (!open.size) for (const s of top.dirs.values()) if (top.dirs.size <= 8) open.add(s.path);
    render(top, list, 0); root.append(bar, list);
  };
  const scrollExplorerTo = (fileId: string) => { sel.id = fileId; const parts = fileId.split('/'); parts.pop(); let p = ''; for (const s of parts) { p = p ? `${p}/${s}` : s; open.add(p); } drawExplorer(); (panes.explorer.querySelector('.trow.on') as HTMLElement | null)?.scrollIntoView?.({ block: 'center' }); };

  // ---------------- filters
  const F = (): FilterState => ctx.vm.filters; const apply = debounce(() => ctx.apply('filters'), 140);
  const sec = (title: string, ...kids: (Node | null)[]) => h('section', { class: 'fsec' }, h('h4', {}, title), ...kids);
  const check = (label: string, get: () => boolean, set: (v: boolean) => void, hint?: string, swatch?: string) => {
    const i = h('input', { type: 'checkbox' }); i.checked = get(); i.onchange = () => { set(i.checked); apply(); drawFilters(); };
    const l = h('label', { class: 'chk', title: hint ?? '' }, i, swatch ? h('span', { class: `sw ${swatch}` }) : null, label); return l;
  };
  const range = (label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, fmt: (v: number) => string) => {
    const out = h('output', {}, fmt(get())); const i = h('input', { type: 'range', min: String(min), max: String(max), step: String(step) }); i.value = String(get());
    i.oninput = () => { set(Number(i.value)); out.textContent = fmt(Number(i.value)); apply(); };
    return h('label', { class: 'rng' }, h('span', {}, label), i, out);
  };
  const text = (label: string, ph: string, get: () => string, set: (v: string) => void) => { const i = h('input', { type: 'text', placeholder: ph, spellcheck: 'false' }); i.value = get(); i.oninput = () => { set(i.value); apply(); }; return h('label', { class: 'txt' }, h('span', {}, label), i); };
  const drawFilters = () => {
    const g = ctx.graph(); const root = panes.filters; const keepScroll = root.scrollTop; root.textContent = ''; if (!g) return; const f = F(); const n = activeFilterCount(f);
    $('t_filters').textContent = n ? `Filters · ${n}` : 'Filters';
    const presets = h('div', { class: 'presets' }); for (const [k, l, hint] of [['architecture', 'Architecture', 'The 20% most-central files, imports only, no tests'], ['flow', 'Entry flow', 'Follow imports and calls 3 steps out from the main entry point'], ['hotspots', 'Hotspots', 'Most depended-on files, coloured by importance'], ['all', 'Everything', 'Reset all filters']]) { const b = h('button', { title: hint }, l); b.onclick = () => ctx.applyPreset(k); presets.append(b); }
    root.append(sec('Presets', presets));
    root.append(sec('Relations (links)',
      check('Imports', () => f.relations.imports, (v) => (f.relations.imports = v), 'File A imports file B', 'imp'),
      check('Calls', () => f.relations.calls, (v) => (f.relations.calls = v), 'A function/method calls another', 'call'),
      check('Inheritance', () => f.relations.extends, (v) => (f.relations.extends = v), 'extends / implements', 'ext'),
      check('Containment', () => f.relations.contains, (v) => (f.relations.contains = v), 'Folder → file → function lines in tree/layer views', 'con'),
      check('Hide uncertain calls', () => f.hideLowConf, (v) => (f.hideLowConf = v), 'Hide dotted (name-matched, lower confidence) call links'),
      range('Min. connections per link', 1, 10, 1, () => f.minWeight, (v) => (f.minWeight = v), (v) => (v <= 1 ? 'any' : `≥ ${v}`))));
    const kinds = h('div', { class: 'chips' }); for (const k of SYMBOL_KINDS) { const b = h('button', { class: f.symbolKinds[k] ? 'on' : '' }, k); b.onclick = () => { f.symbolKinds[k] = !f.symbolKinds[k]; apply(); drawFilters(); }; kinds.append(b); }
    root.append(sec('Symbols (when a file is opened)', kinds, check('Public API only', () => f.exportedOnly, (v) => (f.exportedOnly = v), 'Hide internal/private symbols')));
    root.append(sec('Files',
      check('Hide test files', () => f.hideTests, (v) => (f.hideTests = v)),
      check('Hide unconnected files', () => f.hideIsolated, (v) => (f.hideIsolated = v), 'Remove files with no visible links'),
      range('Most central files', 5, 100, 5, () => f.topPercent, (v) => (f.topPercent = v), (v) => (v >= 100 ? 'all' : `top ${v}%`)),
      range('Minimum size', 0, 500, 10, () => f.minLoc, (v) => (f.minLoc = v), (v) => (v ? `≥ ${v} lines` : 'any')),
      text('Path contains', 'src/core, api*', () => f.include, (v) => (f.include = v)), text('Path excludes', 'legacy, *.generated.*', () => f.exclude, (v) => (f.exclude = v))));
    const langs = Object.keys(g.stats.langs).sort((a, b) => g.stats.langs[b] - g.stats.langs[a]);
    if (langs.length > 1) root.append(sec('Languages', ...langs.map((l) => check(`${l} (${g.stats.langs[l]})`, () => !f.hiddenLangs.includes(l), (v) => (f.hiddenLangs = v ? f.hiddenLangs.filter((x) => x !== l) : [...f.hiddenLangs, l])))));
    const mods = g.modules.slice().sort((a, b) => b.files - a.files); const all = h('div', { class: 'mini' });
    for (const [l, fn] of [['all', () => (f.hiddenModules = [])], ['none', () => (f.hiddenModules = mods.map((m) => m.id))], ['invert', () => (f.hiddenModules = mods.filter((m) => !f.hiddenModules.includes(m.id)).map((m) => m.id))]] as [string, () => void][]) { const b = h('button', {}, l); b.onclick = () => { fn(); apply(); drawFilters(); }; all.append(b); }
    root.append(sec('Modules', all, h('div', { class: 'mods' }, ...mods.map((m) => check(`${m.id} (${m.files})`, () => !f.hiddenModules.includes(m.id), (v) => (f.hiddenModules = v ? f.hiddenModules.filter((x) => x !== m.id) : [...f.hiddenModules, m.id]), undefined, undefined)))));
    for (const l of root.querySelectorAll('.mods label')) { const i = h('i', { class: 'dot' }); i.style.background = ctx.modColor((l.textContent ?? '').replace(/ \(\d+\)$/, '')); l.prepend(i); }
    if (f.focus) {
      const dep = h('select', {}, ...[1, 2, 3, 4].map((d) => { const o = h('option', { value: String(d) }, `${d} step${d > 1 ? 's' : ''}`); if (d === f.focus!.depth) o.selected = true; return o; })); dep.onchange = () => { f.focus!.depth = Number(dep.value); apply(); };
      const dir = h('select', {}, ...[['both', 'both directions'], ['out', 'what it uses'], ['in', 'what uses it']].map(([v, l]) => { const o = h('option', { value: v }, l); if (v === f.focus!.dir) o.selected = true; return o; })); dir.onchange = () => { f.focus!.dir = dir.value as 'both'; apply(); };
      const clr = h('button', { class: 'primary' }, 'Clear focus'); clr.onclick = () => ctx.clearFocus();
      root.prepend(sec('Focus', h('div', { class: 'focus' }, h('code', {}, f.focus.id.split('/').pop()!), dep, dir, clr)));
    }
    const reset = h('button', { class: 'reset' }, 'Reset all filters'); reset.onclick = () => ctx.resetFilters(); root.append(reset); root.scrollTop = keepScroll;
  };

  // ---------------- style
  const drawStyle = () => {
    const root = panes.style; root.textContent = ''; const s = ctx.style;
    const sel = <K extends keyof StyleState>(label: string, key: K, opts: [string, string][], hint?: string) => { const i = h('select', {}, ...opts.map(([v, l]) => { const o = h('option', { value: v }, l); if (String(s[key]) === v) o.selected = true; return o; })); i.onchange = () => { (s[key] as unknown) = i.value; ctx.apply(key === 'layout' || key === 'direction' ? 'layout' : 'style'); drawStyle(); }; return h('label', { class: 'txt', title: hint ?? '' }, h('span', {}, label), i); };
    const lay = h('div', { class: 'seg' }); for (const [v, l, hint] of [['layers', 'Layers', 'Dependency layers: files that use others sit above the ones they use'], ['tree', 'Tree', 'Folder hierarchy, left to right'], ['groups', 'Groups', 'Folders drawn as boxes around their files']]) { const b = h('button', { class: s.layout === v ? 'on' : '', title: hint }, l); b.onclick = () => { s.layout = v as StyleState['layout']; ctx.apply('layout'); drawStyle(); }; lay.append(b); }
    root.append(sec('Layout', lay, s.layout === 'layers' ? sel('Direction', 'direction', [['down', 'Top → bottom'], ['right', 'Left → right']]) : null));
    root.append(sec('Appearance',
      sel('Colour by', 'colorBy', [['module', 'Module (folder group)'], ['language', 'Language'], ['importance', 'Importance (heat)'], ['folder', 'Top-level folder']]),
      sel('Node size by', 'sizeBy', [['lines', 'Lines of code'], ['importance', 'Importance'], ['uniform', 'Same size']]),
      sel('Labels', 'labels', [['auto', 'Auto (hide when zoomed out)'], ['always', 'Always'], ['never', 'Never']])));
    const op = h('input', { type: 'range', min: '0.1', max: '1', step: '0.05' }); op.value = String(s.edgeOpacity); op.oninput = () => { s.edgeOpacity = Number(op.value); ctx.apply('style'); };
    root.append(sec('Links',
      sel('Line style', 'edgeStyle', [['curved', 'Curved'], ['straight', 'Straight'], ['taxi', 'Right-angled']]), h('label', { class: 'rng' }, h('span', {}, 'Opacity'), op, h('output', {}, '')),
      check('Show arrows', () => s.arrows, (v) => { s.arrows = v; ctx.apply('style'); }), check('Show connection counts', () => s.edgeLabels, (v) => { s.edgeLabels = v; ctx.apply('style'); })));
    const ac = h('button', {}, 'Collapse all folders'); ac.onclick = ctx.collapseAll; const ex = h('button', {}, 'Open all folders'); ex.onclick = ctx.expandAll; const af = h('button', {}, 'Auto-fit folders'); af.onclick = ctx.autoFit; af.title = 'Choose the folder depth that keeps the graph readable';
    root.append(sec('Folders', check('Keep graph readable automatically', () => s.autoCollapse, (v) => { s.autoCollapse = v; }, 'Collapse folders when filters leave too many nodes'), h('div', { class: 'mini' }, ac, ex, af)));
  };
  const redraw = (what?: Tab) => { if (what === 'health') return; if (!what || what === 'explorer') drawExplorer(); if (!what || what === 'filters') drawFilters(); if (!what || what === 'style') drawStyle(); };
  setTab('explorer');
  return { redraw, setTab, scrollExplorerTo, currentTab: () => tab, resetFiltersUi: () => { drawFilters(); }, defaults: defaultFilters };
}
