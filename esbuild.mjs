import * as esbuild from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';
const watch = process.argv.includes('--watch'); const prod = process.argv.includes('--production');
mkdirSync('dist', { recursive: true });
const common = { bundle: true, minify: prod, sourcemap: !prod, logLevel: 'info', legalComments: 'none' };
const jobs = [
  { ...common, entryPoints: ['src/ext/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
  { ...common, entryPoints: ['webview/main.ts'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022' },
];
const copyCss = () => cpSync('webview/style.css', 'dist/webview.css');
copyCss();
if (watch) { for (const j of jobs) (await esbuild.context(j)).watch(); console.log('watching…'); }
else for (const j of jobs) await esbuild.build(j);
