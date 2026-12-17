import { cpSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const out = 'dist/wasm';
mkdirSync(out, { recursive: true });

const langs = ['typescript', 'tsx', 'javascript', 'python', 'go', 'java', 'rust', 'c', 'cpp', 'c_sharp', 'ruby'];
for (const lang of langs) {
  const src = join('node_modules/tree-sitter-wasms/out', `tree-sitter-${lang}.wasm`);
  if (!existsSync(src)) throw new Error(`Missing grammar: ${src}`);
  cpSync(src, join(out, `tree-sitter-${lang}.wasm`));
}

cpSync('node_modules/web-tree-sitter/tree-sitter.wasm', join(out, 'tree-sitter.wasm'));
console.log(`Copied WASM files to ${out}`);
