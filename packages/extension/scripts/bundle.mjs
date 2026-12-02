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

/** Every file the extension ships from dist/, in build order (read by package-vsix.mjs). */
const shipped = [];

/** Build one bundle and record it, with the stylesheet esbuild emits beside it, if any. */
async function bundle(options) {
  await esbuild.build(options);
  const name = path.basename(options.outfile);
  shipped.push(name);
  const css = name.replace(/\.(c?js)$/, '.css');
  if (css !== name && fs.existsSync(path.join(DIST_DIR, css))) shipped.push(css);
}

await bundle({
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

await bundle({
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

await bundle({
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

// The sidebar's suggestion Edit box is Document View's snippet editor (KaTeX fonts inlined).
await bundle({
  entryPoints: [path.join(EXTENSION_DIR, 'src', 'sidebar', 'webview.ts')],
  outfile: path.join(DIST_DIR, 'webview-sidebar.js'),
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

await bundle({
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
shipped.push('webview-pdf.worker.mjs');

fs.writeFileSync(
  path.join(DIST_DIR, 'bundle-manifest.json'),
  `${JSON.stringify({ files: shipped }, null, 2)}\n`,
);
console.log(`Bundled extension -> ${path.relative(REPO_ROOT, DIST_DIR)}: ${shipped.join(', ')}`);
process.exit(0);
