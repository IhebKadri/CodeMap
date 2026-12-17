import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { indexProject } from '../src/core/indexer';
import { blastRadius, explainChain, impactMarkdown } from '../src/core/impact';
import { diffFiles, fileChurn, parseNameStatusZ, parseUnifiedZero, isGitRepo, NotGitError } from '../src/core/git';
import { prImpact, prMarkdown } from '../src/core/prImpact';

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const wasmDir = path.resolve('dist/wasm'); const opts = (root: string) => ({ root, wasmDir, maxFileBytes: 1e6, maxFiles: 1000, extraIgnore: [] as string[] });
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@t.dev', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' }).toString();

(async () => {
  const g = await indexProject(opts(path.resolve('test/fixtures/app')));
  // ---- file blast radius
  const r1 = blastRadius(g, { files: ['src/util/format.ts'] });
  assert(r1.files.get('src/util/format.ts') === 0 && r1.files.get('src/service.ts') === 1 && r1.files.get('src/main.ts') === 1, 'file blast radius: direct importers at depth 1');
  assert(r1.files.get('test/service.test.ts') === 2 && r1.tests.includes('test/service.test.ts'), 'file blast radius: transitive dependents and the tests to run');
  assert(explainChain(r1, 'test/service.test.ts').join('>') === 'test/service.test.ts>src/service.ts>src/util/format.ts', 'explainChain gives the path back to the change');
  // ---- symbol blast radius
  const fmt = [...g.symbols.values()].find((s) => s.name === 'formatName')!;
  const r2 = blastRadius(g, { symbols: [fmt.id] });
  const names = [...r2.symbols.keys()].map((s) => g.symbols.get(s)!.name);
  assert(r2.symbols.get(fmt.id) === 0 && names.includes('getUser') && names.includes('boot'), `symbol blast radius finds callers (${names.join(', ')})`);
  assert([...r2.possible].every((f) => !r2.symbols.size || g.files.has(f)), 'possible set only holds real files');
  const r3 = blastRadius(g, { files: ['src/cycle/a.ts'] }); assert(r3.files.get('src/cycle/b.ts') === 1, 'cycles do not hang the traversal');
  const iso = blastRadius(g, { files: ['src/deadcode.ts'] }); assert(iso.risk === 'low' && /Nothing else/.test(iso.reasons[0]), 'unused code has low risk and says so');
  assert(/Risk: LOW|Risk: MEDIUM|Risk: HIGH|Risk: CRITICAL/.test(impactMarkdown(g, r1, 'T')), 'markdown report renders');
  // ---- parsers
  const ns = parseNameStatusZ('M\0a b.ts\0A\0new.ts\0D\0old.ts\0R087\0from.ts\0to.ts\0');
  assert(ns.length === 4 && ns[0].path === 'a b.ts' && ns[3].oldPath === 'from.ts' && ns[3].path === 'to.ts' && ns[2].status === 'D', 'name-status -z parser (spaces, renames, deletes)');
  const hunks = parseUnifiedZero('diff --git a/x.ts b/x.ts\n--- x.ts\n+++ x.ts\n@@ -3,2 +3,4 @@ ctx\n+a\n@@ -10 +12 @@\n+b\n@@ -20,3 +21,0 @@\n-c\n--- gone.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n');
  assert(JSON.stringify(hunks.get('x.ts')) === '[[3,6],[12,12],[21,21]]' && !hunks.has('gone.ts'), 'unified-0 hunk parser (multi-line, single-line, pure deletion, deleted file)');

  // ---- real git repository
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-git-')); fs.cpSync(path.resolve('test/fixtures/app'), tmp, { recursive: true });
  assert(!(await isGitRepo(tmp)), 'plain folder is not a repo');
  try { await diffFiles(tmp, 'working'); assert(false, 'should throw'); } catch (e) { assert(e instanceof NotGitError, 'non-git folder gives a clear NotGitError'); }
  git(tmp, 'init', '-q', '-b', 'main'); git(tmp, 'add', '-A'); git(tmp, 'commit', '-q', '-m', 'init');
  git(tmp, 'checkout', '-q', '-b', 'feature');
  const f = path.join(tmp, 'src/util/format.ts'); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('`${first} ${last}`', '`${last}, ${first}`')); git(tmp, 'commit', '-q', '-am', 'swap order');
  fs.writeFileSync(path.join(tmp, 'src/brand-new.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(tmp, 'src/deadcode.ts'), fs.readFileSync(path.join(tmp, 'src/deadcode.ts'), 'utf8') + '// edit\n');
  const g2 = await indexProject(opts(tmp));
  const w = await diffFiles(tmp, 'working'); assert(w.files.some((x) => x.path === 'src/brand-new.ts' && x.untracked) && w.files.some((x) => x.path === 'src/deadcode.ts' && x.status === 'M'), 'working mode: modified + untracked files');
  const b = await diffFiles(tmp, 'branch'); const bf = b.files.find((x) => x.path === 'src/util/format.ts');
  assert(!!bf && bf.ranges.length > 0 && /main/.test(b.baseLabel), `branch mode diffs against the merge-base (${b.baseLabel})`);
  const pr = prImpact(g2, b); const sym = pr.changedSymbols.map((s) => g2.symbols.get(s)!.name);
  assert(sym.includes('formatName'), `changed line maps to the changed function (${sym.join(', ')})`);
  assert(pr.result.files.has('src/main.ts') && pr.result.files.get('src/main.ts')! >= 1, 'PR impact reaches callers of the changed function');
  assert(/PR impact/.test(prMarkdown(g2, pr)) && /formatName/.test(prMarkdown(g2, pr)), 'PR markdown names the changed function');
  const last = await diffFiles(tmp, 'last'); assert(last.files.length === 1 && last.files[0].path === 'src/util/format.ts', 'last-commit mode');
  const ch = await fileChurn(tmp, 365); assert(ch.commits === 2 && ch.files.get('src/util/format.ts')?.commits === 2 && ch.files.get('src/util/format.ts')?.authors === 1, 'churn counts commits and authors per file');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
