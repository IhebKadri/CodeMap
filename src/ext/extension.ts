import * as vscode from 'vscode';
import { Controller } from './controller';

export function activate(ctx: vscode.ExtensionContext): void {
  const c = new Controller(ctx); ctx.subscriptions.push(c);
  const reg = (id: string, fn: (...a: any[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));
  ctx.subscriptions.push(vscode.window.registerTreeDataProvider('codemap.start', { getTreeItem: (e: never) => e, getChildren: () => [] }));
  reg('codemap.open', () => c.openWorkspace());
  reg('codemap.openGitHub', () => c.openGitHub());
  reg('codemap.reindex', () => c.reindex());
  reg('codemap.generateDocs', () => c.generateDocs());
  reg('codemap.askAbout', () => c.askAbout());
  reg('codemap.configureAi', () => c.configureAi());
  reg('codemap.setApiKey', () => c.setApiKey());
  reg('codemap.selectModel', () => c.selectModel());
  reg('codemap.clearCache', () => c.clearRepos());
}
export function deactivate(): void { /* disposables handle cleanup */ }
