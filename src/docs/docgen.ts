import * as fs from 'fs';
import * as path from 'path';
import { FileNode, ModuleInfo, ProjectGraph } from '../core/types';
import { LlmBackend, LlmError } from '../llm/client';
import { redact } from '../core/redact';
import { outline } from '../core/context';

export interface DocsOptions {
  outDir: string; backend?: LlmBackend; maxAiFiles: number; cache: Record<string, string>;
  readFile: (rel: string) => string | undefined; onProgress?: (msg: string, pct: number) => void; signal?: AbortSignal;
  /** extra pages (e.g. onboarding tour, health report) written next to the README and linked from it */
  extras?: { file: string; title: string; text: string }[];
}
export interface DocsResult { written: string[]; aiUsed: boolean; notes: string[] }

const cell = (s: string, n = 160) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim().slice(0, n);
const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'root';
const firstSentence = (s: string) => (s.match(/^.{10,200}?[.!?](\s|$)/)?.[0] ?? s).trim().slice(0, 200);
const clean = (s: string, max: number) => s.replace(/```[a-z]*\n?|```/g, '').replace(/^\s*(summary|overview|description)\s*:\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, max);

async function aiSummaries(g: ProjectGraph, o: DocsOptions, notes: string[]): Promise<boolean> {
  const be = o.backend; if (!be) return false;
  for (const f of g.files.values()) if (!f.summary && o.cache[f.hash]) f.summary = o.cache[f.hash];
  // maxAiFiles = how many of the most central files should HAVE a summary; cached ones count, so re-runs only pay for what is missing
  const cands = [...g.files.values()].filter((f) => f.symbols.length > 0 || f.loc >= 20).sort((a, b) => b.rank - a.rank).slice(0, o.maxAiFiles).filter((f) => !f.summary);
  const batches: FileNode[][] = []; let cur: FileNode[] = [];
  for (const f of cands) { cur.push(f); if (cur.length >= 4) { batches.push(cur); cur = []; } }
  if (cur.length) batches.push(cur);
  let stopped = false; let done = 0;
  const fatal = (e: unknown) => { const err = e instanceof LlmError ? e : new LlmError(String(e), 'network'); if (err.kind === 'aborted') throw err; notes.push(err.message); return ['quota', 'auth', 'model', 'config'].includes(err.kind); };

  for (const batch of batches) {
    if (stopped) break;
    const body = batch.map((f) => {
      const src = (o.readFile(f.id) ?? '').split('\n').filter((l) => !/^\s*(import |from .* import|require\(|#include|using |use |package )/.test(l)).join('\n').slice(0, 900);
      return `### ${f.id}\n${f.headerDoc ? 'Header comment: ' + f.headerDoc.slice(0, 160) + '\n' : ''}Symbols:\n${outline(f, 10)}\nCode start:\n${redact(src)}`;
    }).join('\n\n');
    o.onProgress?.(`Summarizing files (${done}/${cands.length})…`, 10 + Math.round((done / Math.max(1, cands.length)) * 55));
    try {
      const out = await be.chat({
        signal: o.signal, maxTokens: 450, temperature: 0.1, onStatus: (s) => o.onProgress?.(s, 10 + Math.round((done / Math.max(1, cands.length)) * 55)),
        messages: [
          { role: 'system', content: 'You write precise one-sentence summaries of source files for developer documentation. Use only the provided information. Never invent behaviour.' },
          { role: 'user', content: `For each file below write ONE sentence (max 25 words) saying what it is responsible for. Output exactly this format and nothing else:\n### <path>\n<sentence>\n\n${body}` },
        ],
      });
      const parts = out.split(/^###\s*/m).slice(1);
      for (const p of parts) {
        const nl = p.indexOf('\n'); if (nl < 0) continue;
        const pth = p.slice(0, nl).trim().replace(/[`*]/g, ''); const sum = clean(p.slice(nl + 1), 220);
        const f = batch.find((x) => x.id === pth || x.id.endsWith('/' + pth) || pth.endsWith(x.id));
        if (f && sum.length > 8) { f.summary = sum; o.cache[f.hash] = sum; }
      }
    } catch (e) { if (fatal(e)) stopped = true; }
    done += batch.length;
  }
  if (stopped) return [...g.files.values()].some((f) => f.summary);

  // module summaries
  const mods = g.modules.filter((m) => m.files.length > 0); let mi = 0;
  for (const m of mods) {
    mi++; const fs_ = m.files.map((id) => g.files.get(id)!).sort((a, b) => b.rank - a.rank);
    if (fs_.length === 1 && fs_[0].summary) { m.summary = fs_[0].summary; continue; }
    const lines = fs_.slice(0, 10).map((f) => `- ${f.id}: ${f.summary ?? (f.headerDoc || 'symbols: ' + f.symbols.slice(0, 5).map((s) => s.name).join(', '))}`).join('\n');
    o.onProgress?.(`Summarizing modules (${mi}/${mods.length})…`, 66 + Math.round((mi / mods.length) * 20));
    try {
      const out = await be.chat({ signal: o.signal, maxTokens: 160, temperature: 0.1, messages: [
        { role: 'system', content: 'You write concise developer documentation. Use only the provided information.' },
        { role: 'user', content: `Module "${m.id}" contains these files:\n${lines}\n\nIn at most 2 sentences, describe the module's purpose and responsibilities. Output only the sentences.` }] });
      m.summary = clean(out, 320);
    } catch (e) { if (fatal(e)) return true; }
  }
  // overview
  try {
    o.onProgress?.('Writing project overview…', 90);
    const out = await be.chat({ signal: o.signal, maxTokens: 260, temperature: 0.1, messages: [
      { role: 'system', content: 'You write concise developer documentation. Use only the provided information. Never invent features.' },
      { role: 'user', content: `Project "${g.name}". README excerpt:\n${redact(g.readme.slice(0, 1500)) || '(none)'}\n\nModules:\n${g.modules.slice(0, 12).map((m) => `- ${m.id}: ${m.summary ?? m.files.length + ' files'}`).join('\n')}\n\nWrite a 3-5 sentence overview: what the project is, how it is organised, and where a new developer should start. Output only the paragraph.` }] });
    notes.push('overview:' + clean(out, 900));
  } catch (e) { fatal(e); }
  return true;
}

const mdLink = (fromDir: string, root: string, outDirInRoot: boolean, id: string, label?: string) =>
  outDirInRoot ? `[${label ?? id}](${path.relative(fromDir, path.join(root, id)).split(path.sep).join('/')})` : `\`${label ?? id}\``;

function moduleMermaid(g: ProjectGraph, max = 22): string {
  const mods = g.modules.slice().sort((a, b) => b.files.length - a.files.length).slice(0, max); const idx = new Map(mods.map((m, i) => [m.id, i]));
  const agg = new Map<string, number>();
  for (const e of g.fileEdges) {
    if (e.type !== 'imports') continue; const a = g.files.get(e.s)!.module, b = g.files.get(e.t)!.module;
    if (a === b || !idx.has(a) || !idx.has(b)) continue; agg.set(`${a}\u0000${b}`, (agg.get(`${a}\u0000${b}`) ?? 0) + 1);
  }
  const lines = ['```mermaid', 'graph LR', ...mods.map((m, i) => `  m${i}["${m.id.replace(/"/g, "'")} (${m.files.length})"]`)];
  for (const [k, n] of [...agg].sort((a, b) => b[1] - a[1]).slice(0, 60)) { const [a, b] = k.split('\u0000'); lines.push(`  m${idx.get(a)} -->|${n}| m${idx.get(b)}`); }
  return lines.concat('```').join('\n');
}
function fileMermaid(g: ProjectGraph, m: ModuleInfo, max = 25): string {
  const fs_ = m.files.map((id) => g.files.get(id)!).sort((a, b) => b.rank - a.rank).slice(0, max); const idx = new Map(fs_.map((f, i) => [f.id, i]));
  const lines = ['```mermaid', 'graph LR', ...fs_.map((f, i) => `  f${i}["${f.id.split('/').pop()!.replace(/"/g, "'")}"]`)];
  for (const f of fs_) for (const t of f.imports) if (idx.has(t)) lines.push(`  f${idx.get(f.id)} --> f${idx.get(t)}`);
  return lines.length > fs_.length + 2 ? lines.concat('```').join('\n') : '';
}

const DOCS_MARKER = '<!-- codemap-ai:generated -->';

function isCodeMapGeneratedDoc(text: string): boolean {
  return text.includes(DOCS_MARKER)
    || text.includes('Generated with [CodeMap AI]')
    || /^# .+ - codebase guide$/m.test(text)
    || /^# .+ — codebase guide$/m.test(text);
}

export async function generateDocs(g: ProjectGraph, o: DocsOptions): Promise<DocsResult> {
  const notes: string[] = []; let aiUsed = false;
  if (o.backend) { try { aiUsed = await aiSummaries(g, o, notes); } catch (e) { if (e instanceof LlmError && e.kind === 'aborted') throw e; notes.push(String(e)); } }
  const overview = notes.find((n) => n.startsWith('overview:'))?.slice(9);
  const out = path.resolve(o.outDir); const root = path.resolve(g.root);
  const inRoot = !path.relative(root, out).startsWith('..') && !path.isAbsolute(path.relative(root, out));
  const written: string[] = [];
  const write = async (rel: string, text: string) => {
    const p = path.join(out, rel);
    await fs.promises.mkdir(path.dirname(p), { recursive: true });
    const body = text.startsWith(DOCS_MARKER) ? text : `${DOCS_MARKER}\n${text}`;
    if (path.basename(p).toLowerCase() === 'readme.md') {
      try {
        const existing = await fs.promises.readFile(p, 'utf8');
        if (existing && !isCodeMapGeneratedDoc(existing)) {
          throw new Error(`Refusing to overwrite existing README.md in ${out} because it was not created by CodeMap.`);
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    await fs.promises.writeFile(p, body, 'utf8');
    written.push(p);
  };
  o.onProgress?.('Writing documentation…', 94);
  const totalLoc = [...g.files.values()].reduce((s, f) => s + f.loc, 0);
  const langs = Object.entries(g.langs).sort((a, b) => b[1] - a[1]);
  const deps = [...g.external.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);
  const central = [...g.files.values()].sort((a, b) => b.rank - a.rank).slice(0, 10);
  const L = (id: string, dir = out) => mdLink(dir, root, inRoot, id);

  const pkgDesc = g.manifests['package.json']?.match(/"description"\s*:\s*"([^"]+)"/)?.[1];
  const readmeIntro = g.readme.replace(/^#.*\n+/, '').split(/\n\s*\n/).find((p) => p.trim().length > 40 && !/^[!\[<]/.test(p.trim()))?.trim().slice(0, 600);
  const readme = [
    `# ${g.name} — codebase guide`, '',
    `> Generated by CodeMap on ${new Date().toISOString().slice(0, 10)} · ${g.files.size} source files · ${totalLoc.toLocaleString()} lines · ${aiUsed ? 'with AI-written summaries' : 'structure-only (no AI)'}`, '',
    '## Overview', '', overview ?? pkgDesc ?? readmeIntro ?? '_No description found. Re-run documentation with AI enabled to get a written overview._', '',
    '## Languages and tech', '', '| Language | Files |', '|---|---|', ...langs.map(([l, n]) => `| ${l} | ${n} |`), '',
    deps.length ? `**External dependencies seen in imports:** ${deps.map(([d, n]) => `\`${d}\` (${n})`).join(', ')}` : '', '',
    Object.keys(g.manifests).length ? `**Project manifests:** ${Object.keys(g.manifests).map((m) => `\`${m}\``).join(', ')}` : '', '',
    '## Architecture', '', 'Each box is a module (a directory group); arrows show how many file-level imports go from one module to another.', '', moduleMermaid(g), '',
    ...(o.extras?.length ? ['## Guides', '', ...o.extras.map((x) => `- [${x.title}](${x.file})`), ''] : []),
    '## Modules', '', '| Module | Files | Lines | Purpose |', '|---|---|---|---|',
    ...g.modules.slice().sort((a, b) => b.rank - a.rank).map((m) => `| [${cell(m.id)}](modules/${slug(m.id)}.md) | ${m.files.length} | ${m.loc.toLocaleString()} | ${cell(m.summary ?? m.files.slice(0, 3).map((f) => f.split('/').pop()).join(', '), 200)} |`), '',
    '## Entry points', '', ...(g.entryPoints.length ? g.entryPoints.map((id) => `- ${L(id)}${g.files.get(id)!.summary ? ' — ' + g.files.get(id)!.summary : ''}`) : ['_None detected._']), '',
    '## Most central files', '', 'Ranked by PageRank over the import and call graph: the files everything else depends on. Read these first.', '',
    '| File | Imported by | Imports | Summary |', '|---|---|---|---|',
    ...central.map((f) => `| ${L(f.id)} | ${f.importedBy.length} | ${f.imports.length} | ${cell(f.summary ?? f.headerDoc ?? '', 140)} |`), '',
  ].join('\n');
  await write('README.md', readme);
  for (const x of o.extras ?? []) await write(x.file, x.text);

  for (const m of g.modules) {
    const fs_ = m.files.map((id) => g.files.get(id)!).sort((a, b) => b.rank - a.rank); const dir = path.join(out, 'modules');
    const dependsOn = new Map<string, number>(); const usedBy = new Map<string, number>();
    for (const f of fs_) {
      for (const t of f.imports) { const tm = g.files.get(t)!.module; if (tm !== m.id) dependsOn.set(tm, (dependsOn.get(tm) ?? 0) + 1); }
      for (const s of f.importedBy) { const sm = g.files.get(s)!.module; if (sm !== m.id) usedBy.set(sm, (usedBy.get(sm) ?? 0) + 1); }
    }
    const modLinks = (mp: Map<string, number>) => [...mp].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id, n]) => `[${id}](${slug(id)}.md) (${n})`).join(', ') || '_none_';
    const api = fs_.flatMap((f) => f.symbols.filter((s) => s.exported && s.kind !== 'method').map((s) => ({ f, s }))).slice(0, 40);
    const body = [
      `# Module \`${m.id}\``, '', m.summary ?? '', '',
      `${fs_.length} files · ${m.loc.toLocaleString()} lines · [← back to overview](../README.md)`, '',
      `**Depends on:** ${modLinks(dependsOn)}`, '', `**Used by:** ${modLinks(usedBy)}`, '',
      fileMermaid(g, m), '',
      '## Files', '', '| File | Lines | Key symbols | Summary |', '|---|---|---|---|',
      ...fs_.map((f) => `| ${L(f.id, dir)} | ${f.loc} | ${cell(f.symbols.filter((s) => s.exported || ['class', 'interface', 'struct', 'trait'].includes(s.kind)).slice(0, 6).map((s) => '`' + s.name + '`').join(', '), 120)} | ${cell(f.summary ?? f.headerDoc ?? '', 160)} |`), '',
      api.length ? '## Public API' : '', api.length ? '' : '', ...(api.length ? ['| Symbol | Kind | Location | Description |', '|---|---|---|---|', ...api.map(({ f, s }) => `| \`${cell(s.qname, 60)}\` | ${s.kind} | ${L(f.id, dir).replace(/^\[.*?\]/, `[${cell(f.id.split('/').pop()!, 40)}:${s.line}]`)} | ${cell(firstSentence(s.doc), 140)} |`)] : []), '',
    ].join('\n');
    await write(`modules/${slug(m.id)}.md`, body);
  }
  o.onProgress?.('Done', 100);
  return { written, aiUsed, notes: notes.filter((n) => !n.startsWith('overview:')) };
}
