import * as http from 'http';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { indexProject } from '../src/core/indexer';
import { SearchIndex } from '../src/core/search';
import { ask } from '../src/core/ask';
import { OpenAICompatBackend, LlmError } from '../src/llm/client';
import { pickModel } from '../src/llm/presets';
import { generateDocs } from '../src/docs/docgen';

let calls = 0; let mode = 'normal';
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    if (req.url === '/v1/models') {
      if (mode === 'model404') { res.end(JSON.stringify({ data: [{ id: 'models/gemini-2.5-flash' }, { id: 'models/gemini-3.5-flash-lite' }, { id: 'models/text-embedding-004' }, { id: 'models/gemini-3.5-pro' }] })); return; } res.end(JSON.stringify({ data: [{ id: 'models/foo' }, { id: 'bar' }] })); return; }
    const j = JSON.parse(body); calls++;
    if (mode === 'model404' && j.model === 'old-model') { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'This model is no longer available to new users' } })); return; }
    const user: string = j.messages[j.messages.length - 1].content;
    if (mode === 'ratelimit' && calls === 1) { res.writeHead(429, { 'Retry-After': '1', 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'slow down' } })); return; }
    if (mode === 'auth') { res.writeHead(401); res.end('{"error":{"message":"bad key"}}'); return; }
    if (mode === 'toolarge' && calls === 1) { res.writeHead(413); res.end('{"error":{"message":"Request too large for model, tokens per minute"}}'); return; }
    if (mode === 'docs') {
      const paths = [...user.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
      const text = paths.length ? paths.map((p) => `### ${p}\nThis file handles ${path.basename(p)} responsibilities for the demo app.`).join('\n') : 'A module that does demo things. Second sentence.';
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); return;
    }
    const answer = '<think>secret reasoning</think>`boot` calls `getUser` [1, 2] and then `fakeFunction` [9].';
    if (j.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [answer.slice(0, 5), answer.slice(5, 12), answer.slice(12, 40), answer.slice(40, 70), answer.slice(70)];
      for (const c of chunks) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
      res.write('data: [DONE]\n\n'); res.end();
    } else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: answer } }] })); }
  });
});

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exitCode = 1; } else console.log('ok  -', m); };

(async () => {
  await new Promise<void>((r) => server.listen(0, r)); const port = (server.address() as any).port;
  const mk = (extra = {}) => new OpenAICompatBackend({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', rpm: 600, concurrency: 2, ctxTokens: 6000, label: 'mock', ...extra });
  const root = path.resolve('test/fixtures/app');
  const g = await indexProject({ root, wasmDir: path.resolve('dist/wasm'), maxFileBytes: 1e6, maxFiles: 1000, extraIgnore: [] });
  const search = new SearchIndex(g);
  const readFile = (rel: string) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return undefined; } };

  // 1. rate limit -> retry -> stream, think-tag stripping, citation validation, hallucination flag
  mode = 'ratelimit'; calls = 0; let streamed = ''; const statuses: string[] = []; const t0 = Date.now();
  const r = await ask('how does boot get the user?', [], { graph: g, search, backend: mk(), readFile, ctxTokens: 6000, redact: true }, { onToken: (t) => (streamed += t), onStatus: (s) => statuses.push(s) });
  console.log('answer:', r.answer, '| confidence:', r.confidence, '| unverified:', r.unverified, '| waited ms:', Date.now() - t0);
  assert(calls === 2, 'retried once after 429');
  assert(Date.now() - t0 >= 1000, 'honoured Retry-After');
  assert(statuses.some((s) => /retrying/i.test(s)), 'surfaced retry status');
  assert(!r.answer.includes('secret reasoning') && !streamed.includes('secret'), '<think> removed from stream and result');
  assert(!r.answer.includes('[9]') && r.answer.includes('[1][2]'), 'invalid citation dropped, list citations normalised');
  assert(r.unverified.includes('fakeFunction'), 'hallucinated identifier flagged');
  assert(r.highlight.cited && r.highlight.symbols.length > 0, 'cited sources drive graph highlight');
  assert(streamed.trim().length > 20, 'tokens were streamed');

  // 2. auth failure -> graceful fallback with local sources
  mode = 'auth'; calls = 0;
  const r2 = await ask('where is formatName?', [], { graph: g, search, backend: mk(), readFile, ctxTokens: 6000, redact: true }, {});
  assert(r2.error?.kind === 'auth' && r2.sources.length > 0 && r2.answer.includes('most relevant'), 'auth error degrades to local retrieval results');

  // 3. context-too-large -> shrinks and retries
  mode = 'toolarge'; calls = 0;
  const r3 = await ask('how does boot get the user?', [], { graph: g, search, backend: mk(), readFile, ctxTokens: 6000, redact: true }, {});
  assert(calls === 2 && !r3.error, 'shrinks context and retries on 413');

  // 4. no backend
  const r4 = await ask('what does this project do?', [], { graph: g, search, readFile, ctxTokens: 6000, redact: true }, {});
  assert(r4.error?.kind === 'config' && r4.sources.length > 0, 'works (retrieval only) with no provider configured');

  // 5. model listing
  const models = await mk().listModels(); assert(models.join() === 'bar,foo', 'listModels strips "models/" prefix');

  // 5b. retired model -> auto-recover
  mode = 'model404'; calls = 0; const st2: string[] = [];
  const be404: OpenAICompatBackend = mk({ model: 'old-model', onModelUnavailable: async (bad: string) => pickModel('gemini', await be404.listModels(), bad) });
  const r5 = await ask('how does boot get the user?', [], { graph: g, search, backend: be404, readFile, ctxTokens: 6000, redact: true }, { onStatus: (s) => st2.push(s) });
  assert(!r5.error && st2.some((s) => /switched to "gemini-3.5-flash-lite"/.test(s)), 'retired model auto-switches to newest flash-lite and answers');
  assert(pickModel('gemini', ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.5-pro', 'text-embedding-004']) === 'gemini-3.5-flash-lite', 'pickModel prefers newest flash-lite, never embeddings/pro');
  assert(pickModel('openrouter', ['a/b', 'meta-llama/llama-3.3-70b-instruct:free']) === 'meta-llama/llama-3.3-70b-instruct:free', 'pickModel openrouter only picks :free');
  // 6. docs: structure only + with AI
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-'));
  const d1 = await generateDocs(g, { outDir: path.join(tmp, 'a'), maxAiFiles: 10, cache: {}, readFile });
  const d1Names = d1.written.map((p) => path.basename(p)).sort();
  const d1Readme = fs.readFileSync(path.join(tmp, 'a', 'README.md'), 'utf8');
  assert(!d1.aiUsed && d1Names.length === 1 && d1Names[0] === 'README.md' && d1Readme.includes('## Detailed Module Reference') && d1Readme.includes('## File Reference (All Files)') && d1Readme.includes('## API / Exported Symbol Reference'), 'structure-only docs generated');
  mode = 'docs'; calls = 0; const cache: Record<string, string> = {};
  const d2 = await generateDocs(g, { outDir: path.join(root, 'codemap-docs-test'), backend: mk(), maxAiFiles: 10, cache, readFile });
  const readme = fs.readFileSync(path.join(root, 'codemap-docs-test/README.md'), 'utf8');
  assert(d2.aiUsed && Object.keys(cache).length > 0 && readme.includes('A module that does demo things'), 'AI summaries parsed, cached and used');
  assert(/```mermaid[\s\S]*graph LR/.test(readme), 'mermaid architecture diagram present');
  const callsAfter = calls; mode = 'docs';
  await generateDocs(g, { outDir: path.join(tmp, 'b'), backend: mk(), maxAiFiles: 10, cache, readFile });
  console.log('  calls first/second:', callsAfter, calls - callsAfter); assert(calls - callsAfter < callsAfter, 'second run reuses cached file summaries (fewer calls)');
  console.log('--- README sample ---\n' + readme.split('\n').slice(0, 30).join('\n'));
  fs.rmSync(path.join(root, 'codemap-docs-test'), { recursive: true, force: true });
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });
