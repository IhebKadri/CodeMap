import * as path from 'path';
import { indexProject } from '../src/core/indexer';
import { SearchIndex } from '../src/core/search';
import { findPath } from '../src/core/graph';

(async () => {
  const root = path.resolve('test/fixtures/app');
  const g = await indexProject({ root, wasmDir: path.resolve('dist/wasm'), maxFileBytes: 512 * 1024, maxFiles: 5000, extraIgnore: [] });
  console.log('stats', g.stats, 'langs', g.langs);
  for (const f of g.files.values()) console.log(`FILE ${f.id} [${f.lang}] mod=${f.module} imports=${JSON.stringify(f.imports)} ext=${JSON.stringify(f.external)} syms=${f.symbols.map((s) => `${s.kind}:${s.qname}${s.exported ? '*' : ''}`).join(',')}`);
  for (const [k, es] of g.symOut) for (const e of es) console.log(`EDGE ${e.type} ${k.split('/').pop()} -> ${e.t.split('/').pop()} (${e.conf})`);
  console.log('entry', g.entryPoints, 'modules', g.modules.map((m) => m.id));
  const si = new SearchIndex(g);
  for (const q of ['how does getUser format the name', 'what does this project do', 'where is the database connection opened', 'Greeter hello']) {
    const h = si.query(q);
    console.log('Q:', q, '| broad=', h.broad, '| syms=', h.symbols.slice(0, 4).map((s) => s.id.split('/').pop() + ':' + s.score.toFixed(2)), '| files=', h.files.slice(0, 3).map((f) => f.id));
  }
  const a = [...g.symbols.values()].find((s) => s.name === 'handle'), b = [...g.symbols.values()].find((s) => s.name === 'connect');
  if (a && b) console.log('path', findPath(g, a.id, b.id));
})().catch((e) => { console.error(e); process.exit(1); });
