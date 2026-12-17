import * as fs from 'fs';
import * as path from 'path';
import { builtinModules } from 'module';
import { RawFile } from './types';
import { langFamily } from './languages';

const posix = path.posix;
export interface Resolved { files: string[]; external: string[]; typeOnly: string[] }
const PY_STD = new Set(`os sys re json math time datetime typing collections itertools functools pathlib logging argparse subprocess threading asyncio unittest dataclasses abc enum io copy random string hashlib base64 uuid csv sqlite3 shutil tempfile socket http urllib contextlib traceback inspect textwrap warnings struct pickle glob operator queue heapq bisect decimal statistics secrets signal platform ssl email html xml zipfile tarfile gzip configparser getpass pprint types weakref concurrent multiprocessing importlib __future__`.split(' '));
const JS_BUILTIN = new Set(builtinModules);
const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

function stripJsonc(s: string): string {
  return s.replace(/("(?:[^"\\]|\\.)*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) => str ?? '').replace(/,(\s*[}\]])/g, '$1');
}
function readJson(p: string): any {
  try { return JSON.parse(stripJsonc(fs.readFileSync(p, 'utf8'))); } catch { return undefined; }
}

export class Resolver {
  private fileSet: Set<string>;
  private byBase = new Map<string, string[]>();
  private topDirs = new Set<string>();
  private aliases: { prefix: string; suffix: string; wildcard: boolean; targets: string[] }[] = [];
  private baseUrl: string | undefined;
  private workspace = new Map<string, string>();
  private goModules: { dir: string; mod: string }[] = [];
  private dirFiles = new Map<string, string[]>();
  private javaFq = new Map<string, string>();
  private pkgFiles = new Map<string, string[]>();
  private nsFiles = new Map<string, string[]>();

  constructor(private root: string, raws: Map<string, RawFile>) {
    this.fileSet = new Set(raws.keys());
    for (const [rel, raw] of raws) {
      const b = posix.basename(rel);
      (this.byBase.get(b) ?? this.byBase.set(b, []).get(b)!).push(rel);
      const i = rel.indexOf('/'); if (i > 0) this.topDirs.add(rel.slice(0, i));
      const d = posix.dirname(rel);
      if (raw.lang === 'go' && !rel.endsWith('_test.go')) (this.dirFiles.get(d) ?? this.dirFiles.set(d, []).get(d)!).push(rel);
      if (raw.lang === 'java' && raw.pkg) {
        (this.pkgFiles.get(raw.pkg) ?? this.pkgFiles.set(raw.pkg, []).get(raw.pkg)!).push(rel);
        for (const s of raw.symbols) if (!s.parent) this.javaFq.set(`${raw.pkg}.${s.name}`, rel);
      }
      if (raw.lang === 'c_sharp' && raw.ns) (this.nsFiles.get(raw.ns) ?? this.nsFiles.set(raw.ns, []).get(raw.ns)!).push(rel);
    }
    // tsconfig / jsconfig (one level of "extends")
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      let cfg = readJson(path.join(root, name)); if (!cfg) continue;
      const co = { ...(typeof cfg.extends === 'string' && cfg.extends.startsWith('.') ? readJson(path.join(root, cfg.extends.endsWith('.json') ? cfg.extends : cfg.extends + '.json'))?.compilerOptions : {}), ...cfg.compilerOptions };
      if (typeof co.baseUrl === 'string') this.baseUrl = posix.normalize(co.baseUrl);
      for (const [pat, targets] of Object.entries<string[]>(co.paths ?? {})) {
        const star = pat.indexOf('*');
        this.aliases.push({ prefix: star < 0 ? pat : pat.slice(0, star), suffix: star < 0 ? '' : pat.slice(star + 1), wildcard: star >= 0, targets });
      }
      break;
    }
    // monorepo workspace packages
    for (const group of ['packages', 'apps', 'libs', 'modules']) {
      let subs: string[] = [];
      try { subs = fs.readdirSync(path.join(root, group)); } catch { continue; }
      for (const s of subs.slice(0, 200)) {
        const pj = readJson(path.join(root, group, s, 'package.json'));
        if (pj?.name) this.workspace.set(pj.name, `${group}/${s}`);
      }
    }
    if ([...raws.values()].some((r) => r.lang === 'go')) {
      for (const d of ['', ...[...this.topDirs].slice(0, 80)]) {
        try {
          const gm = fs.readFileSync(path.join(root, d, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m);
          if (gm) this.goModules.push({ dir: d || '.', mod: gm[1] });
        } catch { /* none */ }
      }
      this.goModules.sort((a, b) => b.mod.length - a.mod.length);
    }
  }

  resolve(from: string, raw: RawFile): Resolved {
    const fam = langFamily(raw.lang);
    const files = new Set<string>(); const ext = new Set<string>(); const typeFiles = new Set<string>(); const valueFiles = new Set<string>();
    for (let spec of raw.imports) {
      let optional = false; let typeOnly = false;
      while (spec[0] === '?' || spec[0] === '~') { if (spec[0] === '?') optional = true; else typeOnly = true; spec = spec.slice(1); }
      let r: string[] = []; let e: string | undefined;
      switch (fam) {
        case 'js': ({ r, e } = this.js(from, spec)); break;
        case 'py': ({ r, e } = this.py(from, spec)); break;
        case 'go': ({ r, e } = this.go(spec)); break;
        case 'java': ({ r, e } = this.java(spec)); break;
        case 'rust': ({ r, e } = this.rust(from, spec)); break;
        case 'c': ({ r, e } = this.c(from, spec)); break;
        case 'cs': ({ r, e } = this.cs(spec)); break;
        case 'rb': ({ r, e } = this.rb(from, spec)); break;
      }
      for (const f of r) if (f !== from) { files.add(f); (typeOnly ? typeFiles : valueFiles).add(f); }
      if (!r.length && e && !optional) ext.add(e);
    }
    return { files: [...files], external: [...ext], typeOnly: [...typeFiles].filter((f) => !valueFiles.has(f)) };
  }

  private tryJs(c: string): string | undefined {
    c = posix.normalize(c).replace(/^\.\//, '');
    const cands = [c];
    const m = c.match(/^(.*)\.(js|jsx|mjs|cjs)$/); if (m) cands.push(m[1] + '.ts', m[1] + '.tsx', m[1] + '.mts');
    for (const e of JS_EXTS) cands.push(c + e);
    for (const e of JS_EXTS) cands.push(`${c}/index${e}`);
    return cands.find((x) => this.fileSet.has(x));
  }
  private js(from: string, spec: string): { r: string[]; e?: string } {
    if (!spec) return { r: [] };
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const f = this.tryJs(spec.startsWith('/') ? spec.slice(1) : posix.join(posix.dirname(from), spec));
      return { r: f ? [f] : [] };
    }
    for (const a of this.aliases) {
      if (!spec.startsWith(a.prefix) || (a.wildcard && !spec.endsWith(a.suffix))) continue;
      const rest = a.wildcard ? spec.slice(a.prefix.length, spec.length - a.suffix.length) : '';
      for (const t of a.targets) {
        const f = this.tryJs(posix.join(this.baseUrl ?? '.', t.replace('*', rest)));
        if (f) return { r: [f] };
      }
    }
    const segs = spec.split('/'); const pkg = spec.startsWith('@') ? segs.slice(0, 2).join('/') : segs[0];
    const ws = this.workspace.get(pkg);
    if (ws) {
      const sub = segs.slice(spec.startsWith('@') ? 2 : 1).join('/');
      const f = [sub && `${ws}/src/${sub}`, sub && `${ws}/${sub}`, `${ws}/src/index`, `${ws}/index`].filter(Boolean).map((x) => this.tryJs(x as string)).find(Boolean);
      return { r: f ? [f] : [] };
    }
    if (this.baseUrl !== undefined) { const f = this.tryJs(posix.join(this.baseUrl, spec)); if (f) return { r: [f] }; }
    if (this.topDirs.has(segs[0])) { const f = this.tryJs(spec); if (f) return { r: [f] }; }
    if (spec.startsWith('node:') || JS_BUILTIN.has(pkg)) return { r: [] };
    return { r: [], e: pkg };
  }

  private tryPy(p: string): string | undefined {
    p = posix.normalize(p).replace(/^\.\//, '');
    return [`${p}.py`, `${p}/__init__.py`].find((x) => this.fileSet.has(x));
  }
  private py(from: string, spec: string): { r: string[]; e?: string } {
    if (spec.startsWith('.')) {
      const dots = spec.match(/^\.+/)![0].length; const rest = spec.slice(dots);
      let base = posix.dirname(from); for (let i = 1; i < dots; i++) base = posix.dirname(base);
      const target = rest ? posix.join(base, ...rest.split('.')) : base;
      const f = rest ? this.tryPy(target) : this.fileSet.has(posix.join(base, '__init__.py')) ? posix.join(base, '__init__.py') : undefined;
      return { r: f ? [f] : [] };
    }
    const segs = spec.split('.'); const roots: string[] = [];
    for (let d = posix.dirname(from); ; d = posix.dirname(d)) { roots.push(d === '.' ? '' : d); if (d === '.' || d === '/' || d === '') break; }
    if (!roots.includes('src')) roots.push('src');
    for (const r of roots) { const f = this.tryPy(posix.join(r, ...segs)); if (f) return { r: [f] }; }
    return PY_STD.has(segs[0]) ? { r: [] } : { r: [], e: segs[0] };
  }

  private go(spec: string): { r: string[]; e?: string } {
    for (const { dir: md, mod } of this.goModules) {
      if (spec === mod || spec.startsWith(mod + '/')) {
        const dir = posix.normalize(posix.join(md, spec.slice(mod.length).replace(/^\//, '') || '.'));
        return { r: (this.dirFiles.get(dir) ?? []).slice(0, 30) };
      }
    }
    return spec.split('/')[0].includes('.') ? { r: [], e: spec.split('/').slice(0, 3).join('/') } : { r: [] };
  }

  private java(spec: string): { r: string[]; e?: string } {
    if (spec.endsWith('.*')) return { r: this.pkgFiles.get(spec.slice(0, -2)) ?? [] };
    let s = spec;
    for (let i = 0; i < 3 && s; i++) { const f = this.javaFq.get(s); if (f) return { r: [f] }; s = s.slice(0, Math.max(0, s.lastIndexOf('.'))); }
    return /^(java|javax|jdk|sun)\./.test(spec) ? { r: [] } : { r: [], e: spec.split('.').slice(0, 2).join('.') };
  }

  private rustModDir(rel: string): string {
    const b = posix.basename(rel);
    return /^(mod|lib|main)\.rs$/.test(b) ? posix.dirname(rel) : posix.join(posix.dirname(rel), b.replace(/\.rs$/, ''));
  }
  private rust(from: string, spec: string): { r: string[]; e?: string } {
    const tryRs = (p: string) => [`${p}.rs`, `${p}/mod.rs`].map((x) => posix.normalize(x)).find((x) => this.fileSet.has(x));
    if (spec.startsWith('mod:')) { const f = tryRs(posix.join(this.rustModDir(from), spec.slice(4))); return { r: f ? [f] : [] }; }
    const segs = spec.split('::').filter(Boolean); if (!segs.length) return { r: [] };
    let crateRoot = ''; let found = false;
    for (let d = posix.dirname(from); ; d = posix.dirname(d)) {
      const dd = d === '.' ? '' : d;
      if (this.fileSet.has(posix.join(dd, 'lib.rs')) || this.fileSet.has(posix.join(dd, 'main.rs'))) { crateRoot = dd; found = true; break; }
      if (d === '.' || d === '/' || d === '') break;
    }
    if (!found && this.fileSet.has('src/lib.rs')) crateRoot = 'src';
    let base = crateRoot; let rest = segs;
    if (segs[0] === 'crate') rest = segs.slice(1);
    else if (segs[0] === 'self') { base = this.rustModDir(from); rest = segs.slice(1); }
    else if (segs[0] === 'super') { base = posix.dirname(this.rustModDir(from)); rest = segs.slice(1); }
    for (let k = rest.length; k >= 1; k--) { const f = tryRs(posix.join(base, ...rest.slice(0, k))); if (f) return { r: [f] }; }
    if (['std', 'core', 'alloc', 'crate', 'self', 'super'].includes(segs[0])) return { r: [] };
    return { r: [], e: segs[0] };
  }

  private c(from: string, spec: string): { r: string[]; e?: string } {
    const angle = spec.startsWith('<'); const inner = angle ? spec.slice(1, -1) : spec;
    if (!angle) {
      for (const c of [posix.join(posix.dirname(from), inner), inner, `include/${inner}`, `src/${inner}`]) {
        const n = posix.normalize(c); if (this.fileSet.has(n)) return { r: [n] };
      }
    }
    const cands = (this.byBase.get(posix.basename(inner)) ?? []).filter((x) => x.endsWith(inner));
    if (cands.length === 1) return { r: cands };
    if (cands.length > 1 && !angle) {
      const score = (x: string) => { let i = 0; const a = x.split('/'), b = from.split('/'); while (a[i] && a[i] === b[i]) i++; return i; };
      return { r: [cands.sort((x, y) => score(y) - score(x))[0]] };
    }
    return { r: [] };
  }

  private cs(spec: string): { r: string[]; e?: string } {
    const f = this.nsFiles.get(spec);
    if (f) return { r: f.slice(0, 30) };
    return /^(System|Microsoft)\b/.test(spec) ? { r: [] } : { r: [], e: spec.split('.').slice(0, 2).join('.') };
  }

  private rb(from: string, spec: string): { r: string[]; e?: string } {
    const withExt = (p: string) => (p.endsWith('.rb') ? p : p + '.rb');
    if (spec.startsWith('.')) { const f = posix.normalize(withExt(posix.join(posix.dirname(from), spec))); return { r: this.fileSet.has(f) ? [f] : [] }; }
    for (const c of [`lib/${spec}`, spec, `app/${spec}`]) if (this.fileSet.has(withExt(c))) return { r: [withExt(c)] };
    return /^(json|set|yaml|fileutils|optparse|time|date|net\/http|uri|open3|securerandom|logger|erb|csv|digest|tempfile|pathname|forwardable|singleton|benchmark|bigdecimal|ostruct|stringio|socket|timeout|zlib)/.test(spec) ? { r: [] } : { r: [], e: spec.split('/')[0] };
  }
}
