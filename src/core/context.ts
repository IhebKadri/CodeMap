import { FileNode, ProjectGraph, SymNode } from './types';
import { Hits } from './search';
import { redact } from './redact';

export interface Source {
  n: number; kind: 'symbol' | 'file' | 'overview'; label: string; fileId?: string; symId?: string; line?: number; text: string;
}
export interface Built { sources: Source[]; prompt: string }
const CHARS_PER_TOKEN = 3.4;
const TYPE_KINDS = new Set(['class', 'interface', 'struct', 'trait', 'enum', 'module']);
const fence = (s: string) => s.replace(/```/g, '``\u200b`');
const first = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function outline(f: FileNode, maxLines = 14): string {
  const lines = f.symbols.filter((s) => s.exported || TYPE_KINDS.has(s.kind)).slice(0, maxLines).map((s) => `  ${s.line}: ${first(s.signature, 130)}`);
  return lines.length ? lines.join('\n') : '  (no top-level symbols)';
}

function codeOf(s: SymNode, readFile: (rel: string) => string | undefined, maxLines: number): string {
  const src = readFile(s.fileId); if (!src) return s.signature;
  const lines = src.split('\n'); const body = lines.slice(s.line - 1, s.endLine);
  const out = body.length > maxLines ? [...body.slice(0, maxLines - 6), `// … ${body.length - maxLines + 3} more lines omitted …`, ...body.slice(-3)] : body;
  return out.map((l) => (l.length > 220 ? l.slice(0, 220) + '…' : l)).join('\n');
}

function classOutline(g: ProjectGraph, s: SymNode): string {
  const members = g.files.get(s.fileId)!.symbols.filter((m) => m.qname.startsWith(s.qname + '.') && m.line >= s.line && m.endLine <= s.endLine).slice(0, 24);
  return `${s.signature}\n` + members.map((m) => `  ${m.line}: ${first(m.signature, 120)}`).join('\n');
}

export function buildContext(g: ProjectGraph, hits: Hits, readFile: (rel: string) => string | undefined, budgetTokens: number, doRedact = true): Built {
  let budget = Math.floor(budgetTokens * CHARS_PER_TOKEN);
  const sources: Source[] = []; const symSource = new Map<string, number>(); const fileSeen = new Set<string>();
  const push = (s: Omit<Source, 'n'>): boolean => {
    let text = doRedact ? redact(s.text) : s.text;
    const head = `[${sources.length + 1}] ${s.label}\n`;
    if (head.length + text.length + 12 > budget) {
      if (sources.length > 0 && budget < 600) return false;
      text = text.slice(0, Math.max(300, budget - head.length - 40)) + '\n… (truncated)';
      if (budget < 400) return false;
    }
    budget -= head.length + text.length + 12; sources.push({ ...s, text, n: sources.length + 1 }); return true;
  };

  if (hits.broad) {
    const langs = Object.entries(g.langs).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} (${n})`).join(', ');
    const mods = g.modules.slice(0, 12).map((m) => `${m.id}: ${m.files.length} files${m.summary ? ' — ' + first(m.summary, 140) : ''}`).join('\n  ');
    const deps = [...g.external.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k]) => k).join(', ');
    const pkgDesc = g.manifests['package.json']?.match(/"description"\s*:\s*"([^"]+)"/)?.[1];
    const text = `Project: ${g.name}${pkgDesc ? ' — ' + pkgDesc : ''}\nLanguages: ${langs}\nModules:\n  ${mods}\nEntry points: ${g.entryPoints.join(', ') || 'n/a'}\nMain dependencies: ${deps || 'n/a'}\n` +
      (g.readme ? `README excerpt:\n${first(g.readme.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\n{3,}/g, '\n\n'), 1300)}` : '');
    push({ kind: 'overview', label: 'Project overview', text });
    const ranked = (hits.files.length ? hits.files.map((x) => g.files.get(x.id)!) : [...g.files.values()].sort((a, b) => b.rank - a.rank).slice(0, 8)).filter(Boolean);
    for (const f of ranked) {
      if (sources.length >= 9) break;
      if (!push({ kind: 'file', label: `${f.id} — file overview (${f.lang}, ${f.loc} lines, imported by ${f.importedBy.length})`, fileId: f.id, text: `${f.summary ? 'Summary: ' + f.summary + '\n' : ''}${f.headerDoc ? 'Header: ' + first(f.headerDoc, 200) + '\n' : ''}Symbols:\n${outline(f)}` })) break;
      fileSeen.add(f.id);
    }
  } else {
    for (const h of hits.symbols) {
      if (sources.length >= 10) break;
      const s = g.symbols.get(h.id); if (!s) continue;
      const f = g.files.get(s.fileId)!;
      const body = TYPE_KINDS.has(s.kind) ? classOutline(g, s) : codeOf(s, readFile, budget < 2500 ? 28 : 55);
      const ok = push({
        kind: 'symbol', fileId: s.fileId, symId: s.id, line: s.line,
        label: `${s.fileId}:${s.line} — ${s.kind} ${s.qname}${f.summary ? `  (file: ${first(f.summary, 100)})` : ''}`,
        text: `${s.doc ? `// doc: ${first(s.doc, 200)}\n` : ''}${body}`,
      });
      if (!ok) break; symSource.set(s.id, sources.length); fileSeen.add(s.fileId);
    }
    for (const h of hits.files) {
      if (sources.length >= 12 || fileSeen.has(h.id)) continue;
      const f = g.files.get(h.id); if (!f || (sources.length >= 4 && h.score < 0.4)) continue;
      if (!push({ kind: 'file', label: `${f.id} — file overview (${f.lang}, ${f.loc} lines)`, fileId: f.id, text: `${f.summary ? 'Summary: ' + f.summary + '\n' : ''}${f.headerDoc ? 'Header: ' + first(f.headerDoc, 200) + '\n' : ''}Imports: ${f.imports.slice(0, 8).join(', ') || 'none'}\nSymbols:\n${outline(f)}` })) break;
      fileSeen.add(f.id);
    }
  }

  // graph facts expressed in terms of the numbered sources (cheap, exact, and very helpful to small models)
  const facts: string[] = [];
  for (const s of sources) {
    if (!s.symId) continue;
    const parts: string[] = [];
    const ref = (id: string) => { const n = symSource.get(id); return n ? `[${n}]` : `${g.symbols.get(id)!.qname} (${g.symbols.get(id)!.fileId})`; };
    const out = (g.symOut.get(s.symId) ?? []).filter((e) => e.type === 'calls').sort((a, b) => Number(symSource.has(b.t)) - Number(symSource.has(a.t))).slice(0, 5);
    const inn = (g.symIn.get(s.symId) ?? []).filter((e) => e.type === 'calls').sort((a, b) => Number(symSource.has(b.s)) - Number(symSource.has(a.s))).slice(0, 5);
    const ext = (g.symOut.get(s.symId) ?? []).filter((e) => e.type === 'extends').slice(0, 2);
    if (out.length) parts.push('calls ' + out.map((e) => ref(e.t)).join(', '));
    if (inn.length) parts.push('called by ' + inn.map((e) => ref(e.s)).join(', '));
    if (ext.length) parts.push('extends ' + ext.map((e) => ref(e.t)).join(', '));
    if (parts.length) facts.push(`[${s.n}] ${parts.join('; ')}`);
  }
  const srcText = sources.map((s) => `[${s.n}] ${s.label}\n\`\`\`\n${fence(s.text)}\n\`\`\``).join('\n\n');
  return { sources, prompt: `SOURCES (retrieved from the codebase):\n\n${srcText}${facts.length ? `\n\nRELATIONS (from static analysis of the call graph):\n${facts.join('\n')}` : ''}` };
}
