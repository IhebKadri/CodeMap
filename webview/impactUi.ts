import { $, h } from './dom';
import { defaultFilters, FilterState } from './filters';
import { base, symName, UiCtx } from './ctx';
import type { ImpactPayload } from '../src/ext/protocol';

const RISK_TEXT: Record<string, string> = { low: 'Low risk', medium: 'Medium risk', high: 'High risk', critical: 'Critical risk' };
const LEVEL_NAME = (d: number) => (d === 0 ? 'Changed' : d === 1 ? 'Directly affected' : `${d} steps away`);

export function initImpact(ctx: UiCtx) {
  const card = $('impact'); const menu = $('impactMenu'); let data: ImpactPayload | null = null;
  let saved: { filters: FilterState; collapsed: Set<string>; expanded: Set<string> } | null = null;

  const startForSelection = () => { const s = ctx.selection(); if (!s) { ctx.toast('Click a file or function in the graph first, then choose blast radius.'); return; } ctx.send({ type: 'impact', ...s }); };
  const items: { label: string; hint: string; act: () => void }[] = [
    { label: 'Blast radius of the selected node', hint: 'What breaks if you change it (key: b)', act: startForSelection },
    { label: 'PR impact: uncommitted changes', hint: 'Colour what your working tree touches', act: () => ctx.send({ type: 'prImpact', mode: 'working' }) },
    { label: 'PR impact: this branch vs main', hint: 'Everything on this branch since it left main', act: () => ctx.send({ type: 'prImpact', mode: 'branch' }) },
    { label: 'PR impact: last commit', hint: 'What the latest commit affects', act: () => ctx.send({ type: 'prImpact', mode: 'last' }) },
  ];
  const closeMenu = () => { menu.hidden = true; $('bImpact').setAttribute('aria-expanded', 'false'); };
  const openMenu = () => { menu.textContent = ''; for (const it of items) { const b = h('button', { class: 'mi', title: it.hint, role: 'menuitem' }, h('span', {}, it.label), h('small', {}, it.hint)); b.onclick = () => { closeMenu(); it.act(); }; menu.append(b); } menu.hidden = false; $('bImpact').setAttribute('aria-expanded', 'true'); };
  $('bImpact').onclick = (e) => { e.stopPropagation(); if (menu.hidden) openMenu(); else closeMenu(); };
  document.addEventListener('click', (e) => { if (!menu.hidden && !(e.target as HTMLElement).closest('.menuWrap')) closeMenu(); });

  function shownDepth(d: ImpactPayload): number { let total = 0; for (const b of d.byDepth) { total += b.total; if (total > 220 && b.depth > 1) return Math.max(1, b.depth - 1); } return Math.max(1, d.maxDepth); }
  function enter(d: ImpactPayload): void {
    ctx.exitTour(); ctx.hideDetail(); data = d;
    if (!saved) saved = { filters: JSON.parse(JSON.stringify(ctx.vm.filters)), collapsed: new Set(ctx.vm.collapsed), expanded: new Set(ctx.vm.expanded) };
    ctx.vm.setFilters(defaultFilters()); ctx.vm.collapsed.clear(); ctx.vm.expanded.clear(); ctx.clearHighlight();
    ctx.vm.impact = { levels: new Map(Object.entries(d.files)), symLevels: new Map(Object.entries(d.symbols)), maxShown: shownDepth(d), only: true, layout: 'ripple' };
    if (ctx.vm.build().nodes.length > 170) ctx.vm.autoCollapse(120);
    ctx.render({ fit: true, relayout: true }); draw(); ctx.showSide('explorer');
  }
  function exit(): void {
    if (!data) return; data = null; ctx.vm.impact = null;
    if (saved) { ctx.vm.setFilters(saved.filters); ctx.vm.collapsed = saved.collapsed; ctx.vm.expanded = saved.expanded; saved = null; }
    card.hidden = true; card.textContent = ''; ctx.clearHighlight(); ctx.render({ fit: true, relayout: true });
  }
  function counts(d: ImpactPayload) { const im = ctx.vm.impact!; const shown = Object.entries(d.files).filter(([, l]) => l > 0 && l <= im.maxShown).length; return shown; }
  function draw(): void {
    const d = data; if (!d) return; const im = ctx.vm.impact!; card.hidden = false; card.textContent = '';
    const x = h('button', { class: 'x', 'aria-label': 'Exit impact view', title: 'Exit impact view (Esc)' }, '×'); x.onclick = () => ctx.exitImpact();
    card.append(x, h('h3', {}, d.title), h('div', { class: 'sub' }, d.subtitle));
    card.append(h('div', { class: `risk ${d.risk}`, role: 'status' }, h('b', {}, RISK_TEXT[d.risk]), h('ul', {}, ...d.reasons.map((r) => h('li', {}, r)))));
    card.append(h('div', { class: 'metrics' }, ...([['files', 'Files affected'], ['functions', 'Functions'], ['modules', 'Modules'], ['tests', 'Tests']] as const).map(([k, l]) => h('div', {}, h('b', {}, String(d.counts[k])), h('span', {}, l)))));
    // controls
    const depthOut = h('output', {}, `${im.maxShown}`); const slider = h('input', { type: 'range', min: '1', max: String(Math.max(1, d.maxDepth)), step: '1', 'aria-label': 'Maximum depth shown' }); slider.value = String(im.maxShown);
    slider.oninput = () => { im.maxShown = Number(slider.value); depthOut.textContent = slider.value; ctx.render({ fit: true, relayout: true }); };
    const only = h('input', { type: 'checkbox' }); only.checked = im.only; only.onchange = () => { im.only = only.checked; ctx.render({ fit: true, relayout: true }); };
    const mode = h('div', { class: 'seg mini2' }); for (const [v, l] of [['ripple', 'Ripple'], ['layers', 'Layers']] as const) { const b = h('button', { class: im.layout === v ? 'on' : '' }, l); b.onclick = () => { im.layout = v; ctx.render({ fit: true, relayout: true }); draw(); }; mode.append(b); }
    card.append(h('div', { class: 'ctl' }, h('label', {}, h('span', {}, 'Depth shown'), slider, depthOut), h('label', { class: 'chk' }, only, 'Only affected files'), mode));
    if (d.pr) {
      const pr = d.pr; const det = h('details', {}, h('summary', {}, `Changed in this diff (${pr.changed.length})`));
      for (const c of pr.changed.slice(0, 60)) { const b = h('button', { class: 'link', title: c.path }, h('span', { class: `st st-${c.status}` }, c.status), c.path); b.onclick = () => void ctx.reveal({ fileId: c.path }); det.append(h('div', {}, b)); }
      card.append(det); if (pr.functions.length) card.append(h('p', { class: 'doc' }, `Functions touched: ${pr.functions.slice(0, 12).join(', ')}${pr.functions.length > 12 ? ', …' : ''}`));
      if (pr.deleted.length) card.append(h('p', { class: 'doc' }, `Deleted: ${pr.deleted.slice(0, 6).map(base).join(', ')}`)); for (const n of pr.notes) card.append(h('p', { class: 'note2' }, n));
    }
    const fnIds = Object.entries(d.symbols).filter(([, l]) => l > 0).sort((a, b) => a[1] - b[1]).slice(0, 12);
    if (fnIds.length) { const det = h('details', {}, h('summary', {}, `Affected functions (${d.counts.functions})`)); for (const [id, l] of fnIds) { const b = h('button', { class: 'link', title: id }, h('span', { class: `lv lv${Math.min(3, l)}` }, String(l)), `${symName(id)}  ·  ${base(id.slice(0, id.indexOf('#')))}`); b.onclick = () => void ctx.reveal({ symId: id }); det.append(h('div', {}, b)); } card.append(det); }
    for (const g of d.byDepth) {
      if (g.depth > im.maxShown) continue; const det = h('details', {}, h('summary', {}, h('span', { class: `lv lv${Math.min(3, g.depth)}` }, String(g.depth)), `${LEVEL_NAME(g.depth)} (${g.total})`)); if (g.depth <= 1) det.open = true;
      for (const f of g.files.slice(0, 40)) { const b = h('button', { class: 'link', title: f }, base(f), d.possible.includes(f) ? h('em', { title: 'Imports a changed file but no call to the changed code was found' }, ' ~') : null, h('small', {}, ' ' + f.slice(0, f.length - base(f).length))); b.onclick = () => void ctx.reveal({ fileId: f }); det.append(h('div', {}, b)); }
      if (g.total > 40) det.append(h('div', { class: 'more' }, `+ ${g.total - 40} more`)); card.append(det);
    }
    if (d.tests.length) { const det = h('details', {}, h('summary', {}, `Tests to run (${d.tests.length})`)); for (const t of d.tests.slice(0, 30)) { const b = h('button', { class: 'link', title: t }, t); b.onclick = () => void ctx.reveal({ fileId: t }); det.append(h('div', {}, b)); } card.append(det); }
    else if (d.counts.files >= 5) card.append(h('p', { class: 'note2' }, 'No test file reaches the affected code.'));
    card.append(h('p', { class: 'legend2' }, h('i', { class: 'lv lv0' }, ''), 'changed ', h('i', { class: 'lv lv1' }, ''), 'direct ', h('i', { class: 'lv lv2' }, ''), '2 steps ', h('i', { class: 'lv lv3' }, ''), '3+ · “~” = only imports the file'));
    const acts = h('div', { class: 'acts' }); const cp = h('button', { class: 'primary' }, 'Copy as Markdown'); cp.onclick = () => ctx.send({ type: 'export', what: 'impact', how: 'copy' });
    const sv = h('button', {}, 'Save report'); sv.onclick = () => ctx.send({ type: 'export', what: 'impact', how: 'save' }); const ex = h('button', {}, 'Exit'); ex.onclick = () => ctx.exitImpact(); acts.append(cp, sv, ex); card.append(acts);
    void counts;
  }
  return { enter, exit, active: () => !!data, startForSelection, closeMenu };
}
