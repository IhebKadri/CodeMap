/* Minimal stand-in for the `vscode` module so the real Controller can run under Node in tests. */
export const clip: string[] = []; export const info: string[] = []; export const executed: string[] = [];
const d = () => ({ dispose() { /* noop */ } });
export const window = {
  createStatusBarItem: () => ({ show() { /* */ }, dispose() { /* */ }, text: '', command: '', tooltip: '' }),
  showInformationMessage: async (m: string) => { info.push(m); return undefined; }, showWarningMessage: async (m: string) => { info.push(m); return undefined; }, showErrorMessage: async (m: string) => { info.push(m); return undefined; },
  registerTreeDataProvider: d, withProgress: async (_o: unknown, fn: (p: any, t: any) => Promise<unknown>) => fn({ report() { /* */ } }, { onCancellationRequested: d }), createWebviewPanel: () => { throw new Error('not in tests'); }, showTextDocument: async () => undefined, showQuickPick: async (x: any[]) => x[0], showInputBox: async () => undefined, showOpenDialog: async () => undefined,
};
export const workspace = { onDidChangeConfiguration: d, getConfiguration: () => ({ get: (_k: string, def: unknown) => def, update: async () => undefined }), createFileSystemWatcher: () => ({ onDidChange: d, onDidCreate: d, onDidDelete: d, dispose() { /* */ } }), workspaceFolders: [] as unknown[] };
export const commands = { registerCommand: d, executeCommand: async (c: string) => { executed.push(c); } };
export const env = { clipboard: { writeText: async (t: string) => { clip.push(t); } }, openExternal: async () => true };
export const StatusBarAlignment = { Left: 1 }; export const ViewColumn = { One: 1, Beside: -2 }; export const ProgressLocation = { Notification: 15 }; export const ConfigurationTarget = { Global: 1 };
export const Uri = { file: (p: string) => ({ fsPath: p }), joinPath: (b: any, ...p: string[]) => ({ fsPath: [b.fsPath, ...p].join('/') }), parse: (s: string) => ({ s }) };
export class Range { constructor(public a: unknown, public b: unknown) { /* */ } } export class Position { constructor(public l: number, public c: number) { /* */ } } export class RelativePattern { constructor(public b: unknown, public p: string) { /* */ } }
export const LanguageModelChatMessage = { User: (t: string) => ({ t }), Assistant: (t: string) => ({ t }) }; export class CancellationTokenSource { token = {}; cancel() { /* */ } dispose() { /* */ } } export class LanguageModelError extends Error { code = '' }
export const authentication = { getSession: async () => ({ accessToken: 'x' }) }; export const lm = { selectChatModels: async () => [] as unknown[] };
