import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';

const tests = ['smoke', 'llm.test', 'viewmodel.test', 'impact.test', 'health.test', 'tour.test', 'controller.test', 'security.test', 'webview.test'];

// Compatibility shim for Node builds where zlib zstd helpers are unavailable,
// which can break jsdom/undici in tests.
const zstdShim = `
const z=require('zlib');
if(typeof z.createZstdDecompress!=='function') z.createZstdDecompress=()=>{throw new Error('zstd not supported')};
if(typeof z.createZstdCompress!=='function') z.createZstdCompress=()=>{throw new Error('zstd not supported')};
const c=z.constants||(z.constants={});
for (const [k,v] of Object.entries({ZSTD_d_windowLogMax:100,ZSTD_c_checksumFlag:201,ZSTD_c_compressionLevel:100,ZSTD_c_windowLog:101})) if(c[k]===undefined) c[k]=v;
`;

for (const t of tests) {
  await esbuild.build({
    entryPoints: [`test/${t}.ts`],
    bundle: true,
    platform: 'node',
    outfile: `test/.out/${t}.cjs`,
    logLevel: 'error',
    external: ['jsdom'],
    alias: { vscode: './test/vscode-stub.ts' },
  });

  console.log(`\n=== ${t} ===`);
  if (t === 'webview.test') {
    execFileSync('node', ['--input-type=commonjs', '-e', `${zstdShim}require('./test/.out/webview.test.cjs');`], { stdio: 'inherit', cwd: process.cwd() });
  } else {
    execFileSync('node', [`test/.out/${t}.cjs`], { stdio: 'inherit' });
  }
}

