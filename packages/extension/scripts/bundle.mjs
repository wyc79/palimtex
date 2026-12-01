import console from 'node:console';
import * as fs from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const EXTENSION_DIR = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = path.resolve(EXTENSION_DIR, '../..');
const DIST_DIR = path.join(EXTENSION_DIR, 'dist');

const EXACT_ALIASES = new Map([
  ['@palimtex/core', path.join(REPO_ROOT, 'packages', 'core', 'src', 'index.ts')],
  ['@palimtex/core/browser', path.join(REPO_ROOT, 'packages', 'core', 'src', 'browser.ts')],
  ['@palimtex/webview-doc', path.join(REPO_ROOT, 'packages', 'webview-doc', 'src', 'index.ts')],
  ['@palimtex/webview-pdf', path.join(REPO_ROOT, 'packages', 'webview-pdf', 'src', 'index.ts')],
]);

/**
 * Exact-match module resolver for workspace packages so `@palimtex/core`
 * does not prefix-match `@palimtex/core/browser`.
 *
 * @type {esbuild.Plugin}
 */
const palimtexResolvePlugin = {
  name: 'palimtex-exact-resolve',
  setup(build) {
    build.onResolve({ filter: /^@palimtex\// }, (args) => {
      const resolved = EXACT_ALIASES.get(args.path);
      return resolved ? { path: resolved } : undefined;
    });
  },
};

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
  plugins: [palimtexResolvePlugin],
});

await esbuild.build({
  entryPoints: [path.join(REPO_ROOT, 'packages', 'webview-doc', 'src', 'webview.ts')],
  outfile: path.join(DIST_DIR, 'webview-doc.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  sourcemap: true,
  loader: {
    '.woff2': 'dataurl',
    '.woff': 'dataurl',
    '.ttf': 'dataurl',
  },
  plugins: [palimtexResolvePlugin],
});

await esbuild.build({
  entryPoints: [path.join(REPO_ROOT, 'packages', 'webview-pdf', 'src', 'webview.ts')],
  outfile: path.join(DIST_DIR, 'webview-pdf.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  sourcemap: true,
  loader: {
    '.woff2': 'dataurl',
    '.woff': 'dataurl',
    '.ttf': 'dataurl',
  },
  plugins: [palimtexResolvePlugin],
});

await esbuild.build({
  entryPoints: [path.join(EXTENSION_DIR, 'src', 'sidebar', 'webview.ts')],
  outfile: path.join(DIST_DIR, 'webview-sidebar.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  sourcemap: true,
  plugins: [palimtexResolvePlugin],
});

await esbuild.build({
  entryPoints: [path.join(EXTENSION_DIR, 'src', 'settings', 'webview.ts')],
  outfile: path.join(DIST_DIR, 'webview-settings.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  sourcemap: true,
  plugins: [palimtexResolvePlugin],
});

const pdfWorkerSrc = path.join(
  REPO_ROOT,
  'node_modules',
  'pdfjs-dist',
  'build',
  'pdf.worker.min.mjs',
);
if (!fs.existsSync(pdfWorkerSrc)) {
  throw new Error(`Missing PDF.js worker at ${pdfWorkerSrc}`);
}
fs.copyFileSync(pdfWorkerSrc, path.join(DIST_DIR, 'webview-pdf.worker.mjs'));

console.log(
  `Bundled extension -> ${path.relative(REPO_ROOT, path.join(DIST_DIR, 'extension.cjs'))}, webview-doc.js, webview-pdf.js, webview-pdf.worker.mjs, webview-sidebar.js, and webview-settings.js`,
);
process.exit(0);
