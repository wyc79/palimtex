/**
 * Package the desktop app with electron-builder into packages/app/release/ (git-ignored):
 *   node scripts/package.mjs          PalimTeX.app only (release/mac-<arch>/), no downloads
 *   node scripts/package.mjs --dmg    also a DMG and a zip, the release downloads (electron-builder
 *                                     fetches its pinned dmgbuild tool the first time)
 * Run after `npm run build:app` (the root `npm run package:app` does both). The app ships:
 *   Resources/app.asar        dist/ (main, preload, host, workbench, webview bootstrap)
 *   Resources/app.asar.unpacked/  what the system loads as files: node-pty, and the process speech
 *                             models run in (dist/speech) with its runner (no model is shipped)
 *   Resources/extension/      the extension as VS Code would get it: package.json, media/ and the
 *                             files its dist/bundle-manifest.json lists (the VSIX ships the same)
 *   Resources/cli/, bin/      the palimtex CLI with PDF.js beside it, and the shim the app puts first on its terminals' PATH
 * Until an Apple Developer ID is set up the app is signed ad hoc: it opens on the Mac that built
 * it; a downloaded copy needs right-click Open once.
 */
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { CLI_FILES } from './cli-bundle.mjs';

const require = createRequire(import.meta.url);
const builder = require('electron-builder');

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const DIST = path.join(APP_DIR, 'dist');
const EXTENSION_DIR = path.join(APP_DIR, '..', 'extension');
const STAGE = path.join(APP_DIR, 'release', 'stage');
const release = process.argv.includes('--dmg');

function fail(message) {
  console.error(message);
  process.exit(1);
}

const arch = process.arch === 'arm64' ? builder.Arch.arm64 : builder.Arch.x64;
const appDir = path.join(APP_DIR, 'release', arch === builder.Arch.arm64 ? 'mac-arm64' : 'mac');

// macOS can stop trusting an app whose files are replaced while it runs: very likely why the
// agent's sign-ins in the Keychain no longer opened (KF D106).
const running = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8' }).stdout ?? '';
if (running.split('\n').some((command) => command.startsWith(`${appDir}${path.sep}`))) {
  fail(`PalimTeX is open from ${appDir}. Quit it, then package again.`);
}

for (const built of [
  'main.cjs',
  'host.cjs',
  'agent/pi-engine.mjs',
  ...CLI_FILES.map((file) => `cli/${file}`),
  'speech/worker.mjs',
  'workbench/workbench.js',
  'workbench/microphone-worklet.js',
]) {
  if (!fs.existsSync(path.join(DIST, built))) {
    fail(`Missing packages/app/dist/${built}. Run "npm run build:app" first.`);
  }
}

// An optional part of the runner's package: npm leaves it out without a word when it fails.
const { artifactDir } = await import('transcribe-cpp');
if (!fs.existsSync(path.join(artifactDir(), 'libtranscribe.dylib'))) {
  fail('The speech runner has no native library here. Run "npm install" again.');
}

/** The extension's shipped files, staged as one folder for Resources/extension. */
function stageExtension() {
  const manifest = path.join(EXTENSION_DIR, 'dist', 'bundle-manifest.json');
  if (!fs.existsSync(manifest)) fail('Missing the extension build. Run "npm run build:app" first.');
  const target = path.join(STAGE, 'extension');
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(path.join(target, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(EXTENSION_DIR, 'package.json'), path.join(target, 'package.json'));
  fs.cpSync(path.join(EXTENSION_DIR, 'media'), path.join(target, 'media'), { recursive: true });
  for (const file of [
    ...JSON.parse(fs.readFileSync(manifest, 'utf8')).files,
    'bundle-manifest.json',
  ]) {
    fs.copyFileSync(path.join(EXTENSION_DIR, 'dist', file), path.join(target, 'dist', file));
  }
  return target;
}

const electronDir = path.dirname(require.resolve('electron/package.json'));
const electronVersion = JSON.parse(
  fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8'),
).version;

const config = {
  appId: 'io.github.wyc79.palimtex',
  productName: 'PalimTeX',
  copyright: 'PalimTeX contributors',
  directories: { output: 'release', buildResources: 'resources' },
  // The Electron the repo installed: packaging needs no download.
  electronDist: path.join(electronDir, 'dist'),
  electronVersion,
  // node-pty ships N-API prebuilds that Electron loads as they are.
  npmRebuild: false,
  nodeGypRebuild: false,
  files: [
    'package.json',
    'dist/**/*',
    '!dist/cli/**',
    '!**/*.map',
    // koffi's sources, which only a build of it needs.
    '!**/node_modules/koffi/{doc,lib,vendor}/**',
    '!**/node_modules/koffi/src/**/*.{S,asm,cc,def,hh,inc,txt}',
  ],
  // The system loads these as files; the speech process is started from there too, so that it
  // finds its runner beside it as any Node program does.
  asarUnpack: [
    '**/node_modules/node-pty/**',
    'dist/speech/**',
    '**/node_modules/{transcribe-cpp,koffi}/**',
    '**/node_modules/{@transcribe-cpp,@koromix}/**',
  ],
  extraResources: [
    { from: stageExtension(), to: 'extension' },
    { from: 'dist/cli', to: 'cli', filter: CLI_FILES },
    {
      from: 'resources/bin',
      to: 'bin',
      filter: [process.platform === 'win32' ? 'palimtex.cmd' : 'palimtex'],
    },
  ],
  icon: 'resources/icon.png',
  mac: {
    category: 'public.app-category.productivity',
    target: release ? ['dmg', 'zip'] : ['dir'],
    // No Developer ID yet: electron-builder signs nothing and afterPack signs ad hoc.
    identity: null,
    darkModeSupport: true,
    extendInfo: {
      NSMicrophoneUsageDescription:
        'PalimTeX listens while you dictate into one of its text boxes. What you say is written down on this Mac and is not sent anywhere.',
    },
  },
  dmg: { title: 'PalimTeX ${version}' },
  async afterPack(context) {
    if (context.electronPlatformName !== 'darwin') return;
    const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
    // Electron's own default app, copied with the Electron the repo installed.
    fs.rmSync(path.join(appPath, 'Contents', 'Resources', 'default_app.asar'), { force: true });
    const signed = spawnSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
      stdio: 'inherit',
    });
    if (signed.status !== 0) throw new Error(`codesign failed for ${appPath}`);
  },
};

const artifacts = await builder.build({
  projectDir: APP_DIR,
  targets: builder.Platform.MAC.createTarget(config.mac.target, arch),
  config,
  publish: 'never',
});
fs.rmSync(STAGE, { recursive: true, force: true });

// A file of the speech runner that is left out shows only here, not when the app runs from the
// repository: the packed app loads it once, as Node, without a model.
const contents = path.join(appDir, 'PalimTeX.app', 'Contents');
const runner = path.join(
  ...[contents, 'Resources', 'app.asar.unpacked', 'node_modules'],
  ...['transcribe-cpp', 'dist', 'index.js'],
);
const loaded = spawnSync(
  path.join(contents, 'MacOS', 'PalimTeX'),
  ['-e', `import(${JSON.stringify(pathToFileURL(runner).href)}).then((t) => t.version())`],
  { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' },
);
if (loaded.status !== 0)
  fail(`The speech runner does not load in the packed app:\n${loaded.stderr}`);

console.log(`PalimTeX.app: ${path.relative(process.cwd(), path.join(appDir, 'PalimTeX.app'))}`);
for (const file of artifacts) console.log(`artifact: ${path.relative(process.cwd(), file)}`);
