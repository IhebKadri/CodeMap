import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { Controller } from '../src/ext/controller';
import { indexProject } from '../src/core/indexer';
import { SearchIndex } from '../src/core/search';
import * as stub from './vscode-stub';

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t.dev', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' }).toString();

(async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ctl-')); fs.cpSync(path.resolve('test/fixtures/app'), repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'init');
  const gs = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-gs-'));
  const ctx: any = { subscriptions: [], globalStorageUri: { fsPath: gs }, extensionPath: path.resolve('.'), extensionUri: { fsPath: path.resolve('.') }, secrets: { onDidChange: () => ({ dispose() { /* */ } }), get: async () => undefined, store: async () => undefined } };
  const c: any = new Controller(ctx); const msgs: any[] = []; c.panel = { dispose() { /* */ }, webview: { postMessage: (m: any) => { msgs.push(m); return Promise.resolve(true); } } };
  const graph = await indexProject({ root: repo, wasmDir: path.resolve('dist/wasm'), maxFileBytes: 1e6, maxFiles: 1000, extraIgnore: [] });
  c.session = { root: repo, graph, search: new SearchIndex(graph), isWorkspace: true };
  const of = (t: string) => msgs.filter((m) => m.type === t); const reset = () => { msgs.length = 0; };

  // blast radius of a file and of a function
  await c.onMessage({ type: 'impact', fileId: 'src/util/format.ts' }); const i1 = of('impact')[0]?.data;
  assert(i1 && i1.kind === 'node' && i1.files['src/util/format.ts'] === 0 && i1.files['src/service.ts'] === 1 && ['low', 'medium', 'high', 'critical'].includes(i1.risk), 'host answers a file blast-radius request with a complete payload');
  reset(); const fmt = [...graph.symbols.values()].find((s) => s.name === 'formatName')!; await c.onMessage({ type: 'impact', fileId: fmt.fileId, symId: fmt.id }); const i2 = of('impact')[0]?.data;
  assert(i2 && Object.keys(i2.symbols).length >= 2 && i2.counts.functions >= 1, 'function blast radius returns affected functions');
  assert(JSON.stringify(i2).length < 200000, 'payload is JSON-serialisable and compact');

  // PR impact against a real git change
  fs.writeFileSync(path.join(repo, 'src/util/format.ts'), fs.readFileSync(path.join(repo, 'src/util/format.ts'), 'utf8').replace('`${first} ${last}`', '`${last}, ${first}`'));
  reset(); await c.onMessage({ type: 'prImpact', mode: 'working' }); const pr = of('impact')[0]?.data;
  assert(pr && pr.kind === 'pr' && pr.pr.functions.includes('formatName') && pr.files['src/main.ts'] >= 1, `uncommitted change maps to the changed function and its callers (${pr?.pr?.functions})`);
  assert(of('busy').length >= 1 && of('idle').length === 1, 'busy indicator is shown and cleared');
  reset(); git(repo, 'checkout', '-q', '-b', 'topic'); fs.writeFileSync(path.join(repo, 'README.md'), 'x'); git(repo, 'commit', '-q', '-am', 'doc'); git(repo, 'checkout', '-q', 'main'); git(repo, 'checkout', '-q', '-f', 'main');
  reset(); await c.onMessage({ type: 'prImpact', mode: 'last' }); assert(of('notice').length === 1 || of('impact').length === 1, 'last-commit mode answers (impact or a friendly notice)');
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-nogit-')); const saved = c.session; c.session = { ...saved, root: plain }; reset(); await c.onMessage({ type: 'prImpact', mode: 'working' });
  assert(of('notice')[0]?.level === 'error' && /not inside a git repository/.test(of('notice')[0].text), 'non-git folder gives a clear error instead of crashing'); c.session = saved;

  // exports
  reset(); await c.onMessage({ type: 'export', what: 'impact', how: 'copy' }); assert(stub.clip.length === 1 && /PR impact|Blast radius/.test(stub.clip[0]) && /Risk:/.test(stub.clip[0]), 'impact report copied to the clipboard as Markdown');

  // health
  reset(); await c.onMessage({ type: 'health', force: true }); const hp = of('health')[0]?.data;
  assert(hp && hp.parts.length === 5 && hp.cycles.length >= 1 && hp.git.available === true && of('idle').some((m) => m.what === 'health'), `health runs end to end with git history (score ${hp?.score}${hp?.grade})`);
  reset(); await c.onMessage({ type: 'health', force: false }); assert(of('health').length === 1 && of('busy').length === 0, 'second request is served from the cache');
  await c.onMessage({ type: 'export', what: 'health', how: 'copy' }); assert(/# Code health/.test(stub.clip[stub.clip.length - 1]), 'health report copied');
  await c.onMessage({ type: 'copyText', text: '![x](y)' }); assert(stub.clip[stub.clip.length - 1] === '![x](y)', 'badge text copied');
  await c.onMessage({ type: 'copyText', text: 'x'.repeat(5000) }); assert(stub.clip.length === 3, 'oversized clipboard requests from the webview are refused');

  // tour
  reset(); await c.onMessage({ type: 'tour' }); const tr = of('tour')[0];
  assert(tr && tr.data.stops.length >= 6 && tr.aiReady === false, 'tour is built and reports that AI is not configured');
  reset(); await c.onMessage({ type: 'tourExplain', stopId: tr.data.stops[1].id }); assert(of('tourAi').some((m) => m.state === 'start') && of('tourAi').some((m) => m.state === 'error'), 'without an AI provider, narration fails gracefully with a message');
  reset(); await c.onMessage({ type: 'tourExplain', stopId: 'nope' }); assert(of('tourAi').length === 0, 'unknown stop id is ignored');
  // saving to disk
  reset(); await c.onMessage({ type: 'export', what: 'tour', how: 'save' }); const saved2 = path.join(repo, 'codemap-docs', 'TOUR.md'); assert(fs.existsSync(saved2) && /Onboarding tour/.test(fs.readFileSync(saved2, 'utf8')), 'tour saved as TOUR.md inside the project docs folder');
  // malformed / hostile messages
  for (const bad of [null, 42, { type: 'impact', fileId: '../../etc/passwd' }, { type: 'prImpact', mode: 'rm -rf' }, { type: 'export', what: 'x', how: 'save' }, { type: 'detail', fileId: 5 }]) { reset(); try { await c.onMessage(bad); } catch (e) { assert(false, 'threw on ' + JSON.stringify(bad)); } }
  assert(of('impact').length === 0, 'malformed or hostile messages are ignored safely');
  c.dispose(); fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(gs, { recursive: true, force: true }); fs.rmSync(plain, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
