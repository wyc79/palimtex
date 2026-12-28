/**
 * Build the desktop app into packages/app/dist:
 *   main.cjs, preload.cjs, host.cjs   the main process, the page's preload, the extension host
 *   agent/                            the built-in agent's engine (Pi), loaded when first used
 *   speech/                           the process speech models run in, loaded when somebody dictates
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
import { agentBundle } from './agent-bundle.mjs';
import { cliBundle, copyPdfjs } from './cli-bundle.mjs';
import { fixPtyHelper } from './fix-pty-helper.mjs';
import { speechBundle } from './speech-bundle.mjs';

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
    // Runs in the browser's sound thread, which takes a file of its own.
    ...browser,
    entryPoints: [path.join(SRC, 'workbench', 'microphone-worklet.ts')],
    outfile: path.join(DIST, 'workbench', 'microphone-worklet.js'),
  },
  // The palimtex CLI, for the built-in agent and for agents in the app's terminals (the packaged
  // app puts it on their PATH and runs it with its own Node).
  speechBundle(path.join(DIST, 'speech')),
  cliBundle(path.join(DIST, 'cli')),
  agentBundle(path.join(DIST, 'agent')),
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
  // Pictures in comments look the same in the window's page and in the extension's.
  fs.copyFileSync(
    path.join(APP_DIR, '..', 'webview-doc', 'src', 'pictures.css'),
    path.join(DIST, 'workbench', 'pictures.css'),
  );
  fs.copyFileSync(
    require.resolve('@xterm/xterm/css/xterm.css'),
    path.join(DIST, 'workbench', 'xterm.css'),
  );
  fs.copyFileSync(path.join(SRC, 'webview', 'theme.css'), path.join(DIST, 'webview', 'theme.css'));
}

copyStatic();
copyPdfjs(path.join(DIST, 'cli'));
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
