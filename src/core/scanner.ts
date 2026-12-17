import * as fs from 'fs';
import * as path from 'path';
import ignore, { Ignore } from 'ignore';
import { SUPPORTED_EXTS } from './languages';

export interface ScanOptions { root: string; maxFiles: number; extraIgnore: string[]; signal?: AbortSignal }
export interface ScannedFile { rel: string; abs: string; size: number; mtime: number }
export interface ScanResult {
  files: ScannedFile[]; truncated: boolean; totalSeen: number;
  otherExts: Record<string, number>; readme?: string; manifests: string[];
}

const ALWAYS_SKIP_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', 'bower_components', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
  '.venv', 'venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache', '.tox', '.gradle', '.idea', '.vscode', '.vs', 'coverage', '.cache',
  'vendor', 'Pods', 'obj', 'bin', '.turbo', '.parcel-cache', '.svelte-kit', '.angular', 'site-packages', '.terraform', '.dart_tool', 'codemap-docs']);
/** Never read these: likely to contain secrets. */
const DENY_FILE = /(^\.env(\..*)?$|\.pem$|\.key$|\.p12$|\.pfx$|\.keystore$|^id_(rsa|dsa|ecdsa|ed25519)$|^\.npmrc$|^\.pypirc$|secrets?\.(json|ya?ml|toml)$|credentials(\.\w+)?$)/i;
const SKIP_NAME = /(\.min\.(js|css)$|\.bundle\.js$|\.d\.ts$|\.generated\.|_pb2?(_grpc)?\.py$|\.pb\.go$|-lock\.json$|\.lock$)/i;
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'Gemfile', 'setup.py', 'composer.json']);

export async function scan(opts: ScanOptions): Promise<ScanResult> {
  const root = path.resolve(opts.root);
  const files: ScannedFile[] = []; const otherExts: Record<string, number> = {}; const manifests: string[] = [];
  let truncated = false; let totalSeen = 0; let readme: string | undefined;
  const base = ignore().add(opts.extraIgnore);
  const queue: { dir: string; rel: string; igs: { ig: Ignore; base: string }[] }[] = [{ dir: root, rel: '', igs: [{ ig: base, base: '' }] }];
  const isIgnored = (igs: { ig: Ignore; base: string }[], rel: string, isDir: boolean) => {
    for (const { ig, base } of igs) {
      const r = base ? rel.slice(base.length + 1) : rel;
      if (r && ig.ignores(isDir ? r + '/' : r)) return true;
    }
    return false;
  };
  while (queue.length) {
    if (opts.signal?.aborted) throw new Error('aborted');
    const { dir, rel, igs } = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let localIgs = igs;
    const gi = entries.find((e) => e.name === '.gitignore' && e.isFile());
    if (gi) {
      try { localIgs = [...igs, { ig: ignore().add(await fs.promises.readFile(path.join(dir, '.gitignore'), 'utf8')), base: rel }]; } catch { /* ignore */ }
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github') || isIgnored(localIgs, childRel, true)) continue;
        queue.push({ dir: path.join(dir, e.name), rel: childRel, igs: localIgs });
      } else if (e.isFile()) {
        if (DENY_FILE.test(e.name)) continue;
        if (!rel && /^readme(\.(md|markdown|rst|txt))?$/i.test(e.name) && !readme) readme = childRel;
        if (!rel && MANIFESTS.has(e.name)) manifests.push(childRel);
        const ext = path.extname(e.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) { if (ext) otherExts[ext] = (otherExts[ext] ?? 0) + 1; continue; }
        if (SKIP_NAME.test(e.name) || isIgnored(localIgs, childRel, false)) continue;
        totalSeen++;
        if (files.length >= opts.maxFiles) { truncated = true; continue; }
        try {
          const st = await fs.promises.stat(path.join(dir, e.name));
          files.push({ rel: childRel, abs: path.join(dir, e.name), size: st.size, mtime: Math.floor(st.mtimeMs) });
        } catch { /* ignore */ }
      }
    }
  }
  return { files, truncated, totalSeen, otherExts, readme, manifests };
}
