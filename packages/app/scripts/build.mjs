/**
 * Build the desktop app into packages/app/dist:
 *   main.cjs, preload.cjs, host.cjs   the main process, the page's preload, the extension host
 *   agent/                            the built-in agent's engine (Pi), loaded when first used
 *   workbench/                        the window's page (index.html, workbench.js, CSS)
 *   webview/                          what every webview page gets first (bootstrap.js, theme.css)
 * The extension itself is not rebuilt here: the app loads packages/extension/dist as built by
 * `npm run build` (and ships a copy of it when packaged).
 */
import console from 'node:console';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { fixPtyHelper } from './fix-pty-helper.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(APP_DIR, 'src');
const DIST = path.join(APP_DIR, 'dist');
const require = createRequire(import.meta.url);
const watch = process.argv.includes('--watch');

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(path.join(DIST, 'workbench'), { recursive: true });
fs.mkdirSync(path.join(DIST, 'webview'), { recursive: true });

// Electron 45 runs Node 24 and Chrome 142 or later.
const node = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: 'linked',
  external: ['electron', 'node-pty'],
  // jsonc-parser's `main` is a UMD build that requires its files at run time; take its ESM.
  mainFields: ['module', 'main'],
  // ESM sources ask for `import.meta.url`; in the CommonJS bundle it is this file's URL.
  define: { 'import.meta.url': '__palimtexImportMetaUrl' },
  banner: {
    js: "const __palimtexImportMetaUrl = require('node:url').pathToFileURL(__filename).href;",
  },
  logLevel: 'warning',
};
const browser = {
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome130',
  sourcemap: 'linked',
  logLevel: 'warning',
};

/** ESM whose CommonJS dependencies still call `require`. */
const esm = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  banner: {
    js: "import { createRequire as __palimtexRequire } from 'node:module'; const require = __palimtexRequire(import.meta.url);",
  },
  logLevel: 'warning',
};

const builds = [
  {
    ...node,
    entryPoints: [path.join(SRC, 'main', 'main.ts')],
    outfile: path.join(DIST, 'main.cjs'),
  },
  {
    // A sandboxed preload may require only `electron` and a few built-ins: no banner.
    ...node,
    define: {},
    banner: {},
    entryPoints: [path.join(SRC, 'preload.ts')],
    outfile: path.join(DIST, 'preload.cjs'),
  },
  {
    ...node,
    entryPoints: [path.join(SRC, 'host', 'main.ts')],
    outfile: path.join(DIST, 'host.cjs'),
  },
  {
    ...browser,
    entryPoints: [path.join(SRC, 'workbench', 'main.ts')],
    outfile: path.join(DIST, 'workbench', 'workbench.js'),
  },
  {
    // The palimtex CLI, for agents in the app's terminals (the packaged app puts it on their
    // PATH and runs it with its own Node). ESM, so the CLI still knows when it is the entry.
    ...esm,
    entryPoints: [path.join(APP_DIR, '..', 'cli', 'src', 'index.ts')],
    outfile: path.join(DIST, 'cli', 'palimtex.mjs'),
  },
  {
    // Pi and its providers, in parts so that a provider's code is read only when it is used.
    ...esm,
    minify: true,
    sourcemap: false,
    splitting: true,
    external: ['electron'],
    entryPoints: [path.join(SRC, 'agent', 'pi-engine.ts')],
    outdir: path.join(DIST, 'agent'),
    outExtension: { '.js': '.mjs' },
  },
  {
    ...browser,
    sourcemap: false, // inlined into each webview page
    entryPoints: [path.join(SRC, 'webview', 'bootstrap.ts')],
    outfile: path.join(DIST, 'webview', 'bootstrap.js'),
  },
];

function copyStatic() {
  fs.copyFileSync(
    path.join(SRC, 'workbench', 'index.html'),
    path.join(DIST, 'workbench', 'index.html'),
  );
  fs.copyFileSync(
    path.join(SRC, 'workbench', 'workbench.css'),
    path.join(DIST, 'workbench', 'workbench.css'),
  );
  fs.copyFileSync(
    require.resolve('@xterm/xterm/css/xterm.css'),
    path.join(DIST, 'workbench', 'xterm.css'),
  );
  fs.copyFileSync(path.join(SRC, 'webview', 'theme.css'), path.join(DIST, 'webview', 'theme.css'));
}

copyStatic();
fixPtyHelper();
if (watch) {
  for (const options of builds) await (await esbuild.context(options)).watch();
  console.log('Watching packages/app/src …');
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
  const extensionBundle = path.join(APP_DIR, '..', 'extension', 'dist', 'extension.cjs');
  if (!fs.existsSync(extensionBundle)) {
    console.warn('The extension is not built yet: run `npm run build` before starting the app.');
  }
}
