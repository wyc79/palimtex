import { spawnSync } from 'node:child_process';
import console from 'node:console';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const EXTENSION_DIR = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = path.resolve(EXTENSION_DIR, '../..');
const DIST_DIR = path.join(EXTENSION_DIR, 'dist');
// The bundle step lists every file it built, so a new webview is never left out of the VSIX.
const manifestPath = path.join(DIST_DIR, 'bundle-manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error('Missing packages/extension/dist/bundle-manifest.json. Run "npm run build" first.');
  process.exit(1);
}
const SHIPPED_FILES = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files;
for (const file of SHIPPED_FILES) {
  if (!fs.existsSync(path.join(DIST_DIR, file))) {
    console.error(`Missing built bundle: packages/extension/dist/${file}`);
    console.error('Run "npm run build" first.');
    process.exit(1);
  }
}

const rawPkg = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, 'package.json'), 'utf8'));

const stagedPkg = {
  ...rawPkg,
  name: 'palimtex',
  publisher: 'palimtex',
  version: rawPkg.version === '0.0.0' || !rawPkg.version ? '0.1.0' : rawPkg.version,
  dependencies: {},
};

const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-vsix-'));
const outVsix = path.join(REPO_ROOT, 'palimtex.vsix');

try {
  fs.writeFileSync(path.join(stageDir, 'package.json'), `${JSON.stringify(stagedPkg, null, 2)}\n`);
  const stageDist = path.join(stageDir, 'dist');
  fs.mkdirSync(stageDist, { recursive: true });
  for (const file of SHIPPED_FILES) {
    fs.copyFileSync(path.join(DIST_DIR, file), path.join(stageDist, file));
  }
  const mediaSrc = path.join(EXTENSION_DIR, 'media', 'palimtex-icon.svg');
  if (fs.existsSync(mediaSrc)) {
    const stageMedia = path.join(stageDir, 'media');
    fs.mkdirSync(stageMedia, { recursive: true });
    fs.copyFileSync(mediaSrc, path.join(stageMedia, 'palimtex-icon.svg'));
  }
  for (const docFile of ['README.md', 'LICENSE']) {
    const src = path.join(REPO_ROOT, docFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(stageDir, docFile));
    }
  }

  const npmCli =
    process.env.npm_execpath ??
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!fs.existsSync(npmCli)) {
    console.error(`Unable to locate npm CLI: ${npmCli}`);
    process.exit(1);
  }
  const res = spawnSync(
    process.execPath,
    [npmCli, 'exec', '--yes', '@vscode/vsce', '--', 'package', '--no-dependencies', '-o', outVsix],
    {
      cwd: stageDir,
      stdio: 'inherit',
    },
  );

  if (res.status !== 0) {
    console.error('\nFailed to create palimtex.vsix via @vscode/vsce.');
    console.error(
      'If offline or npx failed, see Option B in README.md to copy packages/extension/dist directly into your VS Code extensions folder.',
    );
    process.exit(res.status ?? 1);
  }

  console.log(`\nCreated ${path.relative(REPO_ROOT, outVsix)}`);
  console.log('Install with: code --install-extension palimtex.vsix');
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
