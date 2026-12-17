import { $, h } from './dom';
import { base, UiCtx } from './ctx';
import type { HealthReport } from '../src/ext/protocol';

const COLOR = (s: number) => (s >= 80 ? '#3fb950' : s >= 60 ? '#d29922' : '#f85149');
const BADGE_COLOR = (s: number) => (s >= 90 ? 'brightgreen' : s >= 80 ? 'green' : s >= 70 ? 'yellow' : s >= 60 ? 'orange' : 'red');
const ago = (t: number) => { if (!t) return 'a while ago'; const d = Math.round((Date.now() / 1000 - t) / 86400); return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 60 ? `${d} days ago` : `${Math.round(d / 30)} months ago`; };

export function initHealth(ctx: UiCtx) {
  const root = $('pHealth'); let report: HealthReport | null = null; let busy: { msg: string; pct?: number } | null = null;
  const sec = (title: string, count: number | string, open: boolean, ...kids: (Node | null)[]) => { const d = h('details', { class: 'hsec' }, h('summary', {}, h('span', {}, title), h('em', {}, String(count)))); d.open = open; for (const k of kids) if (k) d.append(k); return d; };
  const row = (main: Node[], sub: string | null, click: () => void, extra?: Node) => { const b = h('div', { class: 'hrow2', role: 'button', tabindex: '0' }, h('div', { class: 'm' }, ...main), sub ? h('div', { class: 's' }, sub) : null, extra ?? null); b.onclick = (e) => { if ((e.target as HTMLElement).closest('.mini-act')) return; click(); }; b.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); click(); } }; return b; };
  const impactBtn = (fileId: string) => { const b = h('button', { class: 'mini-act', title: 'Show blast radius (what breaks if this changes)' }, 'Blast radius'); b.onclick = (e) => { e.stopPropagation(); ctx.send({ type: 'impact', fileId }); }; return b; };
  const chip = (t: string, cls = '') => h('span', { class: `chip3 ${cls}` }, t);

  function draw(): void {
    root.textContent = ''; const t = $('t_health'); t.textContent = report ? `Health · ${report.grade}` : 'Health';
    if (busy) { root.append(h('div', { class: 'hbusy' }, h('div', { class: 'spin' }), h('div', {}, busy.msg), busy.pct !== undefined ? h('progress', { max: '100', value: String(busy.pct) }) : null)); return; }
    if (!report) {
      const run = h('button', { class: 'primary big' }, 'Run health check'); run.onclick = () => ctx.send({ type: 'health', force: true });
      root.append(h('div', { class: 'hintro' }, h('h3', {}, 'Code health'), h('p', {}, 'A quick, honest checkup of this codebase:'),
        h('ul', {}, h('li', {}, 'Dependency cycles (and which import to cut)'), h('li', {}, 'Unused code: exports nothing references'), h('li', {}, 'Hotspots: files that change often and many things depend on'), h('li', {}, 'Oversized files and how much is reachable from tests')),
        h('p', { class: 'doc' }, 'Everything runs locally. Hotspots use your git history. No AI is involved, so it costs no quota.'), run)); return;
    }
    const r = report; const c = COLOR(r.score);
    const ring = h('div', { class: 'ring', style: `--p:${r.score};--c:${c}`, role: 'img', 'aria-label': `Health score ${r.score} out of 100, grade ${r.grade}` }, h('b', {}, r.grade), h('span', {}, String(r.score)));
    const bar = (p: HealthReport['parts'][number]) => h('div', { class: 'part', title: p.detail }, h('div', { class: 'pl' }, h('span', {}, p.label), h('em', {}, p.na ? 'n/a' : String(Math.round(p.score)))), h('div', { class: 'bar' }, h('i', { style: `width:${p.na ? 0 : p.score}%;background:${COLOR(p.score)}` })), h('small', {}, p.detail));
    root.append(h('div', { class: 'hhead' }, ring, h('div', { class: 'parts' }, ...r.parts.map(bar))));
    const acts = h('div', { class: 'mini' }); const mk = (label: string, fn: () => void, title = '') => { const b = h('button', { title }, label); b.onclick = fn; acts.append(b); };
    mk('Re-run', () => ctx.send({ type: 'health', force: true })); mk('Copy report', () => ctx.send({ type: 'export', what: 'health', how: 'copy' }), 'Copy as Markdown'); mk('Save HEALTH.md', () => ctx.send({ type: 'export', what: 'health', how: 'save' }));
    mk('Copy badge', () => ctx.send({ type: 'copyText', text: `![Code health](https://img.shields.io/badge/code%20health-${r.grade}%20(${r.score})-${BADGE_COLOR(r.score)})` }), 'Markdown badge for your README'); root.append(acts);
    if (r.recommendations.length) root.append(h('div', { class: 'recs' }, h('h4', {}, 'Fix first'), h('ol', {}, ...r.recommendations.map((x) => { const li = h('li', {}); ctx.renderMd(x, li, () => undefined); return li; }))));
    // cycles
    const cyc = r.cycles.map((cy) => row([chip(cy.typeOnly ? 'type-only' : cy.severity, cy.typeOnly ? 'ok' : cy.severity), h('span', {}, ` ${cy.size} files: ${cy.path.map(base).join(' → ')}`)], cy.typeOnly ? 'Only type imports: harmless at runtime.' : cy.culprits[0]?.reason ?? null,
      () => { void ctx.setHighlight({ files: cy.files, symbols: [], filePath: cy.path, cited: true }); }));
    root.append(sec('Dependency cycles', r.cycles.length, r.cycles.some((x) => !x.typeOnly), ...(cyc.length ? cyc : [h('p', { class: 'ok' }, '✓ No circular imports.')])));
    // hotspots
    const hot = r.hotspots.map((x) => row([h('b', {}, base(x.fileId)), chip(String(x.score), 'score'), h('small', {}, `  ${x.fileId.slice(0, x.fileId.length - base(x.fileId).length)}`)], `${x.commits} commits · ${x.authors} author${x.authors > 1 ? 's' : ''} · ${x.importedBy} dependents · last change ${ago(x.last)}`, () => void ctx.reveal({ fileId: x.fileId }), h('div', { class: 'tags' }, ...x.tags.map((t) => chip(t, t === 'untested' || t === 'single author' ? 'warn' : '')), impactBtn(x.fileId))));
    root.append(sec('Hotspots', r.git.available ? r.hotspots.length : 'n/a', r.hotspots.length > 0, ...(r.git.available ? (hot.length ? hot : [h('p', { class: 'ok' }, '✓ No risky hotspots found.')]) : [h('p', { class: 'doc' }, r.git.note ?? 'Git history unavailable.')]),
      r.git.available ? h('p', { class: 'doc' }, `Score = how often a file changes × how much depends on it (percentile ranks over ${r.git.days} days, ${r.git.commits} commits).`) : null));
    // dead code
    const unused = r.dead.filter((d) => d.kind !== 'over-exported'); const over = r.dead.filter((d) => d.kind === 'over-exported');
    const deadRow = (d: HealthReport['dead'][number]) => row([chip(d.confidence, d.confidence === 'high' ? 'warn' : ''), h('code', {}, d.name), h('small', {}, `  ${base(d.fileId)}${d.line ? ':' + d.line : ''}`)], d.reason, () => void ctx.reveal(d.symId ? { symId: d.symId } : { fileId: d.fileId }));
    root.append(sec('Unused code', unused.length, unused.length > 0 && unused.length <= 12, ...(unused.length ? unused.slice(0, 40).map(deadRow) : [h('p', { class: 'ok' }, '✓ No unused exports found.')]), unused.length > 40 ? h('p', { class: 'doc' }, `+ ${unused.length - 40} more in the saved report`) : null, h('p', { class: 'doc' }, 'Found by checking that a name appears nowhere else in the project. Code used by config, reflection or other repos can look unused: review before deleting.')));
    if (over.length) root.append(sec('Exported but only used locally', over.length, false, ...over.slice(0, 30).map(deadRow)));
    root.append(sec('Oversized files', r.godFiles.length, r.godFiles.length > 0, ...(r.godFiles.length ? r.godFiles.map((f) => row([h('b', {}, base(f.fileId))], f.reasons.join(' · '), () => void ctx.reveal({ fileId: f.fileId }), h('div', { class: 'tags' }, impactBtn(f.fileId)))) : [h('p', { class: 'ok' }, '✓ No oversized files.')])));
    const chain = h('p', { class: 'doc' }, `Longest dependency chain: ${r.chain.depth} files deep. `); if (r.chain.files.length > 1) { const b = h('button', { class: 'link' }, 'Show it'); b.onclick = () => void ctx.setHighlight({ files: r.chain.files, symbols: [], filePath: r.chain.files, cited: false }); chain.append(b); }
    root.append(sec('Tests and structure', `${r.testReach.pct}%`, false, h('p', { class: 'doc' }, r.testReach.hasTests ? `${r.testReach.tested} of ${r.testReach.total} source files are reachable from a test through imports (an estimate, not real coverage).` : 'No test files were detected.'), chain));
  }
  return { set(r: HealthReport) { report = r; busy = null; draw(); ctx.showSide('health'); }, setBusy(msg: string, pct?: number) { busy = { msg, pct }; draw(); }, clearBusy() { if (busy) { busy = null; draw(); } }, draw };
}
