import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { redact } from '../src/core/redact';
import { parseGitHub } from '../src/ext/github';
import { buildGraph } from '../src/core/graph';
import { generateDocs } from '../src/docs/docgen';
import type { RawFile } from '../src/core/types';

const assert = (c: unknown, m: string) => { if (!c) { console.error('FAIL:', m); process.exit(1); } };
function must<T>(v: T | undefined, msg: string): T { if (v === undefined) throw new Error(msg); return v; }

async function main() {
  // redact
  const secret = 'sk-1234567890abcdefghijklmnopqrstuvwxyz';
  const redacted = redact(`token=${secret}\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz012345`);
  assert(!redacted.includes(secret), 'redact removes openai-style key');
  assert(redacted.includes('[REDACTED]'), 'redact inserts marker');

  // parseGitHub
  const a = must(parseGitHub('https://github.com/IhebKadri/CodeMap.git'), 'parse https url');
  assert(a.owner === 'IhebKadri', 'parse owner');
  assert(a.repo === 'CodeMap', 'parse repo');
  assert(a.url === 'https://github.com/IhebKadri/CodeMap.git', 'parse url');

  const b = must(parseGitHub('owner/repo'), 'parse shorthand');
  assert(b.owner === 'owner', 'shorthand owner');
  assert(b.repo === 'repo', 'shorthand repo');

  const c = must(parseGitHub('https://github.com/owner/repo/tree/main'), 'parse tree ref');
  assert(c.ref === 'main', 'parse ref');

  for (const bad of ['https://gitlab.com/a/b', 'foo', '../evil/repo', 'https://github.com/../x', '']) {
    assert(parseGitHub(bad) === undefined, `reject invalid input: ${bad}`);
  }

  // docs output guard: refuse to overwrite unrelated README
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-sec-'));
  const src = "export function hello() { return 1; }\n";
  const raw: RawFile = {
    lang: 'typescript', loc: 1,
    symbols: [{ name: 'hello', kind: 'function', line: 1, endLine: 1, signature: 'export function hello()', doc: '', exported: true, calls: [], inherits: [], terms: 'hello' }],
    imports: [], terms: 'hello', headerDoc: '',
  };
  const graph = buildGraph({
    root: 'demo', name: 'demo', raws: new Map([['src/hello.ts', raw]]),
    meta: new Map([['src/hello.ts', { size: src.length, hash: 'h1' }]]),
    readme: '', manifests: {}, stats: { scanned: 1, parsed: 1, cached: 0, skipped: 0, truncated: false, ms: 1 },
  });
  const out = path.join(root, 'out');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'README.md'), '# Not CodeMap\n', 'utf8');
  let threw = false;
  try {
    await generateDocs(graph, { outDir: out, maxAiFiles: 0, cache: {}, readFile: (rel) => (rel === 'src/hello.ts' ? src : undefined) });
  } catch (e) {
    threw = /Refusing to overwrite existing README\.md/.test((e as Error).message);
  }
  assert(threw, 'refuses to overwrite non-CodeMap README');

  // but allows writing into fresh folder
  const out2 = path.join(root, 'out2');
  const res = await generateDocs(graph, { outDir: out2, maxAiFiles: 0, cache: {}, readFile: (rel) => (rel === 'src/hello.ts' ? src : undefined) });
  assert(res.written.some((p) => p.endsWith('README.md')), 'writes README in fresh folder');
  const md = fs.readFileSync(path.join(out2, 'README.md'), 'utf8');
  assert(md.includes('<!-- codemap-ai:generated -->'), 'generated README is marked');

  console.log('security tests passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
