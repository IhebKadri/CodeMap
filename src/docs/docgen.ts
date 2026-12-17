import * as fs from 'fs';
import * as path from 'path';
import { FileNode, ModuleInfo, ProjectGraph, SymNode } from '../core/types';
import { LlmBackend, LlmError } from '../llm/client';
import { redact } from '../core/redact';
import { outline } from '../core/context';

export interface DocsOptions {
  outDir: string;
  backend?: LlmBackend;
  maxAiFiles: number;
  cache: Record<string, string>;
  readFile: (rel: string) => string | undefined;
  onProgress?: (msg: string, pct: number) => void;
  signal?: AbortSignal;
  /** Extra pages (e.g. onboarding tour, health report) written next to README and linked from it. */
  extras?: { file: string; title: string; text: string }[];
}

export interface DocsResult { written: string[]; aiUsed: boolean; notes: string[] }

const DOCS_MARKER = '<!-- codemap-ai:generated -->';

const cell = (s: string, n = 160) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim().slice(0, n);
const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'root';
const firstSentence = (s: string) => (s.match(/^.{10,260}?[.!?](\s|$)/)?.[0] ?? s).trim().slice(0, 260);
const clean = (s: string, max: number) => s.replace(/```[a-z]*\n?|```/g, '').replace(/^\s*(summary|overview|description)\s*:\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, max);
const code = (s: string) => `\`${cell(s, 120).replace(/`/g, '')}\``;
const pct = (n: number) => `${Math.round(n * 100)}%`;

function isCodeMapGeneratedDoc(text: string): boolean {
  return text.includes(DOCS_MARKER)
    || text.includes('Generated with [CodeMap AI]')
    || /^# .+ - codebase guide$/m.test(text)
    || /^# .+ - codebase guide$/m.test(text);
}

function mdLink(fromDir: string, root: string, outDirInRoot: boolean, id: string, label?: string) {
  return outDirInRoot
    ? `[${label ?? id}](${path.relative(fromDir, path.join(root, id)).split(path.sep).join('/')})`
    : `\`${label ?? id}\``;
}

function moduleMermaid(g: ProjectGraph, max = 24): string {
  const mods = g.modules.slice().sort((a, b) => b.rank - a.rank || b.files.length - a.files.length).slice(0, max);
  const idx = new Map(mods.map((m, i) => [m.id, i]));
  const agg = new Map<string, number>();
  for (const e of g.fileEdges) {
    if (e.type !== 'imports') continue;
    const a = g.files.get(e.s)?.module;
    const b = g.files.get(e.t)?.module;
    if (!a || !b || a === b || !idx.has(a) || !idx.has(b)) continue;
    agg.set(`${a}\u0000${b}`, (agg.get(`${a}\u0000${b}`) ?? 0) + 1);
  }
  const lines = ['```mermaid', 'graph LR', ...mods.map((m, i) => `  m${i}["${m.id.replace(/"/g, "'")} (${m.files.length})"]`)];
  for (const [k, n] of [...agg].sort((a, b) => b[1] - a[1]).slice(0, 80)) {
    const [a, b] = k.split('\u0000');
    lines.push(`  m${idx.get(a)} -->|${n}| m${idx.get(b)}`);
  }
  return lines.concat('```').join('\n');
}

function fileMermaid(g: ProjectGraph, m: ModuleInfo, max = 28): string {
  const files = m.files.map((id) => g.files.get(id)!).sort((a, b) => b.rank - a.rank).slice(0, max);
  const idx = new Map(files.map((f, i) => [f.id, i]));
  const lines = ['```mermaid', 'graph LR', ...files.map((f, i) => `  f${i}["${f.id.split('/').pop()!.replace(/"/g, "'")}"]`)];
  for (const f of files) for (const t of f.imports) if (idx.has(t)) lines.push(`  f${idx.get(f.id)} --> f${idx.get(t)}`);
  return lines.length > files.length + 2 ? lines.concat('```').join('\n') : '';
}

function fileRole(f: FileNode, g: ProjectGraph): string[] {
  const roles: string[] = [];
  if (g.entryPoints.includes(f.id)) roles.push('entry point');
  if (/(^|\/)(__tests__|tests?|spec)\/|\.test\.|\.spec\./i.test(f.id)) roles.push('test');
  if (f.importedBy.length >= 8) roles.push('hub');
  if (f.imports.length >= 10) roles.push('orchestrator');
  if (f.importedBy.length === 0 && !g.entryPoints.includes(f.id)) roles.push('leaf');
  if (f.symbols.some((s) => s.exported)) roles.push('exports API');
  return roles;
}

function symSignature(s: SymNode): string {
  const sig = s.signature?.trim();
  if (sig) return sig.length > 140 ? sig.slice(0, 137) + '...' : sig;
  return `${s.kind} ${s.qname}`;
}

function extractReadmeSummary(readme: string): string {
  const cleaned = readme
    .replace(/^#.*\n+/, '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .find((p) => p.length > 40 && !/^[!\[<|#`-]/.test(p));
  return cleaned?.slice(0, 900) ?? '';
}

function detectCommands(manifests: Record<string, string>): string[] {
  const cmds: string[] = [];
  const pkg = manifests['package.json'];
  if (pkg) {
    try {
      const j = JSON.parse(pkg);
      const scripts = j?.scripts ?? {};
      for (const name of ['dev', 'start', 'build', 'test', 'lint', 'typecheck', 'check']) {
        if (typeof scripts[name] === 'string') cmds.push(`npm run ${name}`.replace('run start', 'start').replace('run test', 'test'));
      }
    } catch { /* ignore */ }
  }
  if (manifests['pyproject.toml'] || manifests['requirements.txt']) cmds.push('python -m pip install -r requirements.txt (if applicable)');
  if (manifests['go.mod']) cmds.push('go test ./...');
  if (manifests['Cargo.toml']) cmds.push('cargo test');
  return [...new Set(cmds)].slice(0, 8);
}

function depsFromManifests(manifests: Record<string, string>): string[] {
  const out: string[] = [];
  const pkg = manifests['package.json'];
  if (pkg) {
    try {
      const j = JSON.parse(pkg);
      for (const key of ['dependencies', 'devDependencies']) {
        for (const [name, ver] of Object.entries<string>(j?.[key] ?? {}).slice(0, 40)) out.push(`${name}@${ver}`);
      }
    } catch { /* ignore */ }
  }
  return out.slice(0, 40);
}

function riskNotes(g: ProjectGraph): string[] {
  const notes: string[] = [];
  const hubs = [...g.files.values()].filter((f) => f.importedBy.length >= 10).sort((a, b) => b.importedBy.length - a.importedBy.length).slice(0, 5);
  if (hubs.length) notes.push(`High-impact hubs: ${hubs.map((f) => `\`${f.id}\` (${f.importedBy.length} dependents)`).join(', ')}.`);
  const large = [...g.files.values()].filter((f) => f.loc >= 500).sort((a, b) => b.loc - a.loc).slice(0, 5);
  if (large.length) notes.push(`Large files to review carefully: ${large.map((f) => `\`${f.id}\` (${f.loc} LOC)`).join(', ')}.`);
  const untestedCandidates = [...g.files.values()].filter((f) => !/(^|\/)(__tests__|tests?|spec)\/|\.test\.|\.spec\./i.test(f.id) && f.rank > 0.2).slice(0, 5);
  if (untestedCandidates.length) notes.push(`Important files to prioritize for tests: ${untestedCandidates.map((f) => `\`${f.id}\``).join(', ')}.`);
  if (!notes.length) notes.push('No major structural risks were detected by quick heuristics.');
  return notes;
}

async function aiSummaries(g: ProjectGraph, o: DocsOptions, notes: string[]): Promise<boolean> {
  const be = o.backend;
  if (!be) return false;

  for (const f of g.files.values()) if (!f.summary && o.cache[f.hash]) f.summary = o.cache[f.hash];

  const cands = [...g.files.values()]
    .filter((f) => f.symbols.length > 0 || f.loc >= 20)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, o.maxAiFiles)
    .filter((f) => !f.summary);

  const batches: FileNode[][] = [];
  for (let i = 0; i < cands.length; i += 4) batches.push(cands.slice(i, i + 4));

  let stopped = false;
  let done = 0;
  const fatal = (e: unknown) => {
    const err = e instanceof LlmError ? e : new LlmError(String(e), 'network');
    if (err.kind === 'aborted') throw err;
    notes.push(err.message);
    return ['quota', 'auth', 'model', 'config'].includes(err.kind);
  };

  for (const batch of batches) {
    if (stopped) break;
    const body = batch.map((f) => {
      const src = (o.readFile(f.id) ?? '')
        .split('\n')
        .filter((l) => !/^\s*(import |from .* import|require\(|#include|using |use |package )/.test(l))
        .join('\n')
        .slice(0, 1200);
      return `### ${f.id}\nRole hints: ${fileRole(f, g).join(', ') || 'source file'}\n${f.headerDoc ? `Header comment: ${f.headerDoc.slice(0, 180)}\n` : ''}Symbols:\n${outline(f, 12)}\nCode excerpt:\n${redact(src)}`;
    }).join('\n\n');

    o.onProgress?.(`Summarizing files (${done}/${cands.length})...`, 10 + Math.round((done / Math.max(1, cands.length)) * 55));
    try {
      const out = await be.chat({
        signal: o.signal,
        maxTokens: 700,
        temperature: 0.1,
        onStatus: (s) => o.onProgress?.(s, 10 + Math.round((done / Math.max(1, cands.length)) * 55)),
        messages: [
          { role: 'system', content: 'You are a senior software engineer writing production-grade codebase documentation. Use only provided evidence. Be specific and factual. Never invent behavior, infrastructure, or features.' },
          { role: 'user', content: `For each file, write 1-2 sentences (max 45 words total) explaining: primary responsibility, key inputs/outputs or collaborators (if visible), and why it matters. Output exactly:\n### <path>\n<summary>\n\n${body}` },
        ],
      });
      const parts = out.split(/^###\s*/m).slice(1);
      for (const p of parts) {
        const nl = p.indexOf('\n');
        if (nl < 0) continue;
        const pth = p.slice(0, nl).trim().replace(/[`*]/g, '');
        const sum = clean(p.slice(nl + 1), 320);
        const f = batch.find((x) => x.id === pth || x.id.endsWith('/' + pth) || pth.endsWith(x.id));
        if (f && sum.length > 12) { f.summary = sum; o.cache[f.hash] = sum; }
      }
    } catch (e) {
      if (fatal(e)) stopped = true;
    }
    done += batch.length;
  }

  if (stopped) return [...g.files.values()].some((f) => f.summary);

  const mods = g.modules.filter((m) => m.files.length > 0);
  let mi = 0;
  for (const m of mods) {
    mi++;
    const files = m.files.map((id) => g.files.get(id)!).sort((a, b) => b.rank - a.rank);
    if (files.length === 1 && files[0].summary) { m.summary = files[0].summary; continue; }
    const lines = files.slice(0, 12).map((f) => `- ${f.id}: ${f.summary ?? (f.headerDoc || 'symbols: ' + f.symbols.slice(0, 6).map((s) => s.name).join(', '))}`).join('\n');
    o.onProgress?.(`Summarizing modules (${mi}/${mods.length})...`, 66 + Math.round((mi / mods.length) * 20));
    try {
      const out = await be.chat({
        signal: o.signal,
        maxTokens: 220,
        temperature: 0.1,
        messages: [
          { role: 'system', content: 'You write precise developer documentation. Use only provided evidence.' },
          { role: 'user', content: `Module "${m.id}" contains these files:\n${lines}\n\nWrite 2-3 sentences describing the module's responsibility, what depends on it / what it depends on conceptually (only if evident), and the main files a developer should read first. Output only the paragraph.` },
        ],
      });
      m.summary = clean(out, 500);
    } catch (e) {
      if (fatal(e)) return true;
    }
  }

  try {
    o.onProgress?.('Writing project overview...', 90);
    const out = await be.chat({
      signal: o.signal,
      maxTokens: 420,
      temperature: 0.1,
      messages: [
        { role: 'system', content: 'You write senior-level technical documentation. Use only the provided evidence. No marketing fluff, no invented features.' },
        { role: 'user', content: `Project "${g.name}".
README excerpt:
${redact(g.readme.slice(0, 2200)) || '(none)'}

Manifests:
${Object.keys(g.manifests).slice(0, 10).map((m) => `- ${m}`).join('\n') || '(none)'}

Modules:
${g.modules.slice(0, 16).map((m) => `- ${m.id}: ${m.summary ?? `${m.files.length} files`}`).join('\n')}

Entry points:
${g.entryPoints.slice(0, 8).map((id) => `- ${id}`).join('\n') || '(none detected)'}

Write a professional technical overview (4-7 sentences) covering: what the project is, primary capabilities visible from code/manifests, architecture style, and where a new contributor should start. Output only the paragraph.` },
      ],
    });
    notes.push('overview:' + clean(out, 1400));
  } catch (e) {
    fatal(e);
  }

  return true;
}


export async function generateDocs(g: ProjectGraph, o: DocsOptions): Promise<DocsResult> {
  const notes: string[] = [];
  let aiUsed = false;
  if (o.backend) {
    try { aiUsed = await aiSummaries(g, o, notes); }
    catch (e) { if (e instanceof LlmError && e.kind === 'aborted') throw e; notes.push(String(e)); }
  }

  const overview = notes.find((n) => n.startsWith('overview:'))?.slice(9);
  const out = path.resolve(o.outDir);
  const root = path.resolve(g.root);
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

  o.onProgress?.('Writing documentation...', 94);

  const files = [...g.files.values()];
  const totalLoc = files.reduce((s, f) => s + f.loc, 0);
  const langs = Object.entries(g.langs).sort((a, b) => b[1] - a[1]);
  const deps = [...g.external.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
  const central = files.slice().sort((a, b) => b.rank - a.rank).slice(0, 15);
  const entryFiles = g.entryPoints.map((id) => g.files.get(id)).filter(Boolean) as FileNode[];
  const testFiles = files.filter((f) => /(^|\/)(__tests__|tests?|spec)\/|\.test\.|\.spec\./i.test(f.id));
  const L = (id: string, dir = out) => mdLink(dir, root, inRoot, id);
  const modLink = (id: string) => `modules/${slug(id)}.md`;
  const pkgDesc = g.manifests['package.json']?.match(/"description"\s*:\s*"([^"]+)"/)?.[1];
  const readmeIntro = extractReadmeSummary(g.readme);
  const commands = detectCommands(g.manifests);
  const manifestDeps = depsFromManifests(g.manifests);
  const risks = riskNotes(g);
  const modulesSorted = g.modules.slice().sort((a, b) => b.rank - a.rank || b.files.length - a.files.length);

  const configFiles = files.filter((f) => /(^|\/)(\.?env.*|.*config.*|.*\.ya?ml|.*\.toml|Dockerfile|docker-compose.*|tsconfig.*\.json|package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/i.test(f.id)).slice(0, 20);
  const topDirs = [...new Set(files.map((f) => (f.id.includes('/') ? f.id.split('/')[0] : '(root)')))].slice(0, 25);
  const entryDetails = entryFiles.slice(0, 8).map((f) => {
    const outDeps = f.imports.slice(0, 8).map((id) => code(id)).join(', ') || 'none detected';
    const inDeps = f.importedBy.slice(0, 8).map((id) => code(id)).join(', ') || 'none detected';
    const symNames = f.symbols.slice(0, 10).map((s) => code(s.name)).join(', ') || 'none detected';
    return `### \`${f.id}\`\n\n- **Role:** ${fileRole(f, g).join(', ') || 'source file'}\n- **Summary:** ${cell(f.summary ?? f.headerDoc ?? 'No summary available.', 280)}\n- **Local imports:** ${outDeps}\n- **Imported by:** ${inDeps}\n- **Key symbols:** ${symNames}`;
  });

  const readme = [
    `# ${g.name} - Codebase Documentation`,
    '',
    `> Generated on ${new Date().toISOString().slice(0, 10)} by CodeMap AI · ${g.files.size} source files · ${totalLoc.toLocaleString()} LOC · ${aiUsed ? 'AI-enriched' : 'structure-based (AI not used)'}`,
    '',
    '## How to Use This Documentation',
    '',
    '- Start with **Executive Overview** and **Architecture** for system context.',
    '- Use **Runtime / Entry Points** and **Most Central Files** to understand execution flow and change impact.',
    '- Use **Module** pages before modifying a feature area.',
    '- Use **API/Symbol Reference** to locate exported symbols quickly.',
    '- This documentation is grounded in static analysis (and optional AI summaries). Validate critical behavior in code, tests, and runtime config.',
    '',
    '## Executive Overview',
    '',
    overview ?? pkgDesc ?? readmeIntro ?? '_No project description was detected. Re-run with AI enabled for a richer narrative overview._',
    '',
    readmeIntro && overview ? `**Additional context from project README:** ${cell(readmeIntro, 600)}` : '',
    '',
    '## At a Glance',
    '',
    `| Metric | Value |`,
    `|---|---:|`,
    `| Source files | ${g.files.size} |`,
    `| Lines of code (approx.) | ${totalLoc.toLocaleString()} |`,
    `| Modules | ${g.modules.length} |`,
    `| Entry points detected | ${g.entryPoints.length} |`,
    `| Test files detected | ${testFiles.length} |`,
    `| Config/manifest files detected | ${configFiles.length} |`,
    `| External dependencies (imports) | ${deps.length} |`,
    '',
    '## Tech Stack',
    '',
    '| Language | Files |',
    '|---|---:|',
    ...langs.map(([l, n]) => `| ${l} | ${n} |`),
    '',
    Object.keys(g.manifests).length ? `**Manifests:** ${Object.keys(g.manifests).map((m) => code(m)).join(', ')}` : '**Manifests:** none detected',
    '',
    deps.length ? `**External packages/libraries (from imports):** ${deps.map(([d, n]) => `${code(d)} (${n})`).join(', ')}` : '**External packages/libraries (from imports):** none detected',
    '',
    manifestDeps.length ? `**Declared dependencies (from manifests):** ${manifestDeps.map((d) => code(d)).join(', ')}` : '',
    '',
    '## Repository Structure (Top-Level)',
    '',
    ...topDirs.map((d) => `- ${code(d)}`),
    '',
    '## Getting Started',
    '',
    '### Prerequisites / Environment',
    '',
    '- Use manifests and detected commands below as the source of truth for setup.',
    ...(manifestDeps.length ? [`- Declared package dependencies were detected (${manifestDeps.length} shown).`] : []),
    ...(configFiles.length ? [`- Configuration files detected: ${configFiles.slice(0, 10).map((f) => code(f.id)).join(', ')}`] : []),
    '',
    commands.length ? '### Detected Commands' : '### Commands',
    '',
    ...(commands.length ? commands.map((c) => `- \`${c}\``) : ['- No standard commands were detected from manifests. Check the project README or package scripts.']),
    '',
    '### Recommended Onboarding Path',
    '',
    '1. Read this document end-to-end for system context.',
    '2. Start from entry points and trace imports into core modules.',
    '3. Review most central files before making behavioral changes.',
    '4. Read module docs for the area you plan to change.',
    '5. Check tests/configs and risk notes before shipping changes.',
    '',
    '## Architecture',
    '',
    '### Module Dependency Graph',
    '',
    'Each node is a module (directory/group). Arrows show import relationships between modules.',
    '',
    moduleMermaid(g),
    '',
    '### Architectural Notes',
    '',
    `- The codebase is organized into **${g.modules.length} module(s)** with **${g.fileEdges.filter((e) => e.type === 'imports').length} file-level import edges**.`,
    `- Central modules/files carry the highest change impact; prioritize tests and careful reviews around them.`,
    `- Entry points provide the best starting point for tracing runtime behavior and feature flows.`,
    '- Use module pages for local dependency maps and symbol-level detail.',
    '',
    '## Runtime / Execution Flow (Entry Points)',
    '',
    entryDetails.length ? entryDetails.join('\n\n') : '- No entry points were confidently detected. Use the most central files and module pages to infer runtime flow.',
    '',
    '## Most Central Files (Read First)',
    '',
    'These files have the highest structural importance in the import/call graph.',
    '',
    '| File | Module | Imported by | Imports | LOC | Role | Summary |',
    '|---|---|---:|---:|---:|---|---|',
    ...central.map((f) => `| ${L(f.id)} | ${code(f.module)} | ${f.importedBy.length} | ${f.imports.length} | ${f.loc} | ${cell(fileRole(f, g).join(', ') || 'source', 60)} | ${cell(f.summary ?? f.headerDoc ?? '', 180)} |`),
    '',
    '## Modules',
    '',
    '| Module | Files | LOC | Purpose | Details |',
    '|---|---:|---:|---|---|',
    ...modulesSorted.map((m) => `| ${code(m.id)} | ${m.files.length} | ${m.loc.toLocaleString()} | ${cell(m.summary ?? m.files.slice(0, 4).map((id) => id.split('/').pop()).join(', '), 220)} | [Open](${modLink(m.id)}) |`),
    '',
    '## Key Dependencies & Integration Points',
    '',
    deps.length ? '| Dependency | Import references |' : '',
    deps.length ? '|---|---:|' : '',
    ...deps.map(([d, n]) => `| ${code(d)} | ${n} |`),
    '',
    '## Configuration & Environment',
    '',
    configFiles.length ? '| Config/Manifest File | Module | Role |' : '_No configuration/manifest-like source files detected beyond manifests list._',
    configFiles.length ? '|---|---|---|' : '',
    ...configFiles.map((f) => `| ${L(f.id)} | ${code(f.module)} | ${cell(fileRole(f, g).join(', ') || 'config', 80)} |`),
    '',
    '## Testing Surface',
    '',
    testFiles.length ? `Detected **${testFiles.length}** test file(s). Review these before changing core modules.` : '_No test files were detected by naming heuristics._',
    '',
    testFiles.length ? '| Test File | Module | LOC |' : '',
    testFiles.length ? '|---|---|---:|' : '',
    ...testFiles.slice(0, 40).map((f) => `| ${L(f.id)} | ${code(f.module)} | ${f.loc} |`),
    '',
    '## Quality, Risks & Maintenance Notes',
    '',
    ...risks.map((r) => `- ${r}`),
    '- This documentation is generated from static analysis; dynamic behavior, runtime configuration, and external services may require manual verification.',
    '- For safe changes, prefer small scoped edits and run tests/type checks relevant to the touched module.',
    '',
    ...(o.extras?.length ? ['## Additional Reports', '', ...o.extras.map((x) => `- [${x.title}](${x.file})`), ''] : []),
    '## Documentation Index',
    '',
    '- [Overview / Architecture](./README.md)',
    '- [Module Reference](./MODULES.md)',
    '- [File Reference](./FILES.md)',
    '- [Symbol/API Reference](./API.md)',
    ...modulesSorted.map((m) => `- [Module: ${m.id}](${modLink(m.id)})`),
    '',
    '---',
    '',
    '_Generated with [CodeMap AI](https://github.com/IhebKadri/CodeMap). This documentation is grounded in static analysis and optional AI summaries. Validate critical behavior against source code, tests, and runtime configuration._',
  ].filter(Boolean).join('\n');

  await write('README.md', readme);

  const modulesIndex = [
    `# Module Reference - ${g.name}`,
    '',
    `[Back to Overview](./README.md)`,
    '',
    '| Module | Files | LOC | Summary |',
    '|---|---:|---:|---|',
    ...modulesSorted.map((m) => `| [${cell(m.id)}](${modLink(m.id)}) | ${m.files.length} | ${m.loc.toLocaleString()} | ${cell(m.summary ?? '', 220)} |`),
    '',
  ].join('\n');
  await write('MODULES.md', modulesIndex);

  const filesIndex = [
    `# File Reference - ${g.name}`,
    '',
    `[Back to Overview](./README.md)`,
    '',
    'This index lists source files with structural metadata and summaries.',
    '',
    '| File | Module | LOC | Imported by | Imports | Role | Summary |',
    '|---|---|---:|---:|---:|---|---|',
    ...files
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 1000)
      .map((f) => `| ${L(f.id)} | ${code(f.module)} | ${f.loc} | ${f.importedBy.length} | ${f.imports.length} | ${cell(fileRole(f, g).join(', ') || 'source', 60)} | ${cell(f.summary ?? f.headerDoc ?? '', 180)} |`),
    '',
    files.length > 1000 ? `_Showing first 1000 of ${files.length} files._` : '',
  ].filter(Boolean).join('\n');
  await write('FILES.md', filesIndex);

  const apiRows = files.flatMap((f) => f.symbols
    .filter((s) => s.exported && s.kind !== 'method')
    .map((s) => ({ f, s })))
    .sort((a, b) => (b.f.rank - a.f.rank) || a.f.id.localeCompare(b.f.id) || a.s.line - b.s.line)
    .slice(0, 400);

  const apiDoc = [
    `# API / Symbol Reference - ${g.name}`,
    '',
    `[Back to Overview](./README.md)`,
    '',
    'Exported/public symbols detected by static analysis (best-effort).',
    '',
    '| Symbol | Kind | File | Line | Signature | Description |',
    '|---|---|---|---:|---|---|',
    ...apiRows.map(({ f, s }) => `| ${code(s.qname)} | ${s.kind} | ${L(f.id)} | ${s.line} | ${cell(symSignature(s), 120)} | ${cell(firstSentence(s.doc) || f.summary || '', 160)} |`),
    '',
    apiRows.length === 0 ? '_No exported symbols were detected._' : '',
  ].filter(Boolean).join('\n');
  await write('API.md', apiDoc);

  for (const x of o.extras ?? []) await write(x.file, x.text);

  for (const m of modulesSorted) {
    const mFiles = m.files.map((id) => g.files.get(id)!).sort((a, b) => b.rank - a.rank);
    const dir = path.join(out, 'modules');
    const dependsOn = new Map<string, number>();
    const usedBy = new Map<string, number>();
    for (const f of mFiles) {
      for (const t of f.imports) {
        const tm = g.files.get(t)?.module;
        if (tm && tm !== m.id) dependsOn.set(tm, (dependsOn.get(tm) ?? 0) + 1);
      }
      for (const s of f.importedBy) {
        const sm = g.files.get(s)?.module;
        if (sm && sm !== m.id) usedBy.set(sm, (usedBy.get(sm) ?? 0) + 1);
      }
    }
    const modLinks = (mp: Map<string, number>) => [...mp]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([id, n]) => `[${id}](${slug(id)}.md) (${n})`)
      .join(', ') || '_none_';

    const api = mFiles.flatMap((f) => f.symbols
      .filter((s) => s.exported && s.kind !== 'method')
      .map((s) => ({ f, s })))
      .slice(0, 60);

    const important = mFiles.slice(0, 10);

    const body = [
      `# Module: ${m.id}`,
      '',
      `[Back to Overview](../README.md) · [Module Index](../MODULES.md)`,
      '',
      '## Purpose',
      '',
      m.summary ?? `This module contains ${mFiles.length} file(s) and ${m.loc.toLocaleString()} LOC.`,
      '',
      '## At a Glance',
      '',
      `| Metric | Value |`,
      `|---|---:|`,
      `| Files | ${mFiles.length} |`,
      `| LOC | ${m.loc.toLocaleString()} |`,
      `| Incoming module dependencies | ${[...usedBy.values()].reduce((a, b) => a + b, 0)} |`,
      `| Outgoing module dependencies | ${[...dependsOn.values()].reduce((a, b) => a + b, 0)} |`,
      '',
      '## Dependencies',
      '',
      `**Depends on:** ${modLinks(dependsOn)}`,
      '',
      `**Used by:** ${modLinks(usedBy)}`,
      '',
      '## Internal Structure',
      '',
      fileMermaid(g, m) || '_No internal import graph to render._',
      '',
      '## Key Files (Read First)',
      '',
      '| File | LOC | Role | Summary |',
      '|---|---:|---|---|',
      ...important.map((f) => `| ${L(f.id, dir)} | ${f.loc} | ${cell(fileRole(f, g).join(', ') || 'source', 50)} | ${cell(f.summary ?? f.headerDoc ?? '', 180)} |`),
      '',
      '## File Inventory',
      '',
      '| File | LOC | Imported by | Imports | Key symbols |',
      '|---|---:|---:|---:|---|',
      ...mFiles.map((f) => `| ${L(f.id, dir)} | ${f.loc} | ${f.importedBy.length} | ${f.imports.length} | ${cell(f.symbols.filter((s) => s.exported || ['class', 'interface', 'struct', 'trait'].includes(s.kind)).slice(0, 8).map((s) => code(s.name)).join(', '), 140)} |`),
      '',
      '## Public / Exported Symbols',
      '',
      api.length ? '| Symbol | Kind | Location | Signature |' : '_No exported symbols detected in this module._',
      api.length ? '|---|---|---|---|' : '',
      ...api.map(({ f, s }) => `| ${code(s.qname)} | ${s.kind} | ${L(f.id, dir).replace(/^\[.*?\]/, `[${cell(f.id.split('/').pop()!, 50)}:${s.line}]`)} | ${cell(symSignature(s), 140)} |`),
      '',
      '## Change Guidance',
      '',
      `- Before changing this module, review files that import it: ${[...usedBy.entries()].slice(0, 5).map(([id, n]) => `\`${id}\` (${n})`).join(', ') || 'none detected'}.`,
      `- Validate behavior through related tests and entry points: ${g.entryPoints.slice(0, 3).map((id) => `\`${id}\``).join(', ') || 'no entry points detected'}.`,
      '- For high-impact files, prefer small changes and run targeted tests after each step.',
      '',
    ].join('\n');

    await write(`modules/${slug(m.id)}.md`, body);
  }

  o.onProgress?.('Done', 100);
  return { written, aiUsed, notes: notes.filter((n) => !n.startsWith('overview:')) };
}

