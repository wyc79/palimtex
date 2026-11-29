import console from 'node:console';
import * as fs from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const EXTENSION_DIR = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = path.resolve(EXTENSION_DIR, '../..');
const DIST_DIR = path.join(EXTENSION_DIR, 'dist');

fs.mkdirSync(DIST_DIR, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(EXTENSION_DIR, 'src', 'extension.ts')],
  outfile: path.join(DIST_DIR, 'extension.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
  alias: {
    '@palimtex/core': path.join(REPO_ROOT, 'packages', 'core', 'src', 'index.ts'),
    '@palimtex/webview-doc': path.join(REPO_ROOT, 'packages', 'webview-doc', 'src', 'index.ts'),
  },
});

await esbuild.build({
  entryPoints: [path.join(REPO_ROOT, 'packages', 'webview-doc', 'src', 'webview.ts')],
  outfile: path.join(DIST_DIR, 'webview-doc.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  sourcemap: true,
  alias: {
    '@palimtex/core/browser': path.join(REPO_ROOT, 'packages', 'core', 'src', 'browser.ts'),
  },
});

console.log(
  `Bundled extension -> ${path.relative(REPO_ROOT, path.join(DIST_DIR, 'extension.cjs'))} and webview-doc.js`,
);
process.exit(0);
