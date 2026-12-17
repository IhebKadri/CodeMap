import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { $, debounce, h } from './dom';
import { ViewModel, NodeDef } from './viewmodel';
import { layeredLayout, rippleLayout, treeLayout } from './layouts';
import { activeFilterCount, defaultFilters, defaultStyle, FilterState, StyleState } from './filters';
import { initSide } from './panels';
import { initImpact } from './impactUi';
import { initHealth } from './healthUi';
import { initTour } from './tourUi';
import type { UiCtx } from './ctx';
import type { AiState, AnswerView, DetailPayload, FindItem, GraphPayload, HighlightView, SourceView, SymPayload, ToHost, ToWeb } from '../src/ext/protocol';

cytoscape.use(fcose);
const api = acquireVsCodeApi();
const send = (m: ToHost) => api.postMessage(m);

// ---------------------------------------------------------------- state
const vm = new ViewModel(); const style: StyleState = defaultStyle();
{ const st = api.getState() as { style?: Partial<StyleState>; filters?: Partial<FilterState> } | undefined; const d = defaultFilters();
  if (st?.style) Object.assign(style, st.style);
  if (st?.filters) vm.setFilters({ ...d, ...st.filters, relations: { ...d.relations, ...st.filters.relations }, symbolKinds: { ...d.symbolKinds, ...st.filters.symbolKinds }, focus: null }); }
let graph: GraphPayload | undefined; let cy: cytoscape.Core; let ai: AiState = { ready: false, label: '', provider: '' };
const modIndex = new Map<string, number>(); const langIndex = new Map<string, number>(); const folderIndex = new Map<string, number>(); let baseByName = new Map<string, string>();
const waiting = new Map<string, ((p: SymPayload | undefined) => void)[]>();
let impactUi!: ReturnType<typeof initImpact>; let healthUi!: ReturnType<typeof initHealth>; let tourUi!: ReturnType<typeof initTour>;
let perfMode = 0; let interacting = false; let interTimer: number | undefined; let firstLayout = true; let lock: Promise<unknown> = Promise.resolve(); let selected: string | undefined; let lastHl: HighlightView | undefined;
const serial = <T,>(fn: () => Promise<T>): Promise<T> => { const p = lock.then(fn, fn); lock = p.catch(() => undefined); return p; };
const persist = () => api.setState({ style, filters: vm.filters });

// ---------------------------------------------------------------- colours / sizes
const cssColor = (v: string, fallback: string): string => { const s = h('span'); s.style.color = `var(${v}, ${fallback})`; document.body.append(s); const c = getComputedStyle(s).color; s.remove(); return c || fallback; };
const alpha = (rgb: string, a: number) => rgb.replace(/^rgba?\(([^)]+)\)$/, (_m, g: string) => `rgba(${g.split(/[ ,/]+/).slice(0, 3).join(',')},${a})`);
const hue = (i: number) => `hsl(${(i * 53 + 205) % 360}, 52%, 56%)`;
const modColor = (m?: string) => (m !== undefined && modIndex.has(m) ? hue(modIndex.get(m)!) : '#8a8f98');
const langColor = (l?: string) => (l !== undefined && langIndex.has(l) ? hue(langIndex.get(l)! * 2 + 1) : '#8a8f98');
const heat = (r: number) => `hsl(${Math.round(220 - 220 * Math.sqrt(Math.max(0, Math.min(1, r))))}, 70%, 55%)`;
function colorOf(n: NodeDef): string {
  if (n.kind === 'dir-open') return '#888';
  const f = n.fileId ? vm.files.get(n.fileId) : undefined; const mod = n.module; const lang = n.lang ?? f?.lang; const rank = n.rank ?? f?.rank ?? 0;
  switch (style.colorBy) {
    case 'language': return langColor(lang);
    case 'importance': return n.kind === 'dir-closed' ? '#8a8f98' : heat(rank);
    case 'folder': { const top = (n.fileId ?? n.folder ?? '').split('/')[0]; return folderIndex.has(top) ? hue(folderIndex.get(top)! * 3) : '#8a8f98'; }
    default: return modColor(mod);
  }
}
function sizeOf(n: NodeDef): number {
  if (n.imp === 0 && n.kind !== 'symbol') return Math.max(26, baseSize(n) + 8);
  return baseSize(n);
}
function baseSize(n: NodeDef): number {
  if (n.kind === 'symbol') return 11; if (n.kind === 'dir-closed' || n.kind === 'dir-open') return n.size;
  const f = n.fileId ? vm.files.get(n.fileId) : undefined;
  if (style.sizeBy === 'uniform') return 24; if (style.sizeBy === 'importance') return 14 + 34 * Math.sqrt(f?.rank ?? 0);
  return Math.max(16, Math.min(46, 12 + 9 * Math.log10((f?.loc ?? 10) + 1)));
}
const labelW = (s: string) => Math.max(56, Math.min(170, s.length * 6.1 + 14));
const leftRight = () => style.layout === 'tree' || (style.layout === 'layers' && style.direction === 'right');

function makeStyle(): cytoscape.StylesheetStyle[] {
  const fg = cssColor('--vscode-foreground', '#ccc'); const accent = '#f0a21b'; const edge = alpha(fg, 0.4); const link = cssColor('--vscode-textLink-foreground', '#4daafc');
  const curve = perfMode === 2 ? 'haystack' : perfMode === 1 && style.edgeStyle === 'curved' ? 'straight' : style.edgeStyle === 'curved' ? 'bezier' : style.edgeStyle === 'straight' ? 'straight' : 'taxi';
  const arrow = style.arrows && perfMode < 2 ? 'triangle' : 'none';
  return [
    { selector: 'node', style: { label: 'data(label)', 'font-size': 10, color: fg, 'text-valign': 'bottom', 'text-margin-y': 3, 'text-wrap': 'ellipsis', 'text-max-width': '140px', 'min-zoomed-font-size': style.labels === 'always' ? 0 : 8, 'background-color': 'data(color)', width: 'data(size)', height: 'data(size)', 'border-width': 1, 'border-color': alpha(fg, 0.5), 'font-family': getComputedStyle(document.body).fontFamily || 'sans-serif' } as any },
    { selector: 'node[?lr]', style: { 'text-valign': 'center', 'text-halign': 'right', 'text-margin-x': 7, 'text-margin-y': 0, 'text-max-width': '240px' } as any },
    { selector: 'node[kind="dir-closed"]', style: { shape: 'round-rectangle', width: 'data(w)', 'background-opacity': 0.85, 'border-width': 2, 'border-style': 'dashed', 'text-valign': 'center', 'text-halign': 'center', color: '#fff', 'text-outline-width': 2, 'text-outline-color': 'data(color)', 'font-size': 11, 'font-weight': 600, 'text-margin-x': 0 } as any },
    { selector: 'node[kind="dir-open"]', style: { shape: 'round-rectangle', 'background-color': fg, 'background-opacity': 0.04, 'border-style': 'dashed', 'border-color': alpha(fg, 0.3), 'text-valign': 'top', 'text-halign': 'center', 'font-size': 11, padding: '14px', 'text-margin-y': -4, color: alpha(fg, 0.75) } as any },
    { selector: 'node[kind="dir-open"][?lr]', style: { shape: 'round-rectangle', width: 14, height: 14, 'background-opacity': 0.25, padding: '0px', 'text-valign': 'center', 'text-halign': 'right', 'text-margin-x': 7, 'text-margin-y': 0, color: fg, 'font-weight': 600 } as any },
    { selector: 'node[kind="file"]', style: { shape: 'ellipse' } },
    { selector: 'node[kind="file"].open', style: { shape: 'round-rectangle', 'background-opacity': 0.12, padding: '10px', 'text-valign': 'top', 'border-color': 'data(color)', 'border-width': 2 } as any },
    { selector: 'node[kind="symbol"]', style: { shape: 'ellipse', 'font-size': 9, 'border-width': 0 } },
    { selector: 'node[symKind="class"],node[symKind="struct"],node[symKind="interface"],node[symKind="trait"],node[symKind="enum"],node[symKind="type"],node[symKind="module"]', style: { shape: 'round-rectangle', width: 16, height: 12 } as any },
    { selector: 'node[symKind="method"]', style: { shape: 'diamond' } },
    { selector: 'node[?internal]', style: { 'background-opacity': 0.5 } as any },
    { selector: 'edge', style: { 'curve-style': curve, 'taxi-direction': 'auto', width: 'mapData(w, 1, 20, 1, 4)', 'line-color': edge, 'target-arrow-color': edge, 'target-arrow-shape': arrow, 'arrow-scale': 0.7, opacity: style.edgeOpacity, label: style.edgeLabels ? 'data(wl)' : '', 'font-size': 9, color: fg, 'text-background-color': cssColor('--vscode-editor-background', '#1e1e1e'), 'text-background-opacity': 0.8, 'text-background-padding': '1px' } as any },
    { selector: 'edge[type="calls"]', style: { 'line-style': 'dashed', 'line-color': alpha(link, 0.8), 'target-arrow-color': alpha(link, 0.8) } as any },
    { selector: 'edge[type="extends"]', style: { 'line-color': '#d9822b', 'target-arrow-color': '#d9822b', 'target-arrow-shape': style.arrows ? 'triangle-backcurve' : 'none', opacity: Math.min(1, style.edgeOpacity + 0.3) } as any },
    { selector: 'edge[type="contains"]', style: { 'line-style': 'dotted', width: 1, 'target-arrow-shape': 'none', 'curve-style': 'straight', opacity: 0.28 } as any },
    { selector: 'edge[conf="low"]', style: { 'line-style': 'dotted' } as any },
    { selector: '.faded', style: { opacity: 0.1, 'text-opacity': 0.2 } as any },
    { selector: '.dim', style: { opacity: 0.08, 'text-opacity': 0.12 } as any },
    { selector: 'node.hl', style: { 'border-width': 3, 'border-color': accent, opacity: 1, 'text-opacity': 1, 'z-index': 20, 'underlay-color': accent, 'underlay-opacity': 0.22, 'underlay-padding': 7 } as any },
    { selector: 'node.hlr', style: { 'border-width': 2, 'border-color': alpha(accent, 0.7), opacity: 1, 'text-opacity': 1, 'z-index': 15 } as any },
    { selector: 'node.ctx', style: { opacity: 1, 'text-opacity': 0.9 } as any },
    { selector: 'edge.hl', style: { 'line-color': accent, 'target-arrow-color': accent, opacity: 1, width: 3, 'z-index': 20 } as any },
    { selector: 'edge.path', style: { 'line-color': '#ff5d8f', 'target-arrow-color': '#ff5d8f', opacity: 1, width: 4.5, 'line-style': 'solid', 'z-index': 30 } as any },
    { selector: 'node.pathnode', style: { 'border-color': '#ff5d8f', 'border-width': 3, opacity: 1, 'text-opacity': 1 } as any },
    { selector: 'node[imp = 0]', style: { 'border-width': 4, 'border-color': '#ff4d4f', 'underlay-color': '#ff4d4f', 'underlay-opacity': 0.25, 'underlay-padding': 8, 'z-index': 30 } as any },
    { selector: 'node[imp = 1]', style: { 'border-width': 3, 'border-color': '#fa8c16', 'underlay-color': '#fa8c16', 'underlay-opacity': 0.18, 'underlay-padding': 6, 'z-index': 25 } as any },
    { selector: 'node[imp = 2]', style: { 'border-width': 3, 'border-color': '#fadb14', 'z-index': 22 } as any },
    { selector: 'node[imp >= 3]', style: { 'border-width': 2.5, 'border-color': '#d8c978', 'z-index': 20 } as any },
    { selector: 'edge[?ripple]', style: { 'line-color': '#fa8c16', 'target-arrow-color': '#fa8c16', opacity: 0.9, width: 2.5 } as any },
    { selector: 'edge[?dimEdge]', style: { opacity: 0.12 } as any },
    { selector: 'node.nbr', style: { 'border-width': 2, 'border-color': link, opacity: 1, 'text-opacity': 1, 'z-index': 12 } as any },
    { selector: 'edge.nbr', style: { opacity: 1, width: 2.5, 'line-color': link, 'target-arrow-color': link, 'z-index': 12 } as any },
    { selector: 'node.sel', style: { 'border-width': 3, 'border-color': link } as any },
  ];
}

// ---------------------------------------------------------------- toast / tooltip
let toastTimer: number | undefined;
function toast(msg: string, action?: string, fn?: () => void): void {
  const t = $('toast'); t.textContent = ''; t.hidden = false; t.append(h('span', {}, msg));
  if (action && fn) { const b = h('button', { class: 'primary' }, action); b.onclick = () => { t.hidden = true; fn(); }; t.append(b); }
  const x = h('button', { class: 'x', 'aria-label': 'Dismiss' }, '×'); x.onclick = () => { t.hidden = true; }; t.append(x);
  clearTimeout(toastTimer); toastTimer = window.setTimeout(() => { t.hidden = true; }, 9000);
}
function showTip(n: cytoscape.NodeSingular, ev: cytoscape.EventObject): void {
  const d = n.data(); const tip = $('tip'); if (d.kind === 'dir-open' && style.layout === 'groups' && !d.desc) return;
  tip.textContent = ''; tip.append(h('strong', {}, String(d.full ?? d.label)));
  const kind = d.kind === 'symbol' ? d.symKind : d.kind === 'dir-closed' ? 'folder (collapsed)' : d.kind === 'dir-open' ? 'folder' : `file · ${d.lang ?? ''}`;
  tip.append(h('div', { class: 'k' }, `${kind}${d.loc ? ` · ${d.loc} lines` : ''}`));
  if (d.desc) tip.append(h('div', { class: 'd' }, String(d.desc)));
  if (Array.isArray(d.roles) && d.roles.length) tip.append(h('div', { class: 'r' }, d.roles.join(' · ')));
  tip.append(h('div', { class: 'hint' }, 'click for details · double-click to ' + (d.kind === 'file' ? 'show functions' : d.kind === 'symbol' ? 'open' : 'open/close')));
  tip.hidden = false; const r = ($('cy').getBoundingClientRect()); const p = ev.renderedPosition ?? n.renderedPosition();
  const w = tip.offsetWidth; const x = Math.min(r.width - w - 8, p.x + 16); tip.style.left = `${Math.max(8, x)}px`; tip.style.top = `${Math.min(r.height - tip.offsetHeight - 8, p.y + 16)}px`;
}
const hideTip = () => { $('tip').hidden = true; };

// ---------------------------------------------------------------- rendering
function render(o: { fit?: boolean; relayout?: boolean } = {}): void {
  if (!cy) return; const fit = o.fit ?? true; vm.mode = vm.impact ? (style.layout === 'tree' ? 'tree' : 'layers') : style.layout; hideTip();
  if ($('cy').getBoundingClientRect().width < 60) needFit = true;
  const b = vm.build(); const total = b.shown.total;
  const fc = activeFilterCount(vm.filters); $('stats').textContent = `Showing ${b.shown.files.toLocaleString()} of ${total.toLocaleString()} files · ${b.shown.edges.toLocaleString()} links${fc ? ` · ${fc} filter${fc > 1 ? 's' : ''} on` : ''}`;
  $('t_filters').textContent = fc ? `Filters · ${fc}` : 'Filters'; $('empty').hidden = b.nodes.length > 0;
  const pm = b.edges.length > 1200 ? 2 : b.edges.length > 450 ? 1 : 0; if (pm !== perfMode) { perfMode = pm; cy.style(makeStyle() as any); }
  tuneRenderer(b.nodes.length, b.edges.length);
  const old = new Map<string, cytoscape.Position>(); cy.nodes().forEach((n) => { old.set(n.id(), { ...n.position() }); });
  const lr = leftRight(); const els: cytoscape.ElementDefinition[] = []; const full = (n: NodeDef) => (n.kind === 'file' ? n.fileId! : n.kind === 'symbol' ? `${n.fileId}  ›  ${n.label}` : n.folder ?? n.label);
  for (const n of b.nodes) els.push({ group: 'nodes', data: { id: n.id, label: style.labels === 'never' ? '' : n.label, full: full(n), kind: n.kind, parent: n.parent, color: colorOf(n), size: sizeOf(n), w: Math.max(n.size, n.label.length * 6.4 + 16), imp: n.imp, symKind: n.symKind, internal: n.kind === 'symbol' && n.exported === false ? true : undefined, fileId: n.fileId, desc: n.desc, roles: n.roles, loc: n.loc, lang: n.lang, lr: lr || undefined } });
  for (const e of b.edges) { if (e.type === 'contains' && !vm.filters.relations.contains) continue; els.push({ group: 'edges', data: { id: e.id, source: e.s, target: e.t, type: e.type, w: e.w, conf: e.conf, ripple: e.ripple || undefined, dimEdge: vm.impact && !e.ripple && e.type !== 'contains' ? true : undefined, wl: e.w > 1 ? String(e.w) : '' } }); }
  cy.batch(() => { cy.elements().remove(); cy.add(els); });
  cy.nodes('[kind="file"]').forEach((n) => { n.toggleClass('open', n.children().length > 0); });
  const nodes = b.nodes; const labelsOf = new Map(nodes.map((n) => [n.id, n]));
  if (vm.mode === 'groups') {
    const ext = cy.extent(); const cx = (ext.x1 + ext.x2) / 2, cyy = (ext.y1 + ext.y2) / 2; let moved = 0;
    cy.nodes().forEach((n) => { if (n.isParent()) return; let p = old.get(n.id());
      if (!p) { const d = n.data('fileId') as string | undefined; const g = n.data('kind') === 'symbol' ? old.get('f:' + d) : d ? vm.ancestors(d).map((a) => old.get('d:' + a)).find(Boolean) : undefined; p = g ?? { x: cx, y: cyy }; p = { x: p.x + (Math.random() - 0.5) * 40, y: p.y + (Math.random() - 0.5) * 40 }; moved++; }
      n.position(p); });
    if (o.relayout !== false && (o.relayout || moved || fit)) groupsLayout(firstLayout || fit);
  } else {
    const maxLvl = Math.max(0, ...nodes.map((n) => n.imp ?? 0));
    const pos = vm.impact?.layout === 'ripple'
      ? rippleLayout(nodes.filter((n) => n.kind !== 'dir-open').map((n) => ({ id: n.id, level: n.imp ?? maxLvl + 1, group: n.module ?? '', w: labelW(n.label) })))
      : vm.mode === 'layers'
      ? layeredLayout(nodes.filter((n) => n.kind !== 'dir-open').map((n) => ({ id: n.id, w: labelW(n.label) })), b.edges.map((e) => ({ s: e.s, t: e.t })), { dir: style.direction, group: (id) => labelsOf.get(id)?.module ?? '' })
      : treeLayout(nodes.map((n) => n.id), new Map(nodes.map((n) => [n.id, n.treeParent])), (a, c) => { const x = labelsOf.get(a)!, y = labelsOf.get(c)!; const dx = x.kind === 'file' || x.kind === 'symbol' ? 1 : 0, dy = y.kind === 'file' || y.kind === 'symbol' ? 1 : 0; return dx - dy || x.label.localeCompare(y.label); }, { dir: 'right' });
    // Fallback for any nodes missing a computed position (prevents stacking at 0,0).
    let missing = 0;
    for (const n of nodes) {
      if (n.kind === 'dir-open') continue; // compound parents are auto-positioned
      if (!pos.has(n.id)) { const col = missing % 8; const row = Math.floor(missing / 8); pos.set(n.id, { x: col * 180, y: row * 90 }); missing++; }
    }
    cy.layout({ name: 'preset', positions: (n: cytoscape.NodeSingular) => pos.get(n.id()) ?? { x: 0, y: 0 }, fit, padding: 50, animate: nodes.length <= 260, animationDuration: 320 } as any).run();
    firstLayout = false;
  }
  if (selected) cy.getElementById(selected).addClass('sel');
  drawLegend(); persist();
}
/** Make pan/zoom cheap on big graphs: draw a cached bitmap while moving, skip labels/edges when huge. */
function tuneRenderer(nodes: number, edges: number): void {
  try {
    const r = (cy as any).renderer?.(); if (!r) return;
    r.textureOnViewport = nodes + edges > 200; r.hideEdgesOnViewport = edges > 900; r.hideLabelsOnViewport = nodes > 400; r.motionBlur = false;
  } catch { /* renderer internals changed: ignore, only perf */ }
}
/** Zoom handling: coalesce wheel events per frame and use the renderer's fast "wheel zooming" path. */
function setupWheel(): void {
  const el = $('cy'); let acc = 0; let raf = 0; let pos = { x: 0, y: 0 }; let ctrl = false;
  el.addEventListener('wheel', (e: WheelEvent) => {
    e.preventDefault(); const rc = el.getBoundingClientRect(); pos = { x: e.clientX - rc.left, y: e.clientY - rc.top }; ctrl = e.ctrlKey;
    acc += e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY; markInteracting();
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0; const f = Math.exp(-acc * (ctrl ? 0.012 : 0.0021)); acc = 0;
      const z = Math.max(cy.minZoom(), Math.min(cy.maxZoom(), cy.zoom() * f));
      try { const r = (cy as any).renderer?.(); if (r?.data) { r.data.wheelZooming = true; clearTimeout(r.data.wheelTimeout); r.data.wheelTimeout = setTimeout(() => { r.data.wheelZooming = false; r.redrawHint?.('eles', true); r.redraw?.(); }, 140); } } catch { /* perf only */ }
      cy.zoom({ level: z, renderedPosition: pos });
    });
  }, { passive: false });
}
function markInteracting(): void { interacting = true; clearTimeout(interTimer); interTimer = window.setTimeout(() => { interacting = false; }, 180); }

function groupsLayout(first: boolean): void {
  const n = cy.nodes().length; if (!n) return;
  cy.layout({ name: 'fcose', quality: n > 350 ? 'draft' : 'default', randomize: first, animate: n <= 180, animationDuration: 380, fit: first, padding: 40, nodeRepulsion: () => 9000, idealEdgeLength: () => 85, nodeSeparation: 75, packComponents: true, nodeDimensionsIncludeLabels: true, gravity: 0.35 } as any).run(); firstLayout = false;
}
const fitView = () => cy.animate({ fit: { eles: cy.elements(), padding: 40 }, duration: 300 });

function drawLegend(): void {
  const lg = $('legend'); lg.textContent = ''; if (!graph) return;
  const dot = (c: string) => { const i = h('i', {}); i.style.background = c; return i; };
  if (style.colorBy === 'importance') { const bar = h('div', { class: 'heat' }); lg.append(h('span', { class: 'lgt' }, 'less important'), bar, h('span', { class: 'lgt' }, 'more important')); return; }
  const items: { label: string; color: string; click?: () => void }[] = style.colorBy === 'language'
    ? Object.entries(graph.stats.langs).sort((a, b) => b[1] - a[1]).map(([l, n]) => ({ label: `${l} · ${n}`, color: langColor(l) }))
    : style.colorBy === 'folder' ? [...folderIndex.keys()].slice(0, 12).map((f) => ({ label: f, color: hue(folderIndex.get(f)! * 3) }))
    : graph.modules.slice().sort((a, b) => b.files - a.files).slice(0, 10).map((m) => ({ label: `${m.id} · ${m.files}`, color: modColor(m.id), click: () => void setHighlight({ symbols: [], files: graph!.files.filter((f) => f.module === m.id).slice(0, 120).map((f) => f.id), cited: false }) }));
  for (const it of items) { const b = h('button', { class: 'lg', title: it.click ? 'Highlight this module' : '' }, dot(it.color), it.label); if (it.click) b.onclick = it.click; lg.append(b); }
}

// ---------------------------------------------------------------- symbols
function loadSymbols(fileId: string): Promise<SymPayload | undefined> {
  const have = vm.sym.get(fileId); if (have) return Promise.resolve(have);
  return new Promise((res) => { const l = waiting.get(fileId) ?? []; l.push(res); waiting.set(fileId, l); if (l.length === 1) send({ type: 'expand', fileId });
    setTimeout(() => { const x = waiting.get(fileId); if (x?.includes(res)) { x.splice(x.indexOf(res), 1); res(undefined); } }, 5000); });
}
async function showSymbols(fileId: string, on: boolean): Promise<void> {
  if (!on) { vm.expanded.delete(fileId); render({ fit: false }); return; }
  vm.reveal(fileId); const p = await loadSymbols(fileId); if (!p) return; vm.expanded.add(fileId); render({ fit: false, relayout: true });
  const n = cy.getElementById('f:' + fileId); if (n.length) cy.animate({ fit: { eles: n.union(n.children()).union(n.neighborhood()), padding: 70 }, duration: 350 });
}

// ---------------------------------------------------------------- highlight
function clearHighlight(): void { lastHl = undefined; if (cy) cy.elements().removeClass('dim hl hlr path pathnode ctx faded'); }
const hiddenByFilters = (ids: string[]) => { const v = vm.visibleFiles(); return ids.filter((f) => vm.files.has(f) && !v.has(f)); };
function setHighlight(hl: HighlightView): Promise<void> {
  return serial(async () => {
    lastHl = hl; let changed = false; const symFiles = [...new Set(hl.symbols.map((s) => s.slice(0, s.indexOf('#'))))].slice(0, 6);
    const hid = hiddenByFilters([...hl.files, ...symFiles]);
    if (hid.length) toast(`${hid.length} cited file${hid.length > 1 ? 's are' : ' is'} hidden by your filters.`, 'Show them', () => { resetFilters(); void setHighlight(hl); });
    for (const f of [...hl.files, ...symFiles]) if (vm.ancestors(f).some((d) => vm.collapsed.has(d))) { vm.reveal(f); changed = true; }
    for (const f of symFiles) if (!vm.expanded.has(f) && vm.files.has(f) && !hid.includes(f)) { const p = await loadSymbols(f); if (p) { vm.expanded.add(f); changed = true; } }
    if (changed) { render({ fit: false, relayout: true }); await new Promise((r) => setTimeout(r, 450)); }
    if (lastHl !== hl) return;
    cy.elements().removeClass('dim hl hlr path pathnode ctx faded'); const ids = new Set<string>();
    for (const s of hl.symbols) ids.add(vm.repSymbol(s));
    for (const f of hl.files) { const r = vm.rep(f); const hasSym = hl.symbols.some((s) => s.startsWith(f + '#') && vm.repSymbol(s).startsWith('s:')); if (!hasSym || r.startsWith('d:')) ids.add(r); }
    const nodes = cy.collection(); for (const id of ids) nodes.merge(cy.getElementById(id)); if (!nodes.length) return;
    cy.elements().addClass('dim'); nodes.removeClass('dim').addClass(hl.cited ? 'hl' : 'hlr'); nodes.ancestors().removeClass('dim').addClass('ctx'); nodes.edgesWith(nodes).removeClass('dim').addClass('hl');
    if (hl.path && hl.path.length > 1) {
      const pn = cy.collection(); for (const s of hl.path) pn.merge(cy.getElementById(vm.repSymbol(s))); pn.removeClass('dim').addClass('pathnode'); pn.ancestors().removeClass('dim').addClass('ctx');
      for (let i = 0; i + 1 < hl.path.length; i++) cy.getElementById(vm.repSymbol(hl.path[i])).edgesTo(cy.getElementById(vm.repSymbol(hl.path[i + 1]))).removeClass('dim').addClass('path');
    }
    if (hl.filePath && hl.filePath.length > 1) {
      const fp = hl.filePath.filter((f) => vm.files.has(f)); const pn = cy.collection(); for (const f of fp) pn.merge(cy.getElementById(vm.rep(f)));
      pn.removeClass('dim').addClass('pathnode'); pn.ancestors().removeClass('dim').addClass('ctx');
      for (let i = 0; i + 1 < fp.length; i++) cy.getElementById(vm.rep(fp[i])).edgesTo(cy.getElementById(vm.rep(fp[i + 1]))).removeClass('dim').addClass('path');
      nodes.merge(pn);
    }
    cy.animate({ fit: { eles: nodes, padding: 90 }, duration: 380 });
  });
}

// ---------------------------------------------------------------- navigation: history + breadcrumbs
interface Ref { fileId?: string; symId?: string }
const nav: { stack: Ref[]; i: number } = { stack: [], i: -1 };
function pushNav(t: Ref) { const cur = nav.stack[nav.i]; if (cur && cur.fileId === t.fileId && cur.symId === t.symId) return; nav.stack = nav.stack.slice(0, nav.i + 1); nav.stack.push(t); nav.i = nav.stack.length - 1; navButtons(); }
function navButtons() { ($('bBack') as HTMLButtonElement).disabled = nav.i <= 0; ($('bFwd') as HTMLButtonElement).disabled = nav.i >= nav.stack.length - 1; }
function navGo(d: number) { const j = nav.i + d; if (j < 0 || j >= nav.stack.length) return; nav.i = j; navButtons(); void reveal(nav.stack[j], true, true); }
function crumbs(t?: Ref, symName?: string) {
  const c = $('crumbs'); c.textContent = ''; const fileId = t?.fileId ?? t?.symId?.slice(0, t.symId.indexOf('#'));
  if (!fileId) { c.append(h('span', { class: 'hintline' }, 'Hover a node for a summary · click for full docs · double-click to open folders and files · press ? for help')); return; }
  const parts = fileId.split('/'); let p = '';
  parts.forEach((s, i) => { p = p ? `${p}/${s}` : s; const last = i === parts.length - 1; const path = p;
    const b = h('button', { class: 'crumb' }, s); b.onclick = () => (last ? void reveal({ fileId }) : focusFolder(path)); c.append(b); if (!last || symName) c.append(h('span', { class: 'sep' }, '›')); });
  if (symName) c.append(h('span', { class: 'crumb cur' }, symName));
}
function focusFolder(path: string): void {
  for (const a of vm.ancestors(path + '/x')) vm.collapsed.delete(a); render({ fit: false, relayout: true });
  const under = cy.nodes().filter((n) => ((n.data('fileId') as string | undefined) ?? (n.data('folder') as string | undefined) ?? '').startsWith(path));
  if (under.length) cy.animate({ fit: { eles: under, padding: 60 }, duration: 380 }); crumbs({ fileId: path + '/' }); showDirDetail(path);
}

// ---------------------------------------------------------------- detail card
const chip = (label: string, hint: string) => h('span', { class: `chip2 ${label.replace(/[^a-z]/gi, '-')}`, title: hint }, label);
function neighborBtn(n: { id: string; label: string; kind: 'file' | 'symbol' }): HTMLElement { const b = h('button', { class: 'link', title: n.label }, n.label); b.onclick = () => void reveal(n.kind === 'file' ? { fileId: n.id } : { symId: n.id }); return b; }
function card(): HTMLElement { const c = $('detail'); c.hidden = false; c.textContent = ''; const x = h('button', { class: 'x', 'aria-label': 'Close' }, '×'); x.onclick = () => { c.hidden = true; if (selected) { cy.getElementById(selected).removeClass('sel'); selected = undefined; } }; c.append(x); return c; }
function metrics(ms: { label: string; value: string }[]): HTMLElement { const g = h('div', { class: 'metrics' }); for (const m of ms) g.append(h('div', {}, h('b', {}, m.value), h('span', {}, m.label))); return g; }
function showDetail(d: DetailPayload): void {
  const c = card(); const isSym = d.ref.includes('#');
  c.append(h('h3', {}, d.title), h('div', { class: 'sub' }, d.subtitle));
  if (d.badges.length) c.append(h('div', { class: 'badges' }, ...d.badges.map((b) => chip(b.label, b.hint))));
  if (d.purpose) c.append(h('p', { class: 'purpose' }, d.purpose));
  if (d.summary) c.append(h('p', { class: 'sum' }, d.summary));
  if (d.metrics.length) c.append(metrics(d.metrics));
  if (d.signature) c.append(h('pre', {}, h('code', {}, d.signature)));
  if (d.doc) c.append(h('h4', {}, 'Documentation'), h('p', { class: 'doc' }, d.doc));
  if (d.code) { const det = h('details', {}, h('summary', {}, 'Code preview'), h('pre', {}, h('code', {}, d.code))); c.append(det); }
  if (d.members?.length) {
    const tbl = h('div', { class: 'members' }); for (const m of d.members) { const row = h('button', { class: 'mem', title: m.sig }, h('span', { class: `k k-${m.kind}` }, m.kind.slice(0, 3)), h('span', { class: 'n' }, m.name + (m.exported ? '' : ' ·internal')), h('span', { class: 'ds' }, m.desc)); row.onclick = () => void reveal({ symId: m.id }); tbl.append(row); }
    c.append(h('h4', {}, `What's inside (${d.members.length})`), tbl);
  }
  for (const g of d.groups) { const ul = h('ul', {}); for (const it of g.items) ul.append(h('li', {}, neighborBtn(it))); c.append(h('h4', {}, g.title), ul); }
  if (d.modules?.length) c.append(h('h4', {}, 'Used by modules'), h('p', { class: 'doc' }, d.modules.join(', ')));
  if (d.external?.length) c.append(h('h4', {}, 'External packages'), h('p', { class: 'doc' }, d.external.join(', ')));
  const acts = h('div', { class: 'acts' });
  const open = h('button', {}, 'Open in editor'); open.onclick = () => send({ type: 'open', fileId: d.fileId, line: d.line }); acts.append(open);
  if (!isSym) { const t = h('button', {}, vm.expanded.has(d.fileId) ? 'Hide functions' : 'Show functions'); t.onclick = () => void showSymbols(d.fileId, !vm.expanded.has(d.fileId)).then(() => { t.textContent = vm.expanded.has(d.fileId) ? 'Hide functions' : 'Show functions'; }); acts.append(t); }
  const blast = h('button', {}, 'Show blast radius'); blast.title = 'What breaks if this changes (b)'; blast.onclick = () => send({ type: 'impact', fileId: d.fileId, symId: isSym ? d.ref : undefined }); acts.append(blast);
  const focus = h('button', {}, 'Focus here'); focus.title = 'Show only what this is connected to'; focus.onclick = () => focusOn(d.fileId); acts.append(focus);
  const name = isSym ? d.title : d.title.split('/').pop()!;
  const askB = h('button', { class: 'primary' }, 'Document with AI'); askB.title = 'Ask the AI for a full explanation, grounded in the code';
  askB.onclick = () => submit(isSym ? `Write documentation for \`${name}\`: its purpose, how it works step by step, inputs and outputs, what calls it, what it calls, and any pitfalls.` : `Write documentation for \`${name}\`: its purpose, the key functions/classes and what each does, how it fits in the architecture (what it uses and who uses it), and anything surprising.`);
  acts.append(askB); c.append(acts);
}
function showDirDetail(path: string): void {
  const files = vm.filesUnder(path); const c = card(); const loc = files.reduce((a, f) => a + f.loc, 0);
  const langs: Record<string, number> = {}; for (const f of files) langs[f.lang] = (langs[f.lang] ?? 0) + 1;
  const inside = new Set(files.map((f) => f.id)); const dep = new Map<string, number>(); const used = new Map<string, number>(); const bucket = (id: string) => vm.files.get(id)!.module;
  for (const e of vm.edges) { if (e.type !== 'imports') continue; const si = inside.has(e.s), ti = inside.has(e.t); if (si && !ti) dep.set(bucket(e.t), (dep.get(bucket(e.t)) ?? 0) + 1); else if (!si && ti) used.set(bucket(e.s), (used.get(bucket(e.s)) ?? 0) + 1); }
  const top = files.slice().sort((a, b) => b.rank - a.rank).slice(0, 8); const entry = files.filter((f) => f.roles.includes('entry point')); const hubs = files.filter((f) => f.roles.includes('hub'));
  c.append(h('h3', {}, path + '/'), h('div', { class: 'sub' }, `folder · ${Object.entries(langs).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}`));
  c.append(h('p', { class: 'purpose' }, `${files.length} files, ${loc.toLocaleString()} lines.${entry.length ? ` Contains ${entry.length} entry point${entry.length > 1 ? 's' : ''}.` : ''}${hubs.length ? ` ${hubs.length} widely-used hub file${hubs.length > 1 ? 's' : ''}.` : ''} Most central: ${top.slice(0, 3).map((f) => f.id.split('/').pop()).join(', ')}.`));
  c.append(metrics([{ label: 'Files', value: String(files.length) }, { label: 'Lines', value: loc.toLocaleString() }, { label: 'Uses modules', value: String(dep.size) }, { label: 'Used by modules', value: String(used.size) }]));
  const list = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} (${n})`).join(', ') || 'none';
  c.append(h('h4', {}, 'Depends on'), h('p', { class: 'doc' }, list(dep)), h('h4', {}, 'Used by'), h('p', { class: 'doc' }, list(used)));
  const ul = h('ul', {}); for (const f of top) ul.append(h('li', {}, neighborBtn({ id: f.id, label: `${f.id.slice(path.length + 1)} — ${f.desc.slice(0, 60)}`, kind: 'file' }))); c.append(h('h4', {}, 'Most central files'), ul);
  const closed = vm.collapsed.has(path); const acts = h('div', { class: 'acts' });
  const tog = h('button', {}, closed ? 'Open folder' : 'Collapse folder'); tog.onclick = () => { if (closed) vm.collapsed.delete(path); else vm.collapsed.add(path); c.hidden = true; render({ fit: false, relayout: true }); };
  const fo = h('button', {}, 'Focus here'); fo.onclick = () => { vm.filters.include = path + '/'; syncAfterFilter(); };
  const askB = h('button', { class: 'primary' }, 'Document with AI'); askB.onclick = () => submit(`Write documentation for the \`${path}\` directory: what it is responsible for, its key files, how it fits in the project, and what it depends on.`);
  acts.append(tog, fo, askB); c.append(acts);
}

// ---------------------------------------------------------------- reveal / focus
async function reveal(t: Ref, openCard = true, fromNav = false): Promise<void> {
  const fileId = t.fileId ?? t.symId!.slice(0, t.symId!.indexOf('#')); if (!vm.files.has(fileId)) return;
  if (!vm.visibleFiles().has(fileId)) { toast(`"${fileId.split('/').pop()}" is hidden by your filters.`, 'Show it', () => { resetFilters(); void reveal(t, openCard, fromNav); }); return; }
  if (!fromNav) pushNav(t);
  await serial(async () => {
    vm.reveal(fileId); if (t.symId) { const p = await loadSymbols(fileId); if (p) vm.expanded.add(fileId); }
    render({ fit: false, relayout: true }); await new Promise((r) => setTimeout(r, 380));
    const id = t.symId ? vm.repSymbol(t.symId) : vm.rep(fileId); const n = cy.getElementById(id); if (!n.length) return;
    if (selected) cy.getElementById(selected).removeClass('sel'); selected = id; n.addClass('sel');
    cy.animate({ center: { eles: n }, zoom: Math.max(cy.zoom(), 1), duration: 350 });
  });
  crumbs(t, t.symId ? t.symId.slice(t.symId.indexOf('#') + 1).replace(/:\d+$/, '') : undefined); side.scrollExplorerTo(fileId);
  if (openCard) send({ type: 'detail', fileId, symId: t.symId });
}
function focusOn(fileId: string, depth = 2, dir: 'both' | 'in' | 'out' = 'both'): void {
  vm.filters.focus = { id: fileId, depth, dir }; syncAfterFilter(); side.redraw('filters'); toast(`Focused on ${fileId.split('/').pop()} (${depth} steps). Adjust or clear it in Filters.`, 'Clear focus', clearFocus);
}
function clearFocus(): void { vm.filters.focus = null; syncAfterFilter(); side.redraw('filters'); }
function resetFilters(): void { vm.setFilters(defaultFilters()); syncAfterFilter(); side.redraw('filters'); }
function syncAfterFilter(): void {
  vm.setFilters(vm.filters); if (style.autoCollapse && vm.build().nodes.length > 170) vm.autoCollapse(120);
  render({ fit: true, relayout: true }); side.redraw('filters'); side.redraw('explorer');
}
function applyPreset(name: string): void {
  const d = defaultFilters(); const f = d;
  if (name === 'architecture') { f.topPercent = 20; f.hideTests = true; f.relations = { imports: true, calls: false, extends: false, contains: false }; style.layout = 'layers'; style.colorBy = 'module'; }
  else if (name === 'flow') { const e = graph?.entry[0] ?? [...vm.files.values()].sort((a, b) => b.rank - a.rank)[0]?.id; if (e) f.focus = { id: e, depth: 3, dir: 'out' }; f.hideTests = true; style.layout = 'layers'; }
  else if (name === 'hotspots') { f.topPercent = 10; style.colorBy = 'importance'; style.sizeBy = 'importance'; style.layout = 'layers'; }
  vm.setFilters(f); vm.collapsed.clear(); syncAfterFilter(); cy.style(makeStyle() as any); render({ fit: true }); side.redraw('style'); layoutButtons();
}
function layoutButtons() { for (const [id, l] of [['lyLayers', 'layers'], ['lyTree', 'tree'], ['lyGroups', 'groups']]) $(id).classList.toggle('on', style.layout === l); }
function applyChange(what: 'filters' | 'style' | 'layout'): void {
  if (what === 'filters') syncAfterFilter();
  else if (what === 'style') { cy.style(makeStyle() as any); render({ fit: false, relayout: false }); }
  else { cy.style(makeStyle() as any); render({ fit: true, relayout: true }); layoutButtons(); }
  persist();
}

// ---------------------------------------------------------------- adaptive panels
const panel = { sideOn: true, chatOn: true, sideTouched: false, chatTouched: false, mode: 'wide' as 'wide' | 'medium' | 'narrow' };
let needFit = false;
function layoutPanels(): void {
  const app = $('app'); const w = app.clientWidth || window.innerWidth || 0;
  panel.mode = w >= 1150 ? 'wide' : w >= 700 ? 'medium' : 'narrow';
  if (!panel.sideTouched) panel.sideOn = panel.mode === 'wide';
  if (!panel.chatTouched) panel.chatOn = panel.mode !== 'narrow';
  const c = app.classList; c.toggle('hide-side', !panel.sideOn); c.toggle('hide-chat', !panel.chatOn);
  c.toggle('ov-side', panel.mode !== 'wide' && panel.sideOn); c.toggle('ov-chat', panel.mode === 'narrow' && panel.chatOn);
  $('bPanels').classList.toggle('on', panel.sideOn); $('bChat').classList.toggle('on', panel.chatOn);
  if (cy) { cy.resize(); if (needFit && $('cy').getBoundingClientRect().width > 60) { needFit = false; fitView(); } }
}
const showSide = () => { panel.sideOn = true; panel.sideTouched = true; layoutPanels(); };
const closeOverlays = () => { if (panel.mode !== 'wide' && panel.sideOn) { panel.sideOn = false; panel.sideTouched = true; layoutPanels(); } };

// ---------------------------------------------------------------- side panels
const side = initSide({
  vm, style, graph: () => graph, modColor: (m) => modColor(m), langColor: (l) => langColor(l), apply: applyChange, resetFilters, applyPreset,
  reveal: (t) => { closeOverlays(); void reveal(t); }, focusFolder: (p) => { closeOverlays(); focusFolder(p); }, showSide, collapseAll: () => { vm.collapseAll(); render({ fit: true, relayout: true }); }, expandAll: () => { if (vm.files.size > 400 && !confirm(`Opening every folder shows up to ${vm.files.size} files and may be slow. Continue?`)) return; vm.expandAllFolders(); render({ fit: true, relayout: true }); },
  autoFit: () => { vm.autoCollapse(120); render({ fit: true, relayout: true }); }, clearFocus,
});

// ---------------------------------------------------------------- chat
interface Msg { id: number; raw: string; body: HTMLElement; status: HTMLElement; box: HTMLElement; sources: SourceView[]; raf?: number; done: boolean }
const msgs = new Map<number, Msg>(); let nextId = 1; let busy = false;
function inline(parent: HTMLElement, text: string, onCite: (n: number) => void): void {
  const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[\d+\])/g; let last = 0; let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    if (m[1]) { const code = m[1].slice(1, -1); const fid = vm.files.has(code) ? code : baseByName.get(code);
      if (fid) { const b = h('button', { class: 'ref', title: 'Show in graph' }, code); b.onclick = () => void reveal({ fileId: fid }); parent.append(b); } else parent.append(h('code', {}, code)); }
    else if (m[2]) parent.append(h('strong', {}, m[2].slice(2, -2)));
    else { const n = parseInt(m[3].slice(1, -1), 10); const b = h('button', { class: 'cite', title: `Show source ${n} in the graph` }, String(n)); b.onclick = () => onCite(n); parent.append(b); }
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.append(text.slice(last));
}
function renderMd(src: string, into: HTMLElement, onCite: (n: number) => void): void {
  into.textContent = ''; const lines = src.split('\n'); let para: string[] = []; let list: { el: HTMLElement; ordered: boolean } | null = null;
  const flush = () => { if (para.length) { const p = h('p'); inline(p, para.join(' '), onCite); into.append(p); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (/^\s*```/.test(ln)) { flush(); list = null; const buf: string[] = []; i++; while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]); into.append(h('pre', {}, h('code', {}, buf.join('\n')))); continue; }
    const hd = ln.match(/^#{1,4}\s+(.*)/); if (hd) { flush(); list = null; const e = h('h4'); inline(e, hd[1], onCite); into.append(e); continue; }
    const li = ln.match(/^\s*([-*•]|\d+[.)])\s+(.*)/);
    if (li) { flush(); const ordered = /\d/.test(li[1]); if (!list || list.ordered !== ordered) { const el: HTMLElement = h(ordered ? 'ol' : 'ul'); into.append(el); list = { el, ordered }; } const it = h('li'); inline(it, li[2], onCite); list.el.append(it); continue; }
    if (!ln.trim()) { flush(); list = null; continue; }
    para.push(ln.trim());
  }
  flush();
}
const scroll = () => { const m = $('msgs'); m.scrollTop = m.scrollHeight; };
function focusSource(msg: Msg, n: number): void { const s = msg.sources[n - 1]; if (!s) return; void setHighlight({ symbols: s.symId ? [s.symId] : [], files: s.fileId ? [s.fileId] : [], cited: true }); if (s.fileId) send({ type: 'detail', fileId: s.fileId, symId: s.symId }); }
function paint(msg: Msg): void { msg.raf = undefined; renderMd(msg.raw, msg.body, (n) => focusSource(msg, n)); scroll(); }
function submit(q: string): void {
  q = q.trim(); if (!q || busy) return; $('suggest').textContent = ''; const id = nextId++; busy = true; setBusy(true);
  $('msgs').append(h('div', { class: 'msg user' }, q));
  const status = h('div', { class: 'status' }, 'Searching the code…'); const body = h('div', { class: 'body' }); const box = h('div', { class: 'msg bot' }, status, body);
  $('msgs').append(box); msgs.set(id, { id, raw: '', body, status, box, sources: [], done: false }); scroll(); send({ type: 'ask', id, q });
}
function setBusy(b: boolean) { const s = $<HTMLButtonElement>('bSend'); s.textContent = b ? 'Stop' : 'Ask'; s.type = b ? 'button' : 'submit'; s.classList.toggle('stop', b); }
function finish(msg: Msg, r: AnswerView): void {
  msg.done = true; busy = false; setBusy(false); msg.status.remove(); msg.sources = r.sources; if (msg.raf) cancelAnimationFrame(msg.raf);
  renderMd(r.answer, msg.body, (n) => focusSource(msg, n));
  const meta = h('div', { class: 'meta' }); const conf = r.error ? 'unavailable' : r.confidence;
  meta.append(h('span', { class: `badge ${conf}`, title: conf === 'high' ? 'Cited sources strongly match the question' : conf === 'medium' ? 'Answer is cited but check the sources' : conf === 'low' ? 'Weak evidence — verify in the code' : 'AI unavailable' }, conf === 'unavailable' ? 'AI unavailable' : `${conf} confidence`));
  if (r.error && (r.error.kind === 'auth' || r.error.kind === 'config')) { const b = h('button', { class: 'primary' }, 'Set up AI'); b.onclick = () => send({ type: 'command', name: 'configure' }); meta.append(b); }
  if (r.error?.kind === 'model') { const b = h('button', { class: 'primary' }, 'Choose a model'); b.onclick = () => send({ type: 'command', name: 'selectModel' }); meta.append(b); }
  if (r.unverified.length) meta.append(h('div', { class: 'warn' }, `Could not verify these names in the code: ${r.unverified.join(', ')}`));
  msg.box.append(meta);
  if (r.sources.length) { const det = h('details', { class: 'srcs' }, h('summary', {}, `Sources (${r.sources.length})`));
    for (const s of r.sources) { const row = h('div', { class: 'src' }); const b = h('button', { class: 'link', title: 'Show in graph' }, `[${s.n}] ${s.label}`); b.onclick = () => focusSource(msg, s.n); row.append(b);
      if (s.fileId) { const o = h('button', { class: 'open', title: 'Open in editor' }, 'open'); o.onclick = () => send({ type: 'open', fileId: s.fileId!, line: s.line }); row.append(o); } det.append(row); }
    msg.box.append(det); }
  if (r.highlight.symbols.length || r.highlight.files.length) void setHighlight(r.highlight); scroll();
}
function suggestions(): void {
  const box = $('suggest'); box.textContent = ''; if (!graph) return;
  const entry = graph.entry[0]?.split('/').pop(); const top = [...graph.files].sort((a, b) => b.rank - a.rank)[0]?.id.split('/').pop();
  const qs = ['What does this project do?', 'How is the code organized?', entry ? `Walk me through what happens when \`${entry}\` runs` : null, top ? `What is \`${top}\` responsible for?` : null].filter(Boolean) as string[];
  for (const q of qs) { const b = h('button', { class: 'sugg' }, q); b.onclick = () => submit(q); box.append(b); }
  if (!ai.ready) { const note = h('div', { class: 'note' }, 'Answers need an AI model. Free options: Google Gemini, Groq, OpenRouter, or local Ollama. Without one, CodeMap still finds and highlights the relevant code.'); const b = h('button', { class: 'primary' }, 'Set up AI (1 minute)'); b.onclick = () => send({ type: 'command', name: 'configure' }); note.append(b); box.append(note); }
}

// ---------------------------------------------------------------- search box
let findSeq = 0; let items: FindItem[] = []; let active = -1;
function drawResults(): void {
  const r = $('results'); r.textContent = ''; r.style.display = items.length ? 'block' : 'none';
  items.forEach((it, i) => { const row = h('div', { class: 'res' + (i === active ? ' on' : ''), role: 'option' }, h('span', { class: 'k' }, it.kind === 'file' ? '▤' : 'ƒ'), h('span', { class: 'l' }, it.label), h('span', { class: 's' }, it.sub)); row.onmousedown = (e) => { e.preventDefault(); pick(i); }; r.append(row); });
}
function pick(i: number): void { const it = items[i]; if (!it) return; items = []; drawResults(); ($('search') as HTMLInputElement).value = ''; void reveal(it.kind === 'file' ? { fileId: it.ref } : { symId: it.ref }); }

// ---------------------------------------------------------------- help
function toggleHelp(): void {
  const c = $('help'); if (!c.hidden) { c.hidden = true; return; } c.hidden = false; c.textContent = '';
  const x = h('button', { class: 'x', 'aria-label': 'Close' }, '×'); x.onclick = () => { c.hidden = true; };
  const row = (sample: HTMLElement, text: string) => h('div', { class: 'hrow' }, sample, h('span', {}, text));
  const shape = (cls: string) => h('i', { class: `shp ${cls}` }); const line = (cls: string) => h('i', { class: `ln ${cls}` });
  c.append(x, h('h3', {}, 'How to read this map'),
    h('h4', {}, 'Nodes'), row(shape('circle'), 'File. Bigger = more lines (or more important, see Style).'), row(shape('box'), 'Collapsed folder with its file count. Double-click to open.'), row(shape('sq'), 'Class / interface / type (after "Show functions").'), row(shape('dot'), 'Function.  ◆ Method.  Faded = internal/private.'),
    h('h4', {}, 'Links'), row(line('imp'), 'Imports: arrow points to the file being used.'), row(line('call'), 'Calls (dotted = lower confidence).'), row(line('ext'), 'Inheritance.'), row(line('path'), 'Pink: the call path behind an AI answer.'),
    h('h4', {}, 'Layouts'), h('p', { class: 'doc' }, 'Layers: files that use others sit above the ones they use, so foundations sink to the bottom. Tree: the folder hierarchy. Groups: folders drawn as boxes.'),
    h('h4', {}, 'Mouse'), h('p', { class: 'doc' }, 'Hover: summary · Click: full documentation · Double-click: open folder / show functions / open code · Ctrl/⌘-click: open in editor · Drag to pan, wheel to zoom.'),
    h('h4', {}, 'Keys'), h('p', { class: 'doc' }, '/ search · f fit · Esc clear / exit · [ ] back / forward · 1 2 3 layouts · p panels · e functions · o open code · c focus · b blast radius · ← → tour · ? this help'));
}

// ---------------------------------------------------------------- feature modules (impact / health / tour)
function selection(): { fileId?: string; symId?: string } | undefined {
  if (!selected) return undefined; if (selected.startsWith('f:')) return { fileId: selected.slice(2) };
  if (selected.startsWith('s:')) { const sid = selected.slice(2); return { symId: sid, fileId: sid.slice(0, sid.indexOf('#')) }; } return undefined;
}
function showBusy(msg?: string): void { const b = $('busy'); if (!msg) { b.hidden = true; return; } b.textContent = msg; b.hidden = false; }

// ---------------------------------------------------------------- wiring
function loadGraph(g: GraphPayload): void {
  graph = g; modIndex.clear(); langIndex.clear(); folderIndex.clear(); g.modules.forEach((m, i) => modIndex.set(m.id, i)); Object.keys(g.stats.langs).forEach((l, i) => langIndex.set(l, i));
  [...new Set(g.files.map((f) => f.id.split('/')[0]))].forEach((t, i) => folderIndex.set(t, i));
  baseByName = new Map(); const dup = new Set<string>(); for (const f of g.files) { const b = f.id.split('/').pop()!; if (baseByName.has(b)) dup.add(b); else baseByName.set(b, f.id); } for (const d of dup) baseByName.delete(d);
  const first = vm.files.size === 0; const prev = new Set(vm.collapsed); vm.setData(g.files, g.edges); vm.mode = style.layout;
  if (first) vm.autoCollapse(120); else vm.collapsed = new Set([...prev].filter((d) => g.files.some((f) => f.id.startsWith(d + '/'))));
  $('title').textContent = g.name; $('title').title = `${g.stats.files} files · ${g.stats.loc.toLocaleString()} lines · indexed in ${(g.stats.ms / 1000).toFixed(1)}s`;
  ai = g.ai; paintAi(); cy.style(makeStyle() as any); render({ fit: first, relayout: true }); layoutButtons(); side.redraw(); crumbs(); if (!msgs.size) suggestions();
}
function paintAi(): void { const b = $('bAi'); b.textContent = ai.ready ? `AI: ${ai.label}` : 'Set up AI'; b.classList.toggle('off', !ai.ready); b.title = ai.ready ? 'Change AI provider' : ai.hint ?? 'Choose a free AI provider'; }

window.addEventListener('message', (ev: MessageEvent<ToWeb>) => {
  const m = ev.data;
  switch (m.type) {
    case 'graph': loadGraph(m.data); break;
    case 'ai': ai = m.data; paintAi(); tourUi?.setAiReady(m.data.ready); if (!msgs.size) suggestions(); break;
    case 'symbols': { vm.sym.set(m.data.fileId, m.data); const l = waiting.get(m.data.fileId) ?? []; waiting.delete(m.data.fileId); l.forEach((r) => r(m.data)); if (vm.expanded.has(m.data.fileId)) render({ fit: false, relayout: true }); break; }
    case 'detail': showDetail(m.data); break;
    case 'found': if (m.seq === findSeq) { items = m.items; active = items.length ? 0 : -1; drawResults(); } break;
    case 'retrieved': { const g = msgs.get(m.id); if (!g) break; g.sources = m.sources; g.status.textContent = ai.ready ? `Found ${m.sources.length} relevant ${m.sources.length === 1 ? 'source' : 'sources'} — asking ${ai.label}…` : `Found ${m.sources.length} relevant sources`; if (m.highlight.symbols.length || m.highlight.files.length) void setHighlight({ ...m.highlight, cited: false }); break; }
    case 'token': { const g = msgs.get(m.id); if (!g) break; g.raw += m.text; g.status.textContent = 'Answering…'; g.raf ??= requestAnimationFrame(() => paint(g)); break; }
    case 'status': { const g = msgs.get(m.id); if (g) g.status.textContent = m.text; break; }
    case 'reset': { const g = msgs.get(m.id); if (g) { g.raw = ''; g.body.textContent = ''; } break; }
    case 'answer': { const g = msgs.get(m.id); if (g) finish(g, m.result); break; }
    case 'failed': { const g = msgs.get(m.id); if (g) { g.status.remove(); g.body.textContent = m.message; g.box.classList.add('err'); } busy = false; setBusy(false); break; }
    case 'cancelled': { const g = msgs.get(m.id); if (g) g.status.textContent = 'Stopped.'; busy = false; setBusy(false); break; }
    case 'impact': impactUi.enter(m.data); break;
    case 'health': healthUi.set(m.data); break;
    case 'busy': if (m.what === 'health') healthUi.setBusy(m.msg, m.pct); else showBusy(m.msg); break;
    case 'idle': showBusy(); if (m.what === 'health') healthUi.clearBusy(); break;
    case 'notice': toast(m.text); break;
    case 'tour': tourUi.start(m.data, m.aiReady); break;
    case 'tourAi': tourUi.onAi(m); break;
    case 'prefill': { const q = $<HTMLTextAreaElement>('q'); q.value = m.text; q.focus(); break; }
    default: break;
  }
});

function init(): void {
  cy = cytoscape({ container: $('cy'), elements: [], style: makeStyle(), userZoomingEnabled: false, minZoom: 0.03, maxZoom: 3, boxSelectionEnabled: false, textureOnViewport: true, hideEdgesOnViewport: false, motionBlur: false, pixelRatio: Math.min(window.devicePixelRatio || 1, 1.5) });
  setupWheel();
  new MutationObserver(() => cy.style(makeStyle() as any)).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  cy.on('tap', 'node', (e) => {
    const n = e.target as cytoscape.NodeSingular; const id = n.id(); const kind = n.data('kind') as string; const oe = e.originalEvent as MouseEvent | undefined;
    if (selected) cy.getElementById(selected).removeClass('sel'); selected = id; n.addClass('sel'); hideTip();
    if (kind === 'symbol') { const symId = id.slice(2); const fileId = n.data('fileId') as string; pushNav({ symId }); crumbs({ symId }, n.data('label')); if (oe && (oe.ctrlKey || oe.metaKey)) send({ type: 'open', fileId, line: Number(/:(\d+)$/.exec(symId)?.[1] ?? 1) }); send({ type: 'detail', fileId, symId }); }
    else if (kind === 'file') { const fileId = id.slice(2); pushNav({ fileId }); crumbs({ fileId }); side.scrollExplorerTo(fileId); if (oe && (oe.ctrlKey || oe.metaKey)) send({ type: 'open', fileId }); send({ type: 'detail', fileId }); }
    else { crumbs({ fileId: id.slice(2) + '/' }); showDirDetail(id.slice(2)); }
  });
  cy.on('dbltap', 'node', (e) => {
    const n = e.target as cytoscape.NodeSingular; const id = n.id(); const kind = n.data('kind') as string;
    if (kind === 'dir-closed' || kind === 'dir-open') { const p = id.slice(2); if (vm.collapsed.has(p)) vm.collapsed.delete(p); else vm.collapsed.add(p); render({ fit: false, relayout: true }); }
    else if (kind === 'file') void showSymbols(id.slice(2), !vm.expanded.has(id.slice(2)));
    else send({ type: 'open', fileId: n.data('fileId'), line: Number(/:(\d+)$/.exec(id.slice(2))?.[1] ?? 1) });
  });
  cy.on('tap', (e) => { if (e.target === cy) { $('detail').hidden = true; $('help').hidden = true; } });
  // hover effects are debounced and skipped while panning/zooming (nodes sliding under the cursor used to trigger a full restyle each frame)
  let hoverTimer: number | undefined; let hovered: cytoscape.CollectionReturnValue | undefined; let dimmed = false;
  const clearHover = () => { if (hovered) { cy.batch(() => { hovered!.removeClass('nbr'); if (dimmed) cy.elements('.faded').removeClass('faded'); }); hovered = undefined; dimmed = false; } };
  cy.on('mouseover', 'node', (e) => {
    clearTimeout(hoverTimer); const n = e.target as cytoscape.NodeSingular;
    hoverTimer = window.setTimeout(() => {
      if (interacting) return; showTip(n, e); if (lastHl) return; clearHover();
      const nb = n.closedNeighborhood().union(n.ancestors()); hovered = nb;
      cy.batch(() => { nb.addClass('nbr'); if (cy.elements().length <= 500) { cy.elements().not(nb).addClass('faded'); dimmed = true; } });
    }, 80);
  });
  cy.on('mouseout', 'node', () => { clearTimeout(hoverTimer); hideTip(); clearHover(); });
  cy.on('pan zoom drag', () => { hideTip(); markInteracting(); clearTimeout(hoverTimer); });

  const ui: UiCtx = { vm, style, send, toast, reveal: (t, o) => reveal(t, o ?? true), setHighlight, clearHighlight, render, resetFilters, renderMd, selection, aiReady: () => ai.ready, fit: fitView, hideDetail: () => { $('detail').hidden = true; },
    exitImpact: () => impactUi.exit(), exitTour: () => tourUi.exit(), showSide: (tab) => { side.setTab(tab); showSide(); } };
  impactUi = initImpact(ui); healthUi = initHealth(ui); tourUi = initTour(ui); healthUi.draw();
  $('bFit').onclick = fitView; $('bClear').onclick = clearHighlight; $('bDocs').onclick = () => send({ type: 'command', name: 'docs' });
  $('bRefresh').onclick = () => send({ type: 'command', name: 'reindex' }); $('bAi').onclick = () => send({ type: 'command', name: 'configure' });
  $('bHelp').onclick = toggleHelp; $('bBack').onclick = () => navGo(-1); $('bFwd').onclick = () => navGo(1); navButtons();
  $('bPanels').onclick = () => { panel.sideOn = !panel.sideOn; panel.sideTouched = true; layoutPanels(); };
  $('bChat').onclick = () => { panel.chatOn = !panel.chatOn; panel.chatTouched = true; layoutPanels(); };
  $('stats').onclick = () => { side.setTab('filters'); showSide(); }; $('bResetEmpty').onclick = resetFilters;
  for (const [id, l] of [['lyLayers', 'layers'], ['lyTree', 'tree'], ['lyGroups', 'groups']] as [string, StyleState['layout']][]) $(id).onclick = () => { style.layout = l; applyChange('layout'); side.redraw('style'); };
  $('bNew').onclick = () => { send({ type: 'resetChat' }); $('msgs').textContent = ''; msgs.clear(); clearHighlight(); suggestions(); };
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); const q = $<HTMLTextAreaElement>('q'); const v = q.value; q.value = ''; submit(v); });
  $('bSend').addEventListener('click', () => { if (busy) send({ type: 'cancel' }); });
  $('q').addEventListener('keydown', (e) => { const k = e as KeyboardEvent; if (k.key === 'Enter' && !k.shiftKey && !k.isComposing) { k.preventDefault(); ($('composer') as HTMLFormElement).requestSubmit(); } });
  const s = $<HTMLInputElement>('search');
  const doFind = debounce((v: string) => send({ type: 'find', seq: ++findSeq, q: v }), 140);
  s.addEventListener('input', () => { const v = s.value; if (v.trim().length < 2) { items = []; drawResults(); return; } doFind(v); });
  s.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { active = Math.min(items.length - 1, active + 1); drawResults(); e.preventDefault(); } else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); drawResults(); e.preventDefault(); } else if (e.key === 'Enter') pick(active); else if (e.key === 'Escape') { items = []; drawResults(); s.blur(); } });
  s.addEventListener('blur', () => { setTimeout(() => { items = []; drawResults(); }, 120); });
  document.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement; if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (tourUi.active() && tourUi.onKey(e)) { e.preventDefault(); return; }
    if (e.key === 'Escape' && impactUi.active()) { impactUi.exit(); return; }
    const selId = selected?.startsWith('f:') ? selected.slice(2) : selected?.startsWith('s:') ? selected.slice(2, selected.indexOf('#')) : undefined;
    switch (e.key) {
      case '/': e.preventDefault(); s.focus(); break; case 'Escape': clearHighlight(); $('help').hidden = true; break; case 'f': fitView(); break; case '?': toggleHelp(); break;
      case '[': navGo(-1); break; case ']': navGo(1); break; case 'p': $('bPanels').click(); break;
      case '1': case '2': case '3': style.layout = (['layers', 'tree', 'groups'] as const)[Number(e.key) - 1]; applyChange('layout'); side.redraw('style'); break;
      case 'b': impactUi.startForSelection(); break;
      case 'e': if (selId) void showSymbols(selId, !vm.expanded.has(selId)); break; case 'o': if (selId) send({ type: 'open', fileId: selId }); break; case 'c': if (selId) focusOn(selId); break;
    }
  });
  const rootStyle = document.documentElement.style; const setW = (v: string, px: number, min: number, maxFrac: number) => rootStyle.setProperty(v, `${Math.max(min, Math.min(px, window.innerWidth * maxFrac))}px`);
  const dragger = (id: string, fn: (x: number) => void) => { const el = $(id); el.addEventListener('pointerdown', (e) => { el.setPointerCapture(e.pointerId); const mv = (ev: PointerEvent) => fn(ev.clientX); const up = () => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); }; el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); }); };
  dragger('split', (x) => setW('--chatW', window.innerWidth - x, 300, 0.7));
  dragger('sideSplit', (x) => setW('--sideW', x, 220, 0.4));
  new ResizeObserver(() => layoutPanels()).observe($('app')); new ResizeObserver(() => { cy.resize(); if (needFit && $('cy').getBoundingClientRect().width > 60) { needFit = false; fitView(); } }).observe($('graphWrap'));
  if ((window as any).__CM_TEST__) (window as any).__cm = { cy };
  layoutPanels(); layoutButtons(); crumbs(); send({ type: 'ready' });
}
init();
