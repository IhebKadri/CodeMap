import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { scan } from './scanner';
import { CodeParser } from './parser';
import { buildGraph } from './graph';
import { CacheEntry, ProjectGraph, RawFile } from './types';

const CACHE_VERSION = 5;
export interface IndexOptions {
  root: string; wasmDir: string; cachePath?: string;
  maxFileBytes: number; maxFiles: number; extraIgnore: string[];
  onProgress?: (msg: string, pct: number) => void; signal?: AbortSignal; parser?: CodeParser;
}
const tick = () => new Promise<void>((r) => setImmediate(r));

export async function indexProject(o: IndexOptions): Promise<ProjectGraph> {
  const t0 = Date.now(); const root = path.resolve(o.root);
  o.onProgress?.('Scanning files…', 2);
  const sc = await scan({ root, maxFiles: o.maxFiles, extraIgnore: o.extraIgnore, signal: o.signal });
  let cache: Record<string, CacheEntry> = {};
  if (o.cachePath) {
    try { const j = JSON.parse(await fs.promises.readFile(o.cachePath, 'utf8')); if (j.version === CACHE_VERSION && j.root === root) cache = j.entries; } catch { /* no cache */ }
  }
  const parser = o.parser ?? new CodeParser(o.wasmDir);
  if (!o.parser) await parser.init();
  const raws = new Map<string, RawFile>(); const meta = new Map<string, { size: number; hash: string }>();
  const newCache: Record<string, CacheEntry> = {};
  let parsed = 0, cached = 0, skipped = 0, last = Date.now();
  try {
    for (let i = 0; i < sc.files.length; i++) {
      if (o.signal?.aborted) throw new Error('aborted');
      const f = sc.files[i];
      if (f.size > o.maxFileBytes) { skipped++; continue; }
      const c = cache[f.rel];
      if (c && c.mtime === f.mtime && c.size === f.size) { raws.set(f.rel, c.raw); meta.set(f.rel, { size: f.size, hash: c.hash }); newCache[f.rel] = c; cached++; continue; }
      let src: string;
      try { src = await fs.promises.readFile(f.abs, 'utf8'); } catch { skipped++; continue; }
      if (src.indexOf('\0') >= 0 && src.indexOf('\0') < 2000) { skipped++; continue; }
      if (src.length > 20000 && src.length / (src.split('\n').length || 1) > 400) { skipped++; continue; } // minified
      let raw: RawFile | null = null;
      try { raw = await parser.parse(f.rel, src); } catch { raw = null; }
      if (!raw) { skipped++; continue; }
      const hash = crypto.createHash('sha1').update(src).digest('hex');
      raws.set(f.rel, raw); meta.set(f.rel, { size: f.size, hash });
      newCache[f.rel] = { hash, mtime: f.mtime, size: f.size, raw }; parsed++;
      if (Date.now() - last > 12) {
        o.onProgress?.(`Parsing ${i + 1}/${sc.files.length}: ${f.rel}`, 5 + Math.round((i / sc.files.length) * 80));
        await tick(); last = Date.now();
      }
    }
  } finally { if (!o.parser) parser.dispose(); }
  o.onProgress?.('Building graph…', 90);
  await tick();
  const readText = async (rel?: string, max = 4000) => { if (!rel) return ''; try { return (await fs.promises.readFile(path.join(root, rel), 'utf8')).slice(0, max); } catch { return ''; } };
  const manifests: Record<string, string> = {};
  for (const m of sc.manifests) manifests[m] = await readText(m, 3000);
  const graph = buildGraph({
    root, name: path.basename(root), raws, meta, readme: await readText(sc.readme, 6000), manifests,
    stats: { scanned: sc.files.length, parsed, cached, skipped, truncated: sc.truncated, ms: Date.now() - t0 },
  });
  graph.stats.ms = Date.now() - t0;
  if (o.cachePath) {
    try {
      await fs.promises.mkdir(path.dirname(o.cachePath), { recursive: true });
      const tmp = o.cachePath + '.tmp';
      await fs.promises.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, root, entries: newCache }));
      await fs.promises.rename(tmp, o.cachePath);
    } catch { /* cache is best-effort */ }
  }
  o.onProgress?.('Done', 100);
  return graph;
}
