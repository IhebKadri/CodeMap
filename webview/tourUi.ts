import { $, h } from './dom';
import { base, UiCtx } from './ctx';
import type { AnswerView, Tour } from '../src/ext/protocol';

export function initTour(ctx: UiCtx) {
  const el = $('tour'); let tour: Tour | null = null; let idx = 0; let aiReady = false; let aiOn = true; let minimized = false;
  const ai = new Map<string, { text: string; state: 'idle' | 'loading' | 'done' | 'error'; result?: AnswerView; error?: string }>();
  const get = (id: string) => ai.get(id) ?? { text: '', state: 'idle' as const };

  function start(t: Tour, ready: boolean): void { ctx.exitImpact(); ctx.hideDetail(); tour = t; aiReady = ready; idx = 0; minimized = false; ai.clear(); go(0); }
  function exit(): void { if (!tour) return; tour = null; el.hidden = true; el.textContent = ''; ctx.clearHighlight(); }
  function go(i: number): void {
    if (!tour) return; idx = Math.max(0, Math.min(tour.stops.length - 1, i)); const s = tour.stops[idx]; draw();
    if (s.kind === 'overview') { ctx.clearHighlight(); void ctx.setHighlight({ files: s.files, symbols: [], cited: false }); }
    else void ctx.setHighlight({ files: [...new Set([...s.files, ...(s.pathFromPrev ?? [])])].slice(0, 30), symbols: s.symbols, filePath: s.pathFromPrev && s.pathFromPrev.length > 1 ? s.pathFromPrev : undefined, cited: true });
    if (aiOn && aiReady && get(s.id).state === 'idle') explain();
  }
  function explain(): void { if (!tour) return; const s = tour.stops[idx]; ai.set(s.id, { text: '', state: 'loading' }); draw(); ctx.send({ type: 'tourExplain', stopId: s.id }); }
  function onAi(m: { stopId: string; state: 'start' | 'token' | 'done' | 'error'; text?: string; result?: AnswerView; message?: string }): void {
    const cur = get(m.stopId);
    if (m.state === 'start') ai.set(m.stopId, { text: '', state: 'loading' });
    else if (m.state === 'token') ai.set(m.stopId, { text: cur.text + (m.text ?? ''), state: 'loading' });
    else if (m.state === 'done') ai.set(m.stopId, { text: m.text ?? cur.text, state: 'done', result: m.result });
    else ai.set(m.stopId, { text: cur.text, state: 'error', error: m.message });
    if (tour && tour.stops[idx].id === m.stopId) draw();
  }
  function cite(n: number): void { const r = tour ? get(tour.stops[idx].id).result : undefined; const s = r?.sources[n - 1]; if (s) void ctx.setHighlight({ symbols: s.symId ? [s.symId] : [], files: s.fileId ? [s.fileId] : [], cited: true }); }

  function draw(): void {
    if (!tour) return; const t = tour; const s = t.stops[idx]; el.hidden = false; el.textContent = ''; el.classList.toggle('min', minimized);
    const dots = h('div', { class: 'dots', role: 'tablist', 'aria-label': 'Tour progress' }); t.stops.forEach((x, i) => { const d = h('button', { class: `dot2${i === idx ? ' on' : ''}${i < idx ? ' done' : ''}`, title: x.title, 'aria-label': `Stop ${i + 1}: ${x.title}` }); d.onclick = () => go(i); dots.append(d); });
    const x = h('button', { class: 'x', 'aria-label': 'End tour', title: 'End tour (Esc)' }, '×'); x.onclick = () => ctx.exitTour();
    const mn = h('button', { class: 'x min', 'aria-label': minimized ? 'Expand' : 'Minimize', title: minimized ? 'Expand' : 'Minimize to see the graph' }, minimized ? '▴' : '▾'); mn.onclick = () => { minimized = !minimized; draw(); };
    el.append(x, mn, h('div', { class: 'tkicker' }, `Stop ${idx + 1} of ${t.stops.length} · ${s.subtitle}`), h('h3', {}, s.title));
    if (!minimized) {
      const body = h('div', { class: 'tbody' }); ctx.renderMd(s.text, body, () => undefined); el.append(body);
      el.append(h('div', { class: 'why' }, h('b', {}, 'Why it matters  '), s.why));
      if (s.facts.length) el.append(h('div', { class: 'facts' }, ...s.facts.map((f) => h('span', {}, h('b', {}, f.value), ' ', f.label))));
      const files = s.files.filter((f) => f); if (files.length) { const row = h('div', { class: 'tfiles' }, h('span', {}, 'Key files ')); for (const f of files.slice(0, 5)) { const b = h('button', { class: 'ref', title: f }, base(f)); b.onclick = () => void ctx.reveal({ fileId: f }); row.append(b); } el.append(row); }
      // AI explanation
      const st = get(s.id); const box = h('div', { class: 'tai' });
      if (st.state === 'idle') { if (aiReady) { const b = h('button', {}, 'Explain this stop with AI'); b.onclick = explain; box.append(b); } else { const b = h('button', {}, 'Set up a free AI for deeper explanations'); b.onclick = () => ctx.send({ type: 'command', name: 'configure' }); box.append(b); } }
      else { box.append(h('div', { class: 'tailabel' }, st.state === 'loading' ? 'AI is explaining…' : st.state === 'error' ? 'AI explanation unavailable' : 'AI explanation')); if (st.text) { const body2 = h('div', { class: 'tbody' }); ctx.renderMd(st.text, body2, cite); box.append(body2); }
        if (st.state === 'error') { box.append(h('div', { class: 'warn' }, st.error ?? 'Failed.')); const b = h('button', {}, 'Try again'); b.onclick = explain; box.append(b); }
        if (st.result?.unverified.length) box.append(h('div', { class: 'warn' }, `Could not verify: ${st.result.unverified.join(', ')}`)); }
      el.append(box);
      if (s.tryIt.length) { const d = h('details', {}, h('summary', {}, 'Try it'), h('ul', {}, ...s.tryIt.map((q) => { const li = h('li', {}); ctx.renderMd(q, li, () => undefined); return li; }))); el.append(d); }
    }
    const nav = h('div', { class: 'tnav' }); const back = h('button', {}, '← Back'); back.disabled = idx === 0; back.onclick = () => go(idx - 1);
    const next = h('button', { class: 'primary' }, idx === t.stops.length - 1 ? 'Finish' : 'Next →'); next.onclick = () => (idx === t.stops.length - 1 ? ctx.exitTour() : go(idx + 1));
    const toggle = h('label', { class: 'chk small' }, (() => { const i = h('input', { type: 'checkbox' }); i.checked = aiOn; i.disabled = !aiReady; i.onchange = () => { aiOn = i.checked; if (aiOn && aiReady && get(s.id).state === 'idle') explain(); }; return i; })(), 'AI narration');
    const cp = h('button', { class: 'mini-act', title: 'Copy the whole tour as Markdown' }, 'Copy'); cp.onclick = () => ctx.send({ type: 'export', what: 'tour', how: 'copy' }); const sv = h('button', { class: 'mini-act', title: 'Save TOUR.md' }, 'Save'); sv.onclick = () => ctx.send({ type: 'export', what: 'tour', how: 'save' });
    nav.append(back, dots, toggle, cp, sv, next); el.append(nav);
    (idx === 0 && !minimized ? next : null)?.focus?.();
  }
  /** Returns true when the key was handled. */
  function onKey(e: KeyboardEvent): boolean {
    if (!tour) return false; if (e.key === 'ArrowRight' || e.key === 'PageDown') { go(idx + 1); return true; } if (e.key === 'ArrowLeft' || e.key === 'PageUp') { go(idx - 1); return true; } if (e.key === 'Escape') { ctx.exitTour(); return true; } return false;
  }
  $('bTour').onclick = () => { if (tour) ctx.exitTour(); else ctx.send({ type: 'tour' }); };
  return { start, exit, onAi, onKey, active: () => !!tour, setAiReady(v: boolean) { aiReady = v; if (tour) draw(); } };
}
