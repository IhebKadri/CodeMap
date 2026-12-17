/** Iterative Tarjan strongly-connected components over `nodes` (edges to nodes outside the set are ignored). */
export function tarjan(nodes: string[], adj: (n: string) => readonly string[]): string[][] {
  const member = new Set(nodes); const index = new Map<string, number>(), low = new Map<string, number>(), on = new Set<string>(), stack: string[] = [], out: string[][] = []; let idx = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }]; index.set(root, idx); low.set(root, idx++); stack.push(root); on.add(root);
    while (work.length) {
      const fr = work[work.length - 1]; const nb = adj(fr.v);
      if (fr.i < nb.length) {
        const w = nb[fr.i++]; if (!member.has(w)) continue;
        if (!index.has(w)) { index.set(w, idx); low.set(w, idx++); stack.push(w); on.add(w); work.push({ v: w, i: 0 }); }
        else if (on.has(w)) low.set(fr.v, Math.min(low.get(fr.v)!, index.get(w)!));
      } else {
        if (low.get(fr.v) === index.get(fr.v)) { const comp: string[] = []; let w: string; do { w = stack.pop()!; on.delete(w); comp.push(w); } while (w !== fr.v); out.push(comp); }
        work.pop(); if (work.length) { const p = work[work.length - 1].v; low.set(p, Math.min(low.get(p)!, low.get(fr.v)!)); }
      }
    }
  }
  return out;
}
