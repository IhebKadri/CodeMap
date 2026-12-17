import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';

export interface GhRepo { owner: string; repo: string; ref?: string; url: string }

/** Strict parser: only github.com https repos, no shell metacharacters can survive. */
export function parseGitHub(input: string): GhRepo | undefined {
  let s = input.trim().replace(/\/+$/, '');
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/tree\/([^\s#?]+))?(?:[#?].*)?$/i) ?? s.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
  if (!m) return undefined;
  const [, owner, repoRaw, refRaw] = m; const repo = repoRaw.replace(/\.git$/, '');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo) || repo === '.' || repo === '..') return undefined;
  // /tree/<ref>/<subdir> — we can only know the first segment safely; branch names with slashes need the full ref
  let ref = refRaw; if (ref !== undefined) { ref = decodeURIComponent(ref); if (!/^[\w][\w./-]{0,99}$/.test(ref) || ref.includes('..')) return undefined; }
  return { owner, repo, ref, url: `https://github.com/${owner}/${repo}.git` };
}

const run = (args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal, cwd?: string) => new Promise<string>((resolve, reject) => {
  const p = execFile('git', args, { env, cwd, timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal }, (err, stdout, stderr) => {
    if (err) { const e = new Error((stderr || err.message).toString().slice(0, 600)) as Error & { code?: string | number }; e.code = (err as NodeJS.ErrnoException).code; reject(e); } else resolve(stdout.toString());
  });
  p.stdin?.end();
});

export class GitAuthError extends Error {}
export class GitMissingError extends Error {}

export async function cloneRepo(r: GhRepo, destRoot: string, token: string | undefined, signal?: AbortSignal): Promise<string> {
  const name = `${r.owner}__${r.repo}${r.ref ? '@' + r.ref.replace(/[^\w.-]/g, '_') : ''}`;
  const dest = path.join(destRoot, name);
  if (path.dirname(dest) !== path.resolve(destRoot) && path.dirname(path.resolve(dest)) !== path.resolve(destRoot)) throw new Error('Invalid destination');
  await fs.promises.mkdir(destRoot, { recursive: true });
  try { const st = await fs.promises.stat(path.join(dest, '.git')); if (Date.now() - st.mtimeMs < 60 * 60_000) return dest; } catch { /* not cloned yet */ }
  await fs.promises.rm(dest, { recursive: true, force: true });
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GCM_INTERACTIVE: 'never' };
  if (token) { // via environment, never argv, so it is not visible in process listings
    env.GIT_CONFIG_COUNT = '1'; env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
    env.GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + Buffer.from(`x-access-token:${token}`).toString('base64');
  }
  // Full-ish history without downloading every old file version: enables churn/hotspot analysis. Falls back to a plain shallow clone.
  const base = ['clone', '--single-branch', '--no-tags', '--no-recurse-submodules', '-c', 'core.symlinks=false', '-c', 'protocol.file.allow=never', ...(r.ref ? ['--branch', r.ref] : [])];
  const attempts = [[...base, '--depth', '1000', '--filter=blob:none', '--', r.url, dest], [...base, '--depth', '1', '--', r.url, dest]];
  for (let i = 0; i < attempts.length; i++) {
    try { await run(attempts[i], env, signal); break; }
    catch (e) {
      await fs.promises.rm(dest, { recursive: true, force: true }).catch(() => undefined);
      const err = e as Error & { code?: string | number };
      if (err.code === 'ENOENT') throw new GitMissingError('Git is not installed or not on PATH. Install Git to open GitHub repositories.');
      if (/Authentication failed|could not read Username|Repository not found|403|401|terminal prompts disabled/i.test(err.message)) throw new GitAuthError(err.message);
      if (signal?.aborted || i === attempts.length - 1) throw new Error(`git clone failed: ${err.message}`);
    }
  }
  return dest;
}
