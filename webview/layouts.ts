export interface Pt { x: number; y: number }
export interface LNode { id: string; w: number }

/** Layered (Sugiyama-style) layout: sources on top, foundations at the bottom. Deterministic, cycle-safe. */
export function layeredLayout(nodes: LNode[], edges: { s: string; t: string }[], o: { dir: 'down' | 'right'; group: (id: string) => string; maxPerRow?: number }): Map<string, Pt> {
  const pos = new Map<string, Pt>(); if (!nodes.length) return pos;
  const ids = nodes.map((n) => n.id); const width = new Map(nodes.map((n) => [n.id, n.w])); const idSet = new Set(ids);
  const out = new Map<string, string[]>(ids.map((i) => [i, []])); const inn = new Map<string, string[]>(ids.map((i) => [i, []]));
  for (const e of edges) if (idSet.has(e.s) && idSet.has(e.t) && e.s !== e.t) { out.get(e.s)!.push(e.t); inn.get(e.t)!.push(e.s); }
  const connected = ids.filter((i) => out.get(i)!.length || inn.get(i)!.length); const loose = ids.filter((i) => !out.get(i)!.length && !inn.get(i)!.length);

  // Tarjan SCC (iterative) so cycles collapse into one layer
  const index = new Map<string, number>(), low = new Map<string, number>(), onStack = new Set<string>(), stack: string[] = [], comp = new Map<string, number>();
  let idx = 0, nc = 0;
  for (const root of connected) {
    if (index.has(root)) continue;
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }]; index.set(root, idx); low.set(root, idx++); stack.push(root); onStack.add(root);
    while (work.length) {
      const fr = work[work.length - 1]; const nb = out.get(fr.v)!;
      if (fr.i < nb.length) {
        const w = nb[fr.i++];
        if (!index.has(w)) { index.set(w, idx); low.set(w, idx++); stack.push(w); onStack.add(w); work.push({ v: w, i: 0 }); }
        else if (onStack.has(w)) low.set(fr.v, Math.min(low.get(fr.v)!, index.get(w)!));
      } else {
        if (low.get(fr.v) === index.get(fr.v)) { let w: string; do { w = stack.pop()!; onStack.delete(w); comp.set(w, nc); } while (w !== fr.v); nc++; }
        work.pop(); if (work.length) { const p = work[work.length - 1].v; low.set(p, Math.min(low.get(p)!, low.get(fr.v)!)); }
      }
    }
  }
  const cOut = Array.from({ length: nc }, () => new Set<number>()); const cIn = Array.from({ length: nc }, () => 0);
  for (const e of edges) { const a = comp.get(e.s), b = comp.get(e.t); if (a !== undefined && b !== undefined && a !== b && !cOut[a].has(b)) { cOut[a].add(b); cIn[b]++; } }
  const layer = new Array<number>(nc).fill(0); const q: number[] = []; const deg = cIn.slice();
  for (let c = 0; c < nc; c++) if (!deg[c]) q.push(c);
  while (q.length) { const c = q.shift()!; for (const d of cOut[c]) { layer[d] = Math.max(layer[d], layer[c] + 1); if (--deg[d] === 0) q.push(d); } }
  const layers: string[][] = []; for (const id of connected) { const L = layer[comp.get(id)!]; (layers[L] ??= []).push(id); }
  for (let i = 0; i < layers.length; i++) layers[i] ??= [];
  for (const l of layers) l.sort((a, b) => o.group(a).localeCompare(o.group(b)) || a.localeCompare(b));
  const norm = new Map<string, number>(); const renorm = () => layers.forEach((l) => l.forEach((id, i) => norm.set(id, l.length > 1 ? i / (l.length - 1) : 0.5)));
  renorm();
  const sweep = (L: number, nbrs: Map<string, string[]>) => {
    const l = layers[L]; const bc = new Map<string, number>();
    for (const id of l) { const ns = nbrs.get(id)!; bc.set(id, ns.length ? ns.reduce((s, n) => s + (norm.get(n) ?? 0.5), 0) / ns.length : norm.get(id)!); }
    l.sort((a, b) => bc.get(a)! - bc.get(b)! || o.group(a).localeCompare(o.group(b)) || a.localeCompare(b));
    l.forEach((id, i) => norm.set(id, l.length > 1 ? i / (l.length - 1) : 0.5));
  };
  for (let it = 0; it < 6; it++) { for (let L = 1; L < layers.length; L++) sweep(L, inn); for (let L = layers.length - 2; L >= 0; L--) sweep(L, out); }

  const GAP = 26, ROWGAP = 62, LAYERGAP = 70, maxPerRow = o.maxPerRow ?? 14; let along = 0; // `along` = offset on the layer axis
  const place = (a: number, b: number, id: string) => pos.set(id, o.dir === 'down' ? { x: a, y: b } : { x: b, y: a });
  for (const l of layers) {
    if (!l.length) continue;
    const rows: string[][] = []; for (let i = 0; i < l.length; i += maxPerRow) rows.push(l.slice(i, i + maxPerRow));
    if (o.dir === 'down') {
      rows.forEach((row, r) => { const tw = row.reduce((s, id) => s + width.get(id)! + GAP, -GAP); let x = -tw / 2; for (const id of row) { place(x + width.get(id)! / 2, along + r * ROWGAP, id); x += width.get(id)! + GAP; } });
      along += (rows.length - 1) * ROWGAP + LAYERGAP;
    } else {
      let colW = 0;
      for (const id of l) { const w = width.get(id)!; if (w > colW) colW = w; }
      colW += 40;
      rows.forEach((row, r) => {
        const th = (row.length - 1) * 56;
        row.forEach((id, i) => place(-th / 2 + i * 56, along + r * colW, id));
      });
      along += rows.length * colW + 70;
    }
  }
  if (loose.length) {
    const cols = Math.max(4, Math.ceil(Math.sqrt(loose.length * 2))); const cell = 150; loose.sort((a, b) => o.group(a).localeCompare(o.group(b)) || a.localeCompare(b));
    const start = o.dir === 'down' ? along + 40 : along;
    loose.forEach((id, i) => { const c = i % cols, r = Math.floor(i / cols); const a = (c - (cols - 1) / 2) * cell, b = start + r * 56; place(a, b, id); });
  }
  return pos;
}

/** Tidy tree (folders → files → symbols). Leaves get consecutive slots, parents sit at the mean of their children. */
export function treeLayout(ids: string[], parentOf: Map<string, string | undefined>, order: (a: string, b: string) => number, o: { dir: 'down' | 'right'; dx?: number; dy?: number }): Map<string, Pt> {
  const idSet = new Set(ids); const kids = new Map<string, string[]>(); const roots: string[] = [];
  for (const id of ids) { const p = parentOf.get(id); if (p && idSet.has(p)) (kids.get(p) ?? kids.set(p, []).get(p)!).push(id); else roots.push(id); }
  roots.sort(order); for (const k of kids.values()) k.sort(order);
  const dx = o.dx ?? 200, dy = o.dy ?? 26; const pos = new Map<string, Pt>(); let slot = 0;
  const walk = (id: string, depth: number): number => {
    const ch = kids.get(id) ?? []; let b: number;
    if (!ch.length) b = slot++ * dy; else { const ys = ch.map((c) => walk(c, depth + 1)); b = (ys[0] + ys[ys.length - 1]) / 2; }
    pos.set(id, o.dir === 'right' ? { x: depth * dx, y: b } : { x: b * (dx / dy) * 0.9, y: depth * 110 });
    return b;
  };
  for (const r of roots) walk(r, 0);
  return pos;
}

/** Concentric "ripple" layout: the change at the centre, each ring one step further along the dependency chain. */
export function rippleLayout(nodes: { id: string; level: number; group: string; w: number }[], o: { ringGap?: number; spacing?: number } = {}): Map<string, Pt> {
  const pos = new Map<string, Pt>(); if (!nodes.length) return pos; const gap = o.ringGap ?? 130; const sp = o.spacing ?? 70;
  const rings = new Map<number, typeof nodes>(); for (const n of nodes) (rings.get(n.level) ?? rings.set(n.level, []).get(n.level)!).push(n);
  let prev = 0; const levels = [...rings.keys()].sort((a, b) => a - b);
  for (const L of levels) {
    const ring = rings.get(L)!.sort((a, b) => a.group.localeCompare(b.group) || a.id.localeCompare(b.id)); const n = ring.length;
    const minR = (n * sp) / (2 * Math.PI); const r = L === levels[0] && n === 1 ? 0 : Math.max(L === levels[0] ? 0 : prev + gap, minR); prev = Math.max(prev, r);
    const off = L * 0.6; ring.forEach((node, i) => { const a = off + (i / n) * 2 * Math.PI; pos.set(node.id, { x: Math.cos(a) * r, y: Math.sin(a) * r }); });
  }
  return pos;
}
