import * as path from 'path';
import { indexProject } from '../src/core/indexer';
import { buildTour, runCommands, shortestFilePath, tourHits, tourMarkdown } from '../src/core/tour';
import { ask } from '../src/core/ask';
import { SearchIndex } from '../src/core/search';
import * as fs from 'fs'; import * as os from 'os';

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };
const opts = (root: string) => ({ root, wasmDir: path.resolve('dist/wasm'), maxFileBytes: 1e6, maxFiles: 1000, extraIgnore: [] as string[] });
(async () => {
  const g = await indexProject(opts(path.resolve('test/fixtures/app')));
  const t = buildTour(g); const kinds = t.stops.map((s) => s.kind);
  console.log('  stops:', t.stops.map((s) => `${s.kind}:${s.title}`).join(' | '));
  assert(t.stops.length >= 6 && t.stops.length <= 10, `tour has ${t.stops.length} stops (6-10)`);
  assert(kinds[0] === 'overview' && kinds[1] === 'entry' && kinds[kinds.length - 1] === 'wrap', 'order: overview -> entry point -> ... -> wrap-up');
  assert(t.stops[1].files[0] === 'src/main.ts', 'second stop is the real entry point');
  assert(kinds.includes('tests') && t.stops.find((s) => s.kind === 'tests')!.files.includes('test/service.test.ts'), 'tests stop points at a real test file');
  const primary = t.stops.filter((s) => !['overview', 'wrap'].includes(s.kind)).map((s) => s.files[0]); assert(new Set(primary).size === primary.length, 'no file is visited twice');
  assert(t.stops.every((s) => s.text.length > 40 && s.why.length > 10 && s.question.length > 20 && s.files.every((f) => g.files.has(f))), 'every stop has text, a reason, an AI question, and only real files');
  assert(new Set(t.stops.map((s) => s.id)).size === t.stops.length, 'stop ids are unique');
  const cmds = runCommands(g); assert(cmds.includes('npm test') && cmds.includes('npm run build'), `run commands parsed from package.json (${cmds.join(', ')})`);
  assert(/npm test/.test(t.stops[t.stops.length - 1].text), 'wrap-up stop shows how to run and test');
  const flow = t.stops.find((s) => s.kind === 'flow'); assert(!flow || !flow.pathFromPrev || flow.pathFromPrev.length >= 2, 'flow stops carry the path from the previous stop');
  assert(shortestFilePath(g, 'src/main.ts', 'src/util/format.ts')!.length === 2 && shortestFilePath(g, 'src/deadcode.ts', 'src/main.ts') === undefined, 'shortestFilePath follows import direction');
  const md = tourMarkdown(t, { [t.stops[1].id]: 'AI TEXT' }); assert(md.includes('## 2. Start here') && md.includes('AI TEXT') && md.includes('Why it matters'), 'markdown export includes stops and AI text');
  // tiny + empty projects
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-tour-')); fs.writeFileSync(path.join(tmp, 'a.ts'), "import { b } from './b';\nexport function a() { return b(); }\n"); fs.writeFileSync(path.join(tmp, 'b.ts'), 'export function b() { return 1; }\n');
  const tiny = buildTour(await indexProject(opts(tmp))); assert(tiny.stops.length >= 3 && tiny.stops.length <= 6 && tiny.stops[tiny.stops.length - 1].kind === 'wrap', `tiny project still gets a sensible tour (${tiny.stops.length} stops)`);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-empty-')); const et = buildTour(await indexProject(opts(empty))); assert(et.stops.length === 1 && /No supported/.test(et.stops[0].text), 'empty project does not crash');
  fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(empty, { recursive: true, force: true });
  // AI narration reuses the grounded pipeline with the stop's own context
  const search = new SearchIndex(g); const calls: string[] = [];
  const backend = { label: 'mock', ctxTokens: 6000, chat: async (o: any) => { calls.push(o.messages[o.messages.length - 1].content); return 'The entry point `boot` starts the service [1].'; } };
  const stop = t.stops[1]; const res = await ask(stop.question, [], { graph: g, search, backend, readFile: (rel) => { try { return fs.readFileSync(path.resolve('test/fixtures/app', rel), 'utf8'); } catch { return undefined; } }, ctxTokens: 6000, redact: true }, {}, undefined, { hits: tourHits(stop) });
  assert(res.sources.some((s) => s.fileId === 'src/main.ts') && /main\.ts/.test(calls[0]) && res.highlight.cited, 'tour AI explanation is grounded in the stop\'s own files and cites them');
})().catch((e) => { console.error(e); process.exit(1); });
