import { execFile } from 'child_process';

export class NotGitError extends Error {}
export type DiffMode = 'working' | 'branch' | 'last';
export interface ChangedFile { path: string; status: 'A' | 'M' | 'D' | 'R'; oldPath?: string; /** changed line ranges in the new version (1-based, inclusive); empty = unknown/whole file */ ranges: [number, number][]; untracked?: boolean }
export interface DiffResult { mode: DiffMode; baseLabel: string; files: ChangedFile[] }
export interface Churn { commits: number; authors: number; last: number; recent90: number }
export interface ChurnResult { files: Map<string, Churn>; commits: number; shallow: boolean; days: number }

const EMPTY_TREE = '4b825dc642cb6eb9a060544403d4d9fd7dd2da6c';
const run = (args: string[], cwd: string, signal?: AbortSignal) => new Promise<string>((resolve, reject) => {
  execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, maxBuffer: 128 * 1024 * 1024, timeout: 90_000, windowsHide: true, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } },
    (e, out, err) => (e ? reject(Object.assign(new Error((err || e.message).toString().trim().slice(0, 400)), { code: (e as NodeJS.ErrnoException).code })) : resolve(out.toString())));
});
const tryRun = async (args: string[], cwd: string) => { try { return (await run(args, cwd)).trim(); } catch { return undefined; } };

export async function isGitRepo(root: string): Promise<boolean> { return (await tryRun(['rev-parse', '--is-inside-work-tree'], root)) === 'true'; }
export async function headSha(root: string): Promise<string | undefined> { return tryRun(['rev-parse', 'HEAD'], root); }

export function parseNameStatusZ(out: string): ChangedFile[] {
  const t = out.split('\0'); const res: ChangedFile[] = []; let i = 0;
  while (i < t.length) {
    const st = t[i++]; if (!st) continue; const c = st[0];
    if (c === 'R' || c === 'C') { const old = t[i++]; const nw = t[i++]; if (nw) res.push({ path: nw, status: c === 'R' ? 'R' : 'A', oldPath: c === 'R' ? old : undefined, ranges: [] }); }
    else { const p = t[i++]; if (p) res.push({ path: p, status: c === 'A' ? 'A' : c === 'D' ? 'D' : 'M', ranges: [] }); }
  }
  return res;
}

/** Parse `git diff -U0 --no-prefix` into changed line ranges in the NEW file. */
export function parseUnifiedZero(out: string): Map<string, [number, number][]> {
  const res = new Map<string, [number, number][]>(); let cur: string | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ ')) { const p = line.slice(4).replace(/\t.*$/, '').replace(/^"|"$/g, ''); cur = p === '/dev/null' ? undefined : p; continue; }
    if (!cur || !line.startsWith('@@')) continue;
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/); if (!m) continue;
    const start = parseInt(m[1], 10); const len = m[2] === undefined ? 1 : parseInt(m[2], 10);
    const arr = res.get(cur) ?? []; arr.push(len === 0 ? [Math.max(1, start), Math.max(1, start)] : [start, start + len - 1]); res.set(cur, arr);
  }
  return res;
}

async function defaultBase(root: string): Promise<{ ref: string; label: string }> {
  const sym = await tryRun(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root);
  const cands = [sym, 'origin/main', 'origin/master', 'main', 'master', 'develop'].filter(Boolean) as string[];
  for (const c of cands) {
    if (!(await tryRun(['rev-parse', '--verify', '--quiet', c], root))) continue;
    const mb = await tryRun(['merge-base', 'HEAD', c], root); if (mb) return { ref: mb, label: `${c} (merge-base ${mb.slice(0, 7)})` };
  }
  throw new Error('Could not find a base branch (tried origin/main, origin/master, main, master, develop). Use "uncommitted changes" instead.');
}

export async function diffFiles(root: string, mode: DiffMode, signal?: AbortSignal): Promise<DiffResult> {
  if (!(await isGitRepo(root))) throw new NotGitError('This folder is not inside a git repository, so there is no diff to analyze.');
  const hasHead = !!(await tryRun(['rev-parse', '--verify', '--quiet', 'HEAD'], root));
  let base: string; let label: string; let tip: string[] = [];
  if (mode === 'working') { base = hasHead ? 'HEAD' : EMPTY_TREE; label = 'uncommitted changes (working tree vs HEAD)'; }
  else if (mode === 'branch') { if (!hasHead) throw new Error('This repository has no commits yet.'); const b = await defaultBase(root); base = b.ref; label = `changes since ${b.label}, including uncommitted work`; }
  else { if (!hasHead) throw new Error('This repository has no commits yet.'); const parent = await tryRun(['rev-parse', '--verify', '--quiet', 'HEAD~1'], root); base = parent ?? EMPTY_TREE; tip = ['HEAD']; label = `last commit (${(await tryRun(['rev-parse', '--short', 'HEAD'], root)) ?? 'HEAD'})`; }
  const common = ['--relative', '--find-renames', '--no-ext-diff'];
  const [ns, hunks] = await Promise.all([run(['diff', base, ...tip, '--name-status', '-z', ...common], root, signal), run(['diff', base, ...tip, '-U0', '--no-color', '--no-prefix', ...common], root, signal)]);
  const files = parseNameStatusZ(ns); const ranges = parseUnifiedZero(hunks);
  for (const f of files) f.ranges = f.status === 'D' ? [] : ranges.get(f.path) ?? [];
  if (mode !== 'last') {
    const un = (await run(['ls-files', '--others', '--exclude-standard', '-z'], root, signal)).split('\0').filter(Boolean);
    for (const p of un) if (!files.some((f) => f.path === p)) files.push({ path: p, status: 'A', ranges: [], untracked: true });
  }
  return { mode, baseLabel: label, files };
}

/** Commit counts per file over the last `days` days. */
export async function fileChurn(root: string, days = 365, signal?: AbortSignal): Promise<ChurnResult> {
  if (!(await isGitRepo(root))) throw new NotGitError('Not a git repository.');
  const shallow = (await tryRun(['rev-parse', '--is-shallow-repository'], root)) === 'true';
  const out = await run(['log', `--since=${days}.days.ago`, '--no-merges', '--name-only', '--relative', '--pretty=format:%x1e%an%x1f%at', '-n', '20000', '--', '.'], root, signal);
  const files = new Map<string, Churn & { set: Set<string> }>(); const now = Date.now() / 1000; let commits = 0;
  for (const block of out.split('\x1e')) {
    if (!block.trim()) continue; const lines = block.split('\n'); const [author, ts] = lines[0].split('\x1f'); const t = parseInt(ts, 10) || 0; commits++;
    for (const f of lines.slice(1)) {
      if (!f.trim()) continue; const c = files.get(f) ?? files.set(f, { commits: 0, authors: 0, last: 0, recent90: 0, set: new Set() }).get(f)!;
      c.commits++; c.set.add(author); c.last = Math.max(c.last, t); if (now - t < 90 * 86400) c.recent90++;
    }
  }
  const res = new Map<string, Churn>(); for (const [f, c] of files) res.set(f, { commits: c.commits, authors: c.set.size, last: c.last, recent90: c.recent90 });
  return { files: res, commits, shallow, days };
}
