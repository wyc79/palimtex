// Copies the built extension into .worktrees/stable-extension-<commit>, so a VS Code window
// launched from that copy keeps running the same code while the repo is rebuilt.
// Run through `npm run refresh:extension [-- <project folder>]`, which builds first.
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
const COPIES_DIR = path.join(REPO_ROOT, '.worktrees');
const COPY_PREFIX = 'stable-extension-';

function fail(message) {
  console.error(message);
  console.error('Run "npm run build" first (npm run refresh:extension does).');
  process.exit(1);
}

// The bundle step lists every file VS Code loads; tsc output in dist is not needed.
const manifestPath = path.join(DIST_DIR, 'bundle-manifest.json');
if (!fs.existsSync(manifestPath)) {
  fail('Missing packages/extension/dist/bundle-manifest.json.');
}
const shippedFiles = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files;
for (const file of shippedFiles) {
  if (!fs.existsSync(path.join(DIST_DIR, file))) {
    fail(`Missing built bundle: packages/extension/dist/${file}`);
  }
}

function git(args) {
  const result = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function copyLabel() {
  const commit = git(['rev-parse', '--short', 'HEAD']);
  if (commit) {
    const changed = git(['status', '--porcelain', '--untracked-files=no']);
    return changed ? `${commit}-modified` : commit;
  }
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `local-${day}-${time}`;
}

const label = copyLabel();
const copyDir = path.join(COPIES_DIR, `${COPY_PREFIX}${label}`);
fs.mkdirSync(path.join(copyDir, 'dist'), { recursive: true });
fs.copyFileSync(path.join(EXTENSION_DIR, 'package.json'), path.join(copyDir, 'package.json'));
fs.cpSync(path.join(EXTENSION_DIR, 'media'), path.join(copyDir, 'media'), { recursive: true });
for (const file of [...shippedFiles, 'bundle-manifest.json']) {
  fs.copyFileSync(path.join(DIST_DIR, file), path.join(copyDir, 'dist', file));
}
fs.writeFileSync(path.join(copyDir, 'BUILT_FROM.txt'), `${label}\n`);

console.log(`\nCopied the built extension (${label}) to ${path.relative(REPO_ROOT, copyDir)}`);

const project = process.argv[2] ? path.resolve(process.argv[2]) : undefined;

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// VS Code's `code` command is on PATH only after "Shell Command: Install 'code' command in PATH";
// the app always carries its own copy. PALIMTEX_CODE names another editor's (cursor, codium).
function findEditorCommand() {
  if (process.env.PALIMTEX_CODE) {
    const named = process.env.PALIMTEX_CODE;
    return isExecutable(named) ? { file: named, shown: `"${named}"` } : { missing: [named] };
  }
  const onPath = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, 'code'))
    .find(isExecutable);
  if (onPath) return { file: onPath, shown: 'code' };
  const inApp = path.join('Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code');
  const appCandidates = [
    path.join(os.homedir(), 'Applications', inApp),
    path.join('/Applications', inApp),
  ];
  const fromApp = appCandidates.find(isExecutable);
  if (fromApp) return { file: fromApp, shown: `"${fromApp}"` };
  return { missing: ['code on PATH', ...appCandidates] };
}

const editor = findEditorCommand();
const command = `${editor.shown ?? 'code'} --extensionDevelopmentPath="${copyDir}" ${project ? `"${project}"` : '<project folder>'}`;
console.log(`Open a project with it:\n  ${command}`);

const others = fs
  .readdirSync(COPIES_DIR)
  .filter((name) => name.startsWith(COPY_PREFIX) && name !== path.basename(copyDir));
if (others.length > 0) {
  console.log(
    `Older copies (delete one once no VS Code window runs it): ${others.sort().join(', ')}`,
  );
}

if (project) {
  if (editor.missing) {
    console.log(
      `Could not find VS Code's command line (looked for ${editor.missing.join(', ')}). ` +
        "Install it from VS Code (Command Palette → Shell Command: Install 'code' command in PATH), " +
        'or set PALIMTEX_CODE to its path, then run the command above.',
    );
  } else {
    const launched = spawnSync(editor.file, [`--extensionDevelopmentPath=${copyDir}`, project], {
      stdio: 'inherit',
    });
    if (launched.status === 0) {
      console.log('Opened the project in a new VS Code window with this copy.');
    } else {
      const why = launched.error
        ? launched.error.message
        : `exited with status ${launched.status ?? launched.signal}`;
      console.log(`${editor.file} ${why}; run the command above to try again.`);
    }
  }
}
