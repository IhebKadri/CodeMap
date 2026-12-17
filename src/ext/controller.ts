import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { indexProject } from '../core/indexer';
import { SearchIndex } from '../core/search';
import { ask, Turn } from '../core/ask';
import { ProjectGraph } from '../core/types';
import { LlmError } from '../llm/client';
import { PRESETS } from '../llm/presets';
import { generateDocs } from '../docs/docgen';
import { cloneRepo, GitAuthError, GitMissingError, parseGitHub } from './github';
import { keyName, listModelsFor, Resolved, resolveBackend } from './llm';
import { fileDescription, fileRoles, roleText, symDescription, thresholds } from '../core/describe';
import { blastRadius, impactMarkdown, ImpactResult } from '../core/impact';
import { diffFiles, fileChurn, NotGitError, headSha, ChurnResult } from '../core/git';
import { prImpact, prMarkdown } from '../core/prImpact';
import { analyzeHealth, healthMarkdown, HealthReport } from '../core/health';
import { buildTour, Tour, tourHits, tourMarkdown } from '../core/tour';
import { DetailPayload, FindItem, GraphPayload, ImpactPayload, Neighbor, SymPayload, ToHost, ToWeb } from './protocol';

interface Session { root: string; graph: ProjectGraph; search: SearchIndex; isWorkspace: boolean }
const NOISE = /[\\/](node_modules|\.git|dist|out|build|target|__pycache__|\.venv|codemap-docs)[\\/]/;
const RELEVANT_REINDEX = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|pyi|go|java|rs|c|h|cpp|cc|cxx|hpp|hh|cs|rb|json|toml|ya?ml|md|markdown|rst|txt|gitignore|mod|sum|gradle|xml|lock)$/i;

export class Controller implements vscode.Disposable {
  private panel?: vscode.WebviewPanel; private session?: Session; private history: Turn[] = [];
  private abort?: AbortController; private resolved?: Resolved; private watcher?: vscode.FileSystemWatcher;
  private timer?: NodeJS.Timeout; private indexing = false; private pending = false;
  private lastImpact?: { md: string; name: string }; private health?: { report: HealthReport; sha?: string }; private tour?: Tour; private tourAi = new Map<string, string>(); private tourAbort?: AbortController;
  private summaries: Record<string, string> = {}; private status: vscode.StatusBarItem; private disposables: vscode.Disposable[] = [];

  constructor(private ctx: vscode.ExtensionContext) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    this.status.command = 'codemap.open'; this.status.text = '$(type-hierarchy) CodeMap'; this.status.tooltip = 'Open CodeMap graph'; this.status.show();
    try { this.summaries = JSON.parse(fs.readFileSync(path.join(ctx.globalStorageUri.fsPath, 'summaries.json'), 'utf8')); } catch { /* none yet */ }
    this.disposables.push(this.status,
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('codemap.llm')) void this.refreshAi(); }),
      ctx.secrets.onDidChange((e) => { if (e.key.startsWith('codemap.apiKey.')) void this.refreshAi(); }));
  }
  dispose() { this.abort?.abort(); this.watcher?.dispose(); clearTimeout(this.timer); this.panel?.dispose(); this.disposables.forEach((d) => d.dispose()); }

  private static readonly DOCS_MARKER = '<!-- codemap-ai:generated -->';

  private static isCodeMapGeneratedDoc(text: string): boolean {
    return text.includes(Controller.DOCS_MARKER)
      || text.includes('Generated with [CodeMap AI]')
      || /^# .+ - codebase guide$/m.test(text)
      || /^# .+ — codebase guide$/m.test(text);
  }

  private cfg() { return vscode.workspace.getConfiguration('codemap'); }
  private post(m: ToWeb) { void this.panel?.webview.postMessage(m); }
  private storage(...p: string[]) { return path.join(this.ctx.globalStorageUri.fsPath, ...p); }

  private resolveDocsOutDir(session: Session, configured: string): string | undefined {
    const fallback = 'codemap-docs';
    const raw = (configured || fallback).trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
    const rel = raw || fallback;
    if (path.isAbsolute(rel) || rel.split('/').some((seg) => seg === '..' || seg === '')) {
      void vscode.window.showErrorMessage('CodeMap: codemap.docs.outputDir must be a safe relative folder path inside the project.');
      return undefined;
    }
    if (rel === '.' || rel === './') {
      void vscode.window.showErrorMessage('CodeMap: codemap.docs.outputDir cannot be the project root. Use a subfolder such as "codemap-docs".');
      return undefined;
    }
    if (!session.isWorkspace) return this.storage('docs', session.graph.name);
    const root = path.resolve(session.root);
    const outDir = path.resolve(root, rel);
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (outDir === root || !outDir.startsWith(rootPrefix)) {
      void vscode.window.showErrorMessage('CodeMap: codemap.docs.outputDir must stay inside the selected project folder.');
      return undefined;
    }
    return outDir;
  }

  private async safeWriteGeneratedFile(filePath: string, content: string): Promise<void> {
    try {
      const existing = await fs.promises.readFile(filePath, 'utf8');
      const isReadme = path.basename(filePath).toLowerCase() === 'readme.md';
      if (isReadme && !Controller.isCodeMapGeneratedDoc(existing)) {
        throw new Error(`Refusing to overwrite existing ${path.basename(filePath)} that was not created by CodeMap. Choose a different docs output folder.`);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, content, 'utf8');
  }

  private async refreshAi() { this.resolved = await resolveBackend(this.ctx.secrets, this.resolved); this.post({ type: 'ai', data: this.resolved.state }); }

  // ---------- opening projects ----------
  async openWorkspace(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? []; let root: string | undefined;
    if (folders.length === 1) root = folders[0].uri.fsPath;
    else if (folders.length > 1) root = (await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath })), { placeHolder: 'Which folder?' }))?.description;
    else root = (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: 'Analyze this folder' }))?.[0]?.fsPath;
    if (root) await this.load(root, folders.some((f) => f.uri.fsPath === root));
  }
  async openGitHub(): Promise<void> {
    const input = await vscode.window.showInputBox({ title: 'Open GitHub repository', prompt: 'owner/repo or a github.com URL (add /tree/<branch> for a branch)', placeHolder: 'e.g. expressjs/express', validateInput: (v) => (v && !parseGitHub(v) ? 'Enter owner/repo or a github.com URL' : undefined) });
    if (!input) return; const repo = parseGitHub(input); if (!repo) return;
    const dest = this.storage('repos');
    try {
      const root = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Cloning ${repo.owner}/${repo.repo}…`, cancellable: true }, async (_p, tok) => {
        const ctl = new AbortController(); tok.onCancellationRequested(() => ctl.abort());
        try { return await cloneRepo(repo, dest, undefined, ctl.signal); }
        catch (e) {
          if (!(e instanceof GitAuthError)) throw e;
          const pick = await vscode.window.showInformationMessage(
            'This repository could not be cloned anonymously. If it is private, CodeMap can sign in with GitHub to clone it. The GitHub token is used only for this clone and is not stored by CodeMap.',
            'Sign in with GitHub',
            'Cancel'
          );
          if (pick !== 'Sign in with GitHub') throw new Error('Cancelled');
          const session = await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
          return await cloneRepo(repo, dest, session.accessToken, ctl.signal);
        }
      });
      await this.load(root, false);
    } catch (e) {
      const msg = (e as Error).message; if (msg === 'Cancelled' || /abort/i.test(msg)) return;
      void vscode.window.showErrorMessage(e instanceof GitMissingError ? msg : `CodeMap: ${msg}`);
    }
  }
  async clearRepos(): Promise<void> {
    await fs.promises.rm(this.storage('repos'), { recursive: true, force: true }); await fs.promises.rm(this.storage('index'), { recursive: true, force: true });
    void vscode.window.showInformationMessage('CodeMap: cleared cloned repositories and index caches.');
  }

  private async runIndex(root: string, onProgress?: (m: string, p: number) => void, signal?: AbortSignal): Promise<ProjectGraph> {
    const c = this.cfg();
    const id = crypto.createHash('sha1').update(root).digest('hex').slice(0, 16);
    const g = await indexProject({
      root,
      wasmDir: path.join(this.ctx.extensionPath, 'dist', 'wasm'),
      cachePath: this.storage('index', `${id}.json`),
      maxFileBytes: Math.max(10, c.get<number>('index.maxFileSizeKB', 512)) * 1024,
      maxFiles: Math.max(100, c.get<number>('index.maxFiles', 8000)),
      extraIgnore: c.get<string[]>('index.exclude', []),
      onProgress,
      signal,
    });
    for (const f of g.files.values()) if (this.summaries[f.hash]) f.summary = this.summaries[f.hash];
    this.pruneSummaries(g);
    return g;
  }

  private pruneSummaries(g?: ProjectGraph): void {
    const keys = Object.keys(this.summaries);
    const MAX = 4000;
    if (keys.length <= MAX) return;
    const keep = new Set(g ? [...g.files.values()].map((f) => f.hash) : []);
    for (const key of keys) {
      if (keep.has(key)) continue;
      delete this.summaries[key];
      if (Object.keys(this.summaries).length <= MAX) break;
    }
  }

  async load(root: string, isWorkspace: boolean): Promise<void> {
    let g: ProjectGraph;
    try {
      g = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'CodeMap: analyzing code', cancellable: true }, async (p, tok) => {
        const ctl = new AbortController(); tok.onCancellationRequested(() => ctl.abort()); let last = 0;
        return this.runIndex(root, (m, pct) => { p.report({ message: m, increment: pct - last }); last = pct; }, ctl.signal);
      });
    } catch (e) { if (!/aborted/.test((e as Error).message)) void vscode.window.showErrorMessage(`CodeMap: indexing failed — ${(e as Error).message}`); return; }
    if (!g.files.size) { void vscode.window.showWarningMessage('CodeMap found no supported source files (TypeScript/JavaScript, Python, Go, Java, Rust, C/C++, C#, Ruby) in this folder.'); return; }
    this.session = { root, graph: g, search: new SearchIndex(g), isWorkspace }; this.history = []; this.health = undefined; this.tour = undefined; this.tourAi.clear(); this.lastImpact = undefined;
    if (g.stats.truncated) void vscode.window.showWarningMessage(`CodeMap indexed the first ${g.stats.scanned} files. Raise "codemap.index.maxFiles" or add "codemap.index.exclude" patterns for the rest.`);
    this.watch(); this.status.text = `$(type-hierarchy) CodeMap: ${g.name}`;
    await this.ensurePanel(); await this.refreshAi(); this.postGraph();
  }

  private watch() {
    this.watcher?.dispose(); this.watcher = undefined;
    const s = this.session;
    if (!s?.isWorkspace) return;
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(s.root, '**/*'));
    const kick = (u: vscode.Uri) => {
      if (NOISE.test(u.fsPath)) return;
      const base = path.basename(u.fsPath);
      if (base && !RELEVANT_REINDEX.test(base) && base !== '.gitignore') return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.incremental(), 2500);
    };
    this.watcher.onDidChange(kick);
    this.watcher.onDidCreate(kick);
    this.watcher.onDidDelete(kick);
  }
  async incremental(): Promise<void> {
    const s = this.session; if (!s) return;
    if (this.indexing) { this.pending = true; return; }
    this.indexing = true; this.status.text = '$(sync~spin) CodeMap: updating...';
    try {
      const g = await this.runIndex(s.root); this.session = { ...s, graph: g, search: new SearchIndex(g) }; this.tour = undefined; this.postGraph();
    } catch { /* keep the old graph */ }
    finally { this.indexing = false; this.status.text = `$(type-hierarchy) CodeMap: ${this.session?.graph.name ?? ''}`; if (this.pending) { this.pending = false; void this.incremental(); } }
  }
  async reindex(): Promise<void> { if (this.session) await this.load(this.session.root, this.session.isWorkspace); else await this.openWorkspace(); }

  // ---------- webview ----------
  private async ensurePanel(): Promise<void> {
    if (this.panel) { this.panel.reveal(undefined, true); return; }
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel('codemap', 'CodeMap', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] });
    this.panel = panel; panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'icon.svg');
    const nonce = crypto.randomBytes(16).toString('base64'); const w = panel.webview;
    const js = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js')); const css = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    w.html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${w.cspSource} data:; font-src ${w.cspSource};">
<link rel="stylesheet" href="${css}"><title>CodeMap</title></head><body>
<div id="app"><header id="bar"><button id="bPanels" title="Show/hide the side panel (p)" aria-label="Toggle side panel">☰</button><strong id="title">CodeMap</strong>
<div id="searchWrap"><input id="search" type="search" placeholder="Find a file or function  ( / )" aria-label="Find a file or function" autocomplete="off" spellcheck="false"><div id="results" role="listbox"></div></div>
<div class="grp seg" role="group" aria-label="Layout"><button id="lyLayers" title="Layers: users above what they use (1)">Layers</button><button id="lyTree" title="Folder tree (2)">Tree</button><button id="lyGroups" title="Folders as boxes (3)">Groups</button></div>
<div class="grp"><button id="bBack" title="Back ([)" aria-label="Back">‹</button><button id="bFwd" title="Forward (])" aria-label="Forward">›</button><button id="bFit" title="Fit graph (f)">Fit</button><button id="bClear" title="Clear highlight (Esc)">Clear</button></div>
<div class="grp"><div class="menuWrap"><button id="bImpact" title="Blast radius and PR impact (b)">Impact ▾</button><div id="impactMenu" class="menu" hidden></div></div><button id="bTour" title="Guided onboarding tour">Tour</button><button id="bChat" title="Show/hide the chat">Chat</button><button id="bDocs">Docs</button><button id="bRefresh" title="Re-index">Refresh</button><button id="bHelp" title="How to read this map (?)" aria-label="Help">?</button><button id="bAi" class="chip"></button></div></header>
<div id="crumbs" aria-label="Location"></div>
<main><aside id="side"><div class="tabs" role="tablist"><button id="t_explorer" role="tab">Explorer</button><button id="t_filters" role="tab">Filters</button><button id="t_style" role="tab">Style</button><button id="t_health" role="tab">Health</button></div>
<div id="pExplorer" class="pane" role="tabpanel"></div><div id="pFilters" class="pane" role="tabpanel" hidden></div><div id="pStyle" class="pane" role="tabpanel" hidden></div><div id="pHealth" class="pane" role="tabpanel" hidden></div></aside>
<div id="sideSplit" class="split" role="separator" aria-orientation="vertical"></div>
<section id="graphWrap"><div id="cy" role="img" aria-label="Code graph"></div><div id="legend"></div><button id="stats" title="Open filters"></button>
<div id="tip" hidden></div><div id="impact" hidden></div><div id="tour" hidden></div><div id="busy" hidden></div><div id="detail" hidden></div><div id="help" hidden></div><div id="toast" hidden></div>
<div id="empty" hidden><p>No files match the current filters.</p><button id="bResetEmpty" class="primary">Reset filters</button></div></section>
<div id="split" class="split" role="separator" aria-orientation="vertical" tabindex="0"></div>
<aside id="chat"><div id="msgs" aria-live="polite"></div><div id="suggest"></div>
<form id="composer"><textarea id="q" rows="2" placeholder="Ask anything about this codebase…" aria-label="Question"></textarea><div class="row"><button type="button" id="bNew" title="Start a new conversation">New chat</button><button type="submit" id="bSend">Ask</button></div></form></aside></main></div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
    panel.webview.onDidReceiveMessage((m) => void this.onMessage(m as ToHost), undefined, this.disposables);
    panel.onDidDispose(() => { this.abort?.abort(); this.panel = undefined; });
  }

  private postGraph() {
    const s = this.session; if (!s) return; const g = s.graph; const th = thresholds(g);
    const data: GraphPayload = {
      name: g.name, entry: g.entryPoints, ai: this.resolved?.state ?? { ready: false, label: '', provider: '' },
      files: [...g.files.values()].map((f) => ({ id: f.id, lang: f.lang, loc: f.loc, rank: f.rank, module: f.module, imports: f.imports.length, importedBy: f.importedBy.length, symbols: f.symbols.length, desc: fileDescription(f, g, th), roles: fileRoles(f, g, th) })),
      edges: g.fileEdges.map((e) => ({ s: e.s, t: e.t, type: e.type === 'calls' ? 'calls' : 'imports', w: e.w })),
      modules: g.modules.map((m) => ({ id: m.id, files: m.files.length })),
      stats: { files: g.files.size, loc: [...g.files.values()].reduce((a, f) => a + f.loc, 0), langs: g.langs, truncated: g.stats.truncated, ms: g.stats.ms },
    };
    this.post({ type: 'graph', data });
  }

  private abs(fileId: string): string | undefined {
    const s = this.session; if (!s || !s.graph.files.has(fileId)) return undefined;
    const p = path.resolve(s.root, fileId); return p.startsWith(path.resolve(s.root) + path.sep) ? p : undefined;
  }
  private readFile = (rel: string): string | undefined => {
    const p = this.abs(rel); if (!p) return undefined;
    try { if (fs.statSync(p).size > 2e6) return undefined; return fs.readFileSync(p, 'utf8'); } catch { return undefined; }
  };

  private async onMessage(m: ToHost): Promise<void> {
    if (!m || typeof m !== 'object') return; const s = this.session;
    switch (m.type) {
      case 'ready': if (s) { await this.refreshAi(); this.postGraph(); } break;
      case 'cancel': this.abort?.abort(); break;
      case 'resetChat': this.history = []; break;
      case 'open': if (typeof m.fileId === 'string') await this.openFile(m.fileId, typeof m.line === 'number' ? m.line : undefined); break;
      case 'expand': if (s && typeof m.fileId === 'string' && s.graph.files.has(m.fileId)) this.post({ type: 'symbols', data: this.symbolsFor(m.fileId) }); break;
      case 'detail': if (s && typeof m.fileId === 'string') { const d = this.detail(m.fileId, typeof m.symId === 'string' ? m.symId : undefined); if (d) this.post({ type: 'detail', data: d }); } break;
      case 'find': if (s && typeof m.q === 'string') this.post({ type: 'found', seq: m.seq, items: this.find(m.q.slice(0, 100)) }); break;
      case 'ask': if (typeof m.q === 'string' && m.q.trim() && typeof m.id === 'number') await this.handleAsk(m.id, m.q.trim().slice(0, 2000)); break;
      case 'impact': if (s) this.runImpact(typeof m.fileId === 'string' ? m.fileId : undefined, typeof m.symId === 'string' ? m.symId : undefined); break;
      case 'prImpact': if (s && ['working', 'branch', 'last'].includes(m.mode)) await this.runPrImpact(m.mode); break;
      case 'health': if (s) await this.runHealth(!!m.force); break;
      case 'tour': if (s) this.runTour(); break;
      case 'copyText': if (typeof m.text === 'string' && m.text.length < 2000) { await vscode.env.clipboard.writeText(m.text); this.notice('info', 'Copied to the clipboard.'); } break;
      case 'tourExplain': if (s && typeof m.stopId === 'string') await this.explainStop(m.stopId); break;
      case 'export': if (s && ['impact', 'health', 'tour'].includes(m.what)) await this.exportDoc(m.what, m.how === 'save' ? 'save' : 'copy'); break;
      case 'command': {
        const map: Record<string, string> = { configure: 'codemap.configureAi', selectModel: 'codemap.selectModel', docs: 'codemap.generateDocs', reindex: 'codemap.reindex', openRepo: 'codemap.openGitHub', setKey: 'codemap.setApiKey' };
        if (map[m.name]) await vscode.commands.executeCommand(map[m.name]); break;
      }
    }
  }

  private async openFile(fileId: string, line?: number) {
    const p = this.abs(fileId); if (!p) return;
    const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
    await vscode.window.showTextDocument(vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(pos, pos), preserveFocus: false });
  }

  private symbolsFor(fileId: string): SymPayload {
    const g = this.session!.graph; const f = g.files.get(fileId)!; const edges: SymPayload['edges'] = []; const seen = new Set<string>();
    const syms = f.symbols.slice(0, 400);
    for (const sy of syms) for (const e of [...(g.symOut.get(sy.id) ?? []), ...(g.symIn.get(sy.id) ?? [])]) {
      if (e.type === 'imports') continue; const k = `${e.s}>${e.t}:${e.type}`; if (seen.has(k) || edges.length > 800) continue; seen.add(k);
      edges.push({ s: e.s, t: e.t, type: e.type as 'calls' | 'extends', conf: e.conf });
    }
    return { fileId, symbols: syms.map((x) => ({ id: x.id, name: x.name, qname: x.qname, kind: x.kind, line: x.line, exported: x.exported, desc: symDescription(x, g) })), edges };
  }

  private detail(fileId: string, symId?: string): DetailPayload | undefined {
    const g = this.session?.graph; const f = g?.files.get(fileId); if (!g || !f) return undefined;
    const sn = (id: string): Neighbor => { const x = g.symbols.get(id)!; return { id: x.id, label: `${x.qname}  ·  ${x.fileId.split('/').pop()}:${x.line}`, kind: 'symbol' }; };
    const fn = (id: string): Neighbor => ({ id, label: id, kind: 'file' });
    const th = thresholds(g); const src = this.readFile(fileId);
    const pct = (n: number, arr: number[]) => Math.max(1, Math.round(100 - (arr.filter((x) => x > n).length / Math.max(1, arr.length)) * 100));
    if (symId) {
      const s = g.symbols.get(symId); if (!s) return undefined;
      const outs = g.symOut.get(symId) ?? []; const ins = g.symIn.get(symId) ?? [];
      const code = src ? src.split('\n').slice(s.line - 1, Math.min(s.endLine, s.line + 34)).join('\n').slice(0, 2400) : undefined;
      const badges = [{ label: s.kind, hint: 'What kind of symbol this is' }, { label: s.exported ? 'public' : 'internal', hint: s.exported ? 'Visible outside its file/class' : 'Only used inside its file/class' }];
      if (!ins.some((e) => e.type === 'calls') && s.exported && ['function', 'method'].includes(s.kind)) badges.push({ label: 'no callers found', hint: 'No call to this was found in the indexed code (could be an entry point, callback or dynamic use)' });
      return { ref: symId, title: s.qname, subtitle: `${s.kind} in ${s.fileId}:${s.line}`, signature: s.signature, doc: s.doc || undefined, purpose: symDescription(s, g), badges,
        metrics: [{ label: 'Lines', value: String(s.endLine - s.line + 1) }, { label: 'Calls', value: String(outs.filter((e) => e.type === 'calls').length) }, { label: 'Called by', value: String(ins.filter((e) => e.type === 'calls').length) }],
        code, codeLang: f.lang, fileId, line: s.line,
        groups: [
          { title: 'Calls', items: outs.filter((e) => e.type === 'calls').slice(0, 12).map((e) => sn(e.t)) },
          { title: 'Called by', items: ins.filter((e) => e.type === 'calls').slice(0, 12).map((e) => sn(e.s)) },
          { title: 'Extends / extended by', items: [...outs.filter((e) => e.type === 'extends').map((e) => sn(e.t)), ...ins.filter((e) => e.type === 'extends').map((e) => sn(e.s))].slice(0, 8) },
        ].filter((x) => x.items.length) };
    }
    const roles = fileRoles(f, g, th); const ranks = [...g.files.values()].map((x) => x.rank);
    const inMods = [...new Set(f.importedBy.map((i) => g.files.get(i)!.module))].slice(0, 10);
    return { ref: fileId, title: fileId, subtitle: `${f.lang} · module ${f.module}`, summary: f.summary, doc: f.headerDoc || undefined, purpose: fileDescription(f, g, th), fileId, external: f.external.slice(0, 10), modules: inMods,
      badges: roles.map((r) => ({ label: r, hint: roleText(r) })),
      metrics: [{ label: 'Lines', value: String(f.loc) }, { label: 'Symbols', value: String(f.symbols.length) }, { label: 'Imports', value: String(f.imports.length) }, { label: 'Imported by', value: String(f.importedBy.length) }, { label: 'Importance', value: `top ${pct(f.rank, ranks)}%` }],
      members: f.symbols.slice(0, 60).map((x) => ({ id: x.id, name: x.name, kind: x.kind, line: x.line, sig: x.signature, desc: symDescription(x, g), exported: x.exported })),
      groups: [{ title: 'Imports', items: f.imports.slice(0, 14).map(fn) }, { title: 'Imported by', items: f.importedBy.slice(0, 14).map(fn) }].filter((x) => x.items.length) };
  }

  private find(q: string): FindItem[] {
    const g = this.session?.graph; const needle = q.trim().toLowerCase(); if (!g || needle.length < 2) return [];
    const out: { it: FindItem; sc: number }[] = [];
    for (const f of g.files.values()) { const l = f.id.toLowerCase(); const i = l.indexOf(needle); if (i >= 0) out.push({ sc: (l.split('/').pop()!.startsWith(needle) ? 3 : l.split('/').pop()!.includes(needle) ? 2 : 1) + f.rank, it: { ref: f.id, kind: 'file', label: f.id.split('/').pop()!, sub: f.id, fileId: f.id } }); }
    for (const s of g.symbols.values()) { const l = s.name.toLowerCase(); if (l.includes(needle)) out.push({ sc: (l === needle ? 4 : l.startsWith(needle) ? 2.5 : 1.5) + (s.exported ? 0.3 : 0), it: { ref: s.id, kind: 'symbol', label: s.qname, sub: `${s.kind} · ${s.fileId}:${s.line}`, fileId: s.fileId } }); }
    return out.sort((a, b) => b.sc - a.sc).slice(0, 12).map((x) => x.it);
  }

  // ---------- Q&A ----------
  async handleAsk(id: number, q: string): Promise<void> {
    const s = this.session; if (!s) return;
    this.abort?.abort(); const ctl = new AbortController(); this.abort = ctl;
    this.post({ type: 'askStart', id });
    this.resolved = await resolveBackend(this.ctx.secrets, this.resolved);
    let buf = ''; let timer: NodeJS.Timeout | undefined;
    const flush = () => { timer = undefined; if (buf) { this.post({ type: 'token', id, text: buf }); buf = ''; } };
    try {
      const res = await ask(q, this.history, { graph: s.graph, search: s.search, backend: this.resolved.backend, readFile: this.readFile, ctxTokens: this.resolved.ctxTokens, redact: this.cfg().get<boolean>('privacy.redactSecrets', true) }, {
        onRetrieved: (r) => this.post({ type: 'retrieved', id, ...r }),
        onToken: (t) => { buf += t; timer ??= setTimeout(flush, 40); },
        onStatus: (t) => this.post({ type: 'status', id, text: t }),
        onReset: () => { buf = ''; this.post({ type: 'reset', id }); },
      }, ctl.signal);
      clearTimeout(timer); flush();
      if (!res.error) { this.history.push({ q, a: res.answer }); this.history = this.history.slice(-6); }
      this.post({ type: 'answer', id, result: res });
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof LlmError && e.kind === 'aborted') this.post({ type: 'cancelled', id });
      else this.post({ type: 'failed', id, message: (e as Error).message });
    }
  }
  async askAbout(): Promise<void> {
    const ed = vscode.window.activeTextEditor; if (!this.session) await this.openWorkspace(); if (!this.session) return; await this.ensurePanel();
    const sel = ed && !ed.selection.isEmpty ? ed.document.getText(ed.selection).slice(0, 300) : ed ? ed.document.getText(ed.document.getWordRangeAtPosition(ed.selection.active) ?? new vscode.Range(0, 0, 0, 0)) : '';
    if (sel.trim()) this.post({ type: 'prefill', text: `Explain \`${sel.trim().replace(/`/g, '').split('\n')[0]}\`: what does it do, what calls it, and what does it call?` });
  }

  // ---------- docs ----------
  async generateDocs(): Promise<void> {
    if (!this.session) { await this.openWorkspace(); if (!this.session) return; }
    const s = this.session; const c = this.cfg(); this.resolved = await resolveBackend(this.ctx.secrets, this.resolved);
    const maxAi = Math.max(5, c.get<number>('docs.maxAiFiles', 40)); const calls = Math.ceil(Math.min(maxAi, s.graph.files.size) / 4) + s.graph.modules.length + 1;
    const items: (vscode.QuickPickItem & { ai: boolean })[] = [{ label: '$(zap) Structure only', description: 'instant, no AI', detail: 'Overview, module pages, dependency diagrams, public API tables, entry points — all from static analysis.', ai: false }];
    if (this.resolved.backend) items.push({ label: '$(sparkle) Structure + AI summaries', description: `about ${calls} requests to ${this.resolved.state.label}`, detail: `Adds a written overview and a plain-English summary of each module and your ${maxAi} most central files. Cached, so re-runs are cheaper.`, ai: true });
    const pick = items.length === 1 ? items[0] : await vscode.window.showQuickPick(items, { title: 'Generate documentation', placeHolder: 'Choose how to generate' });
    if (!pick) return;
    const outDir = this.resolveDocsOutDir(s, c.get<string>('docs.outputDir', 'codemap-docs'));
    if (!outDir) return;
    try {
      const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'CodeMap: generating docs', cancellable: true }, async (p, tok) => {
        const ctl = new AbortController(); tok.onCancellationRequested(() => ctl.abort()); let last = 0;
        p.report({ message: 'Analysing code health…' });
        const health = this.health?.report ?? (await this.computeHealth().catch(() => undefined)); this.tour = buildTour(s.graph, { health });
        const extras = [{ file: 'TOUR.md', title: 'Onboarding tour', text: tourMarkdown(this.tour, Object.fromEntries(this.tourAi)) }, ...(health ? [{ file: 'HEALTH.md', title: 'Code health report', text: healthMarkdown(s.graph, health) }] : [])];
        return generateDocs(s.graph, { outDir, backend: pick.ai ? this.resolved?.backend : undefined, maxAiFiles: maxAi, cache: this.summaries, readFile: this.readFile, signal: ctl.signal, extras,
          onProgress: (m, pct) => { p.report({ message: m, increment: Math.max(0, pct - last) }); last = Math.max(last, pct); } });
      });
      this.pruneSummaries(s.graph);
      await fs.promises.mkdir(this.ctx.globalStorageUri.fsPath, { recursive: true });
      await fs.promises.writeFile(this.storage('summaries.json'), JSON.stringify(this.summaries));
      s.search = new SearchIndex(s.graph);
      const readme = vscode.Uri.file(path.join(outDir, 'README.md')); await vscode.commands.executeCommand('markdown.showPreview', readme);
      const note = res.notes.length ? ` (AI stopped early: ${res.notes[0].slice(0, 120)})` : '';
      void vscode.window.showInformationMessage(`CodeMap: wrote ${res.written.length} documentation files${note}.`, 'Reveal folder').then((a) => { if (a) void vscode.commands.executeCommand('revealFileInOS', readme); });
    } catch (e) { if (!/Cancelled|abort/i.test((e as Error).message)) void vscode.window.showErrorMessage(`CodeMap: documentation failed — ${(e as Error).message}`); }
  }

  // ---------- impact / health / tour ----------
  private notice(level: 'info' | 'warn' | 'error', text: string) { this.post({ type: 'notice', level, text }); }
  private impactPayload(g: ProjectGraph, r: ImpactResult, kind: 'node' | 'pr', title: string, subtitle: string, pr?: ImpactPayload['pr']): ImpactPayload {
    const files: Record<string, number> = Object.fromEntries(r.files); const symbols: Record<string, number> = Object.fromEntries(r.symbols); const parents: Record<string, string> = {};
    for (const [c, p] of r.parent) if (r.files.has(c) || g.files.has(c)) { const cf = g.symbols.get(c)?.fileId ?? c; const pf = g.symbols.get(p)?.fileId ?? p; if (cf !== pf && r.files.has(cf)) parents[cf] ??= pf; }
    return { kind, title, subtitle, risk: r.risk, reasons: r.reasons, seeds: r.seeds, files, symbols, possible: [...r.possible], parents,
      byDepth: r.byDepth.map((b) => ({ depth: b.depth, files: b.files.slice(0, 80), total: b.files.length })), counts: { files: r.files.size - (r.byDepth.find((b) => b.depth === 0)?.files.length ?? 0), functions: [...r.symbols.values()].filter((d) => d > 0).length, modules: r.modules.length, tests: r.tests.length },
      modules: r.modules, tests: r.tests.slice(0, 60), maxDepth: r.maxDepth, pr };
  }
  runImpact(fileId?: string, symId?: string): void {
    const g = this.session?.graph; if (!g) return;
    if (symId && g.symbols.has(symId)) { const sy = g.symbols.get(symId)!; const callable = ['function', 'method'].includes(sy.kind); const r = blastRadius(g, callable ? { symbols: [symId] } : { files: [sy.fileId] });
      const md = impactMarkdown(g, r, `Blast radius of \`${sy.qname}\``, [`**Changed:** \`${sy.qname}\` in \`${sy.fileId}\``]); this.lastImpact = { md, name: `impact-${sy.name}` };
      this.post({ type: 'impact', data: this.impactPayload(g, r, 'node', `Blast radius of ${sy.qname}`, `${sy.kind} in ${sy.fileId}${callable ? '' : ' (analysed at file level: types are used without calls)'}`) }); }
    else if (fileId && g.files.has(fileId)) { const r = blastRadius(g, { files: [fileId] }); const md = impactMarkdown(g, r, `Blast radius of \`${fileId}\``, [`**Changed:** \`${fileId}\``]); this.lastImpact = { md, name: `impact-${fileId.split('/').pop()}` };
      this.post({ type: 'impact', data: this.impactPayload(g, r, 'node', `Blast radius of ${fileId.split('/').pop()}`, fileId) }); }
  }
  async runPrImpact(mode: 'working' | 'branch' | 'last'): Promise<void> {
    const s = this.session; if (!s) return; this.post({ type: 'busy', what: 'impact', msg: 'Reading git changes…' });
    try {
      const diff = await diffFiles(s.root, mode); const p = prImpact(s.graph, diff);
      if (!p.changedFiles.length) { this.notice('info', diff.files.length ? `${diff.files.length} file${diff.files.length > 1 ? 's' : ''} changed, but none are indexed source files, so nothing in the graph is affected.` : `No changes found: ${diff.baseLabel}.`); return; }
      this.lastImpact = { md: prMarkdown(s.graph, p), name: 'pr-impact' };
      const names = p.changedSymbols.map((x) => s.graph.symbols.get(x)!.qname);
      this.post({ type: 'impact', data: this.impactPayload(s.graph, p.result, 'pr', 'PR impact', diff.baseLabel, { baseLabel: diff.baseLabel, changed: diff.files.slice(0, 200).map((f) => ({ path: f.path, status: f.status })), functions: names.slice(0, 40), deleted: p.deleted.slice(0, 40), notes: p.notes, skipped: p.skipped.length }) });
    } catch (e) { this.notice('error', e instanceof NotGitError ? e.message : `Could not read git changes: ${(e as Error).message}`); }
    finally { this.post({ type: 'idle', what: 'impact' }); }
  }
  async computeHealth(onProgress?: (m: string, p: number) => void): Promise<HealthReport> {
    const s = this.session!; let churn: ChurnResult | undefined; let note: string | undefined;
    try { onProgress?.('Reading git history…', 2); churn = await fileChurn(s.root, 365); } catch (e) { note = e instanceof NotGitError ? 'Not a git repository, so hotspots are unavailable.' : `Git history unavailable: ${(e as Error).message}`; }
    const readFile = async (rel: string) => { const p = this.abs(rel); if (!p) return undefined; try { return await fs.promises.readFile(p, 'utf8'); } catch { return undefined; } };
    const report = await analyzeHealth(s.graph, { readFile, churn, gitNote: note, onProgress });
    this.health = { report, sha: await headSha(s.root).catch(() => undefined) }; return report;
  }
  async runHealth(force: boolean): Promise<void> {
    if (!this.session) return; if (this.health && !force) { this.post({ type: 'health', data: this.health.report }); return; }
    this.post({ type: 'busy', what: 'health', msg: 'Starting…', pct: 0 });
    try { const r = await this.computeHealth((msg, pct) => this.post({ type: 'busy', what: 'health', msg, pct })); this.post({ type: 'health', data: r }); }
    catch (e) { this.notice('error', `Health check failed: ${(e as Error).message}`); }
    finally { this.post({ type: 'idle', what: 'health' }); }
  }
  runTour(): void {
    const s = this.session; if (!s) return; this.tour ??= buildTour(s.graph, { health: this.health?.report });
    this.post({ type: 'tour', data: this.tour, aiReady: !!this.resolved?.backend });
  }
  async explainStop(stopId: string): Promise<void> {
    const s = this.session; const stop = this.tour?.stops.find((x) => x.id === stopId); if (!s || !stop) return;
    const cached = this.tourAi.get(stopId); if (cached) { this.post({ type: 'tourAi', stopId, state: 'done', text: cached }); return; }
    this.tourAbort?.abort(); const ctl = new AbortController(); this.tourAbort = ctl; this.post({ type: 'tourAi', stopId, state: 'start' });
    this.resolved = await resolveBackend(this.ctx.secrets, this.resolved); let buf = ''; let timer: NodeJS.Timeout | undefined;
    const flush = () => { timer = undefined; if (buf) { this.post({ type: 'tourAi', stopId, state: 'token', text: buf }); buf = ''; } };
    try {
      const res = await ask(stop.question, [], { graph: s.graph, search: s.search, backend: this.resolved.backend, readFile: this.readFile, ctxTokens: this.resolved.ctxTokens, redact: this.cfg().get<boolean>('privacy.redactSecrets', true) },
        { onToken: (t) => { buf += t; timer ??= setTimeout(flush, 40); }, onReset: () => { buf = ''; this.post({ type: 'tourAi', stopId, state: 'start' }); }, onStatus: () => undefined }, ctl.signal, { hits: tourHits(stop) });
      clearTimeout(timer); flush();
      if (res.error) this.post({ type: 'tourAi', stopId, state: 'error', message: res.error.message });
      else { this.tourAi.set(stopId, res.answer); this.post({ type: 'tourAi', stopId, state: 'done', text: res.answer, result: { ...res } }); }
    } catch (e) { clearTimeout(timer); if (!(e instanceof LlmError && e.kind === 'aborted')) this.post({ type: 'tourAi', stopId, state: 'error', message: (e as Error).message }); }
  }
  private async exportDoc(what: 'impact' | 'health' | 'tour', how: 'copy' | 'save'): Promise<void> {
    const s = this.session; if (!s) return;
    let md: string | undefined;
    let name = what.toUpperCase();
    if (what === 'impact') { md = this.lastImpact?.md; name = this.lastImpact?.name ?? 'impact'; }
    else if (what === 'health') { const r = this.health?.report ?? (await this.computeHealth()); md = healthMarkdown(s.graph, r); name = 'HEALTH'; }
    else { this.tour ??= buildTour(s.graph, { health: this.health?.report }); md = tourMarkdown(this.tour, Object.fromEntries(this.tourAi)); name = 'TOUR'; }
    if (!md) { this.notice('warn', 'Nothing to export yet.'); return; }
    if (how === 'copy') { await vscode.env.clipboard.writeText(md); this.notice('info', 'Copied as Markdown. Paste it into a pull request, issue, or doc.'); return; }
    const dir = this.resolveDocsOutDir(s, this.cfg().get<string>('docs.outputDir', 'codemap-docs'));
    if (!dir) return;
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${name}.md`);
      await this.safeWriteGeneratedFile(file, `${Controller.DOCS_MARKER}\n${md}`);
      await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(file));
      this.notice('info', `Saved ${path.basename(file)} in ${path.basename(dir)}/.`);
    } catch (e) {
      this.notice('error', `Could not save document: ${(e as Error).message}`);
    }
  }

  // ---------- AI configuration ----------
  async configureAi(): Promise<void> {
    const cur = this.cfg().get<string>('llm.provider', 'gemini');
    const pick = await vscode.window.showQuickPick(Object.values(PRESETS).map((p) => ({ label: p.label, description: p.id === cur ? 'current' : undefined, detail: p.note, id: p.id })), { title: 'Choose an AI provider (free options first)', placeHolder: 'You only need one' });
    if (!pick) return; const preset = PRESETS[pick.id];
    await this.cfg().update('llm.provider', pick.id, vscode.ConfigurationTarget.Global);
    if (preset.needsKey && !(await this.ctx.secrets.get(keyName(pick.id)))) {
      if (preset.keyUrl) { const go = await vscode.window.showInformationMessage(`Get a free ${preset.label.replace(/ \(.*/, '')} API key, then paste it in the next step.`, 'Open key page', 'I already have one'); if (go === 'Open key page') await vscode.env.openExternal(vscode.Uri.parse(preset.keyUrl)); }
      await this.setApiKey(pick.id);
    }
    if (pick.id === 'custom') { const url = await vscode.window.showInputBox({ prompt: 'Base URL of the OpenAI-compatible API (ends with /v1)', placeHolder: 'https://…/v1', value: this.cfg().get<string>('llm.baseUrl', '') }); if (url) await this.cfg().update('llm.baseUrl', url.trim(), vscode.ConfigurationTarget.Global); await this.selectModel(); }
    await this.refreshAi();
    if (this.resolved?.state.ready) void vscode.window.showInformationMessage(`CodeMap AI ready: ${this.resolved.state.label}`);
  }
  async setApiKey(provider?: string): Promise<void> {
    const p = provider ?? this.cfg().get<string>('llm.provider', 'gemini'); const preset = PRESETS[p];
    const key = await vscode.window.showInputBox({ title: `API key for ${preset?.label ?? p}`, prompt: 'Stored encrypted in VS Code Secret Storage — never in settings or logs.', password: true, ignoreFocusOut: true, validateInput: (v) => (v && /\s/.test(v.trim()) ? 'Keys contain no spaces' : undefined) });
    if (!key) return; await this.ctx.secrets.store(keyName(p), key.trim()); await this.refreshAi();
  }
  async selectModel(): Promise<void> {
    this.resolved = await resolveBackend(this.ctx.secrets, this.resolved);
    if (!this.resolved.backend) { void vscode.window.showWarningMessage(`CodeMap: ${this.resolved.state.hint ?? 'configure an AI provider first'}`); return; }
    try {
      const models = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Loading available models…' }, () => listModelsFor(this.resolved!));
      const pick = await vscode.window.showQuickPick(models.map((m) => ({ label: m })), { title: 'Choose a model', placeHolder: 'Prefer instruction/chat models (e.g. names with "flash", "instruct", "70b", ":free")' });
      if (pick) { await this.cfg().update('llm.model', pick.label, vscode.ConfigurationTarget.Global); await this.refreshAi(); }
    } catch (e) { void vscode.window.showErrorMessage(`CodeMap: could not list models — ${(e as Error).message}`); }
  }
}
