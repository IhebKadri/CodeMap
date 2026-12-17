import { ProjectGraph, SymKind } from './types';
import { DiffResult } from './git';
import { blastRadius, ImpactResult, impactMarkdown } from './impact';

const CALLABLE: SymKind[] = ['function', 'method'];
export interface PrImpact {
  diff: DiffResult; changedFiles: string[]; changedSymbols: string[]; deleted: string[]; renamed: { from: string; to: string }[];
  skipped: { path: string; reason: string }[]; notes: string[]; result: ImpactResult;
}

/** Turn a git diff into precise seeds (changed functions where possible, whole files otherwise) and compute the blast radius. */
export function prImpact(g: ProjectGraph, diff: DiffResult): PrImpact {
  const files = new Set<string>(); const syms = new Set<string>(); const deleted: string[] = []; const renamed: { from: string; to: string }[] = []; const skipped: { path: string; reason: string }[] = []; const notes: string[] = [];
  for (const c of diff.files) {
    if (c.status === 'D') { deleted.push(c.path); continue; }
    if (c.oldPath) renamed.push({ from: c.oldPath, to: c.path });
    const f = g.files.get(c.path); if (!f) { skipped.push({ path: c.path, reason: 'not an indexed source file' }); continue; }
    if (c.status === 'A' || !c.ranges.length) { files.add(f.id); continue; }
    const hit = new Set<string>(); let topLevel = 0;
    for (const [a, b] of c.ranges) {
      const over = f.symbols.filter((s) => s.line <= b && s.endLine >= a);
      if (!over.length) { topLevel++; continue; }
      const inner = over.filter((s) => !over.some((o) => o !== s && o.line >= s.line && o.endLine <= s.endLine && (o.line > s.line || o.endLine < s.endLine))); // innermost only
      for (const s of inner) hit.add(s.id);
    }
    if (!hit.size) { files.add(f.id); continue; }
    let fileLevel = false;
    for (const id of hit) { const s = g.symbols.get(id)!; if (CALLABLE.includes(s.kind)) syms.add(id); else fileLevel = true; } // types/classes are used without calls, so analyse at file level
    if (fileLevel) files.add(f.id);
    if (topLevel) notes.push(`${f.id}: ${topLevel} edit${topLevel > 1 ? 's' : ''} outside any function (imports, constants) were not treated as API changes.`);
  }
  if (deleted.length) notes.push(`${deleted.length} deleted file${deleted.length > 1 ? 's' : ''}: files that imported them must be updated (not shown in the graph).`);
  const result = blastRadius(g, { files: [...files], symbols: [...syms] });
  // changed files that are only touched through symbols still count as changed (depth 0)
  return { diff, changedFiles: [...new Set([...files, ...[...syms].map((s) => g.symbols.get(s)!.fileId)])], changedSymbols: [...syms], deleted, renamed, skipped, notes, result };
}

export function prMarkdown(g: ProjectGraph, p: PrImpact): string {
  const names = p.changedSymbols.slice(0, 15).map((s) => `\`${g.symbols.get(s)!.qname}\``);
  const extra = [`**Scope:** ${p.diff.baseLabel}`, `**Changed:** ${p.changedFiles.length} source file${p.changedFiles.length === 1 ? '' : 's'}${p.changedSymbols.length ? `, ${p.changedSymbols.length} function${p.changedSymbols.length === 1 ? '' : 's'}` : ''}`];
  if (names.length) extra.push(`**Functions touched:** ${names.join(', ')}${p.changedSymbols.length > 15 ? ', …' : ''}`);
  if (p.deleted.length) extra.push(`**Deleted:** ${p.deleted.slice(0, 10).map((d) => `\`${d}\``).join(', ')}`);
  if (p.notes.length) extra.push('', ...p.notes.map((n) => `> ${n}`));
  return impactMarkdown(g, p.result, 'PR impact', extra);
}
