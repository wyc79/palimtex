#!/usr/bin/env node
/**
 * Real VS Code scenarios: launches the built extension in a real VS Code window (throwaway profile,
 * every other extension disabled) on temporary copies of the test fixtures, runs the scenarios
 * registered by host.mjs inside its Extension Host, and prints pass/fail per scenario. Run after
 * `npm run build`:
 *
 *   npm run test:vscode             # all scenarios
 *   npm run test:vscode -- render   # only scenarios whose name contains "render"
 *   npm run test:vscode -- --covered  # with the test window covered and unfocused (KF D7)
 *
 * Downloads the pinned VS Code into .vscode-test/ at the repo root on first use; set
 * VSCODE_EXECUTABLE to use an installed VS Code instead. Needs a display and latexmk.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { evaluateInTarget } from './devtools.mjs';

/** The VS Code release the scenarios run against unless VSCODE_EXECUTABLE is set. */
const VSCODE_VERSION = '1.147.0';
/** Longest a whole run may take before VS Code is closed and the run fails. */
const RUN_TIMEOUT_MS = 6 * 60 * 1000;
/**
 * How long VS Code may take to quit on its own once every scenario has reported (an orderly quit
 * takes about 1.5 s). On macOS a windowless VS Code can then sit for minutes before exiting, so
 * the runner closes it.
 */
const QUIT_GRACE_MS = 3000;

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const extensionDir = path.join(repoRoot, 'packages', 'extension');
const fixtures = path.join(repoRoot, 'tests', 'fixtures');
const cacheDir = path.join(repoRoot, '.vscode-test');
const args = process.argv.slice(2);
/** `--covered`: a window of the test VS Code covers its window and takes its focus (KF D7). */
const covered = args.includes('--covered');
const filter = args.find((arg) => !arg.startsWith('--')) ?? '';

/** Workspace folders, in order: the first is the folder the extension treats as the workspace. */
const PROJECTS = [
  { name: 'fresh-paper', fixture: 'basic-paper' },
  { name: 'basic-paper', fixture: 'basic-paper' },
  { name: 'two-doc-paper', fixture: 'two-doc-paper' },
  // Set up only by the checkpoint scenario: its first PalimTeX use in the session is there.
  { name: 'away-paper', fixture: 'basic-paper' },
  // Set up in an older folder shape only by the tidying scenario (setup.mjs), for the same reason.
  { name: 'older-paper', fixture: 'basic-paper' },
];

/** Settings for the throwaway profile: no restored windows, previews, updates, AI or dialogs. */
const USER_SETTINGS = {
  'window.restoreWindows': 'none',
  'window.dialogStyle': 'custom',
  'workbench.startupEditor': 'none',
  'workbench.editor.enablePreview': false,
  'workbench.tips.enabled': false,
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'update.mode': 'none',
  'telemetry.telemetryLevel': 'off',
  'chat.disableAIFeatures': true,
  'files.autoSave': 'off',
  'files.hotExit': 'off',
  'palimtex.authorName': 'scenario-reviewer',
  // An agent's suggestions open nothing, except in the scenario about that (agent-changes.mjs).
  'palimtex.showAgentChanges': 'off',
};

function missingBuild() {
  const needed = [
    path.join(extensionDir, 'dist', 'extension.cjs'),
    path.join(extensionDir, 'dist', 'bundle-manifest.json'),
    path.join(repoRoot, 'packages', 'core', 'dist', 'index.js'),
  ];
  return needed.filter((file) => !fs.existsSync(file));
}

async function resolveVsCode() {
  const installed = process.env.VSCODE_EXECUTABLE;
  if (installed) {
    if (!fs.existsSync(installed))
      throw new Error(`VSCODE_EXECUTABLE does not exist: ${installed}`);
    return installed;
  }
  return downloadAndUnzipVSCode({ version: VSCODE_VERSION, cachePath: cacheDir });
}

/** Copy the fixtures and write the multi-root workspace file and profile settings. */
function prepareRun(tempRoot) {
  const workspaceDir = path.join(tempRoot, 'workspace');
  const projects = {};
  for (const project of PROJECTS) {
    const dir = path.join(workspaceDir, project.name);
    fs.cpSync(path.join(fixtures, project.fixture), dir, { recursive: true });
    projects[project.name] = dir;
  }
  const workspaceFile = path.join(workspaceDir, 'scenarios.code-workspace');
  const folders = PROJECTS.map((project) => ({ path: project.name }));
  fs.writeFileSync(workspaceFile, `${JSON.stringify({ folders, settings: {} }, null, 2)}\n`);
  const userDataDir = path.join(tempRoot, 'profile', 'user-data');
  const extensionsDir = path.join(tempRoot, 'profile', 'extensions');
  fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, 'User', 'settings.json'),
    `${JSON.stringify(USER_SETTINGS, null, 2)}\n`,
  );
  return { workspaceFile, userDataDir, extensionsDir, projects };
}

/**
 * Print each result line the Extension Host appends to the results file as it arrives; `done`
 * resolves when the host writes its final line.
 */
function followResults(resultsFile) {
  let printed = 0;
  const results = [];
  const state = { finished: false };
  let markDone;
  const done = new Promise((resolve) => {
    markDone = resolve;
  });
  const flush = () => {
    if (!fs.existsSync(resultsFile)) return;
    const lines = fs.readFileSync(resultsFile, 'utf8').split('\n').filter(Boolean);
    for (const line of lines.slice(printed)) {
      const entry = JSON.parse(line);
      if (entry.done) {
        state.finished = true;
        markDone();
        continue;
      }
      results.push(entry);
      const seconds = (entry.ms / 1000).toFixed(1);
      const detail = entry.pass
        ? entry.note
          ? `\n    ${entry.note}`
          : ''
        : `\n    ${entry.detail.replace(/\n/g, '\n    ')}`;
      console.log(`${entry.pass ? '✓' : '✗'} ${entry.name} (${seconds} s)${detail}`);
    }
    printed = lines.length;
  };
  const timer = setInterval(flush, 250);
  return {
    results,
    done,
    state,
    stop: () => {
      clearInterval(timer);
      flush();
    },
  };
}

/** A free localhost port for VS Code's DevTools endpoint. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Resolves 'timeout' after `ms`; the timer does not keep the runner alive. */
const delay = (ms) => new Promise((resolve) => setTimeout(() => resolve('timeout'), ms).unref());

/**
 * Launch VS Code with the flags @vscode/test-electron's runTests passes, plus a throwaway profile.
 * The runner starts it itself because runTests hides the process, and the runner has to close
 * VS Code when it lingers after the last scenario (see QUIT_GRACE_MS) or hangs.
 */
function launchVsCode(executable, run, env, log) {
  const args = [
    run.workspaceFile,
    '--disable-extensions',
    `--user-data-dir=${run.userDataDir}`,
    `--extensions-dir=${run.extensionsDir}`,
    `--extensionDevelopmentPath=${extensionDir}`,
    `--extensionTestsPath=${path.join(here, 'host.mjs')}`,
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--disable-updates',
    '--skip-welcome',
    '--skip-release-notes',
    '--no-cached-data',
    '--disable-workspace-trust',
    '--disable-telemetry',
    '--disable-crash-reporter',
    // This process's environment already has PATH (latexmk); skip reading the login shell.
    '--force-disable-user-env',
    // Scenarios read and click inside webviews over the DevTools protocol (localhost only).
    `--remote-debugging-port=${run.devtoolsPort}`,
    // Keep drawing while another window covers this one: Chromium otherwise treats a covered
    // window as hidden and runs no animation frames, so PDF View draws no pages, Document View
    // shows no comment box and VS Code adds no notification toast (known failure D7). A
    // minimized window still counts as hidden.
    '--disable-backgrounding-occluded-windows',
    // --covered reaches VS Code's main process over its Node inspector (localhost only).
    ...(run.inspectPort ? [`--inspect=${run.inspectPort}`] : []),
  ];
  const child = spawn(executable, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ code: null, signal: null, error }));
  });
  return { child, exited };
}

/**
 * Runs in VS Code's main process for `--covered`: keeps a plain window of the test VS Code over
 * its workbench window, directly above it, and gives it the focus whenever the workbench window
 * has it, as when another app is in front. No other app or window is touched.
 */
const COVER_TEST_WINDOW = `(() => {
  const { BrowserWindow } = require('electron');
  setInterval(() => {
    let cover = globalThis.palimtexCover;
    const test = BrowserWindow.getAllWindows().find(
      (w) => w !== cover && !w.isDestroyed() && w.webContents.getURL().includes('workbench'),
    );
    if (!test) return;
    const b = test.getBounds();
    const bounds = { x: b.x - 30, y: b.y - 30, width: b.width + 60, height: b.height + 60 };
    if (!cover || cover.isDestroyed()) {
      cover = globalThis.palimtexCover = new BrowserWindow({ ...bounds, show: false, frame: false,
        hasShadow: false, backgroundColor: '#808080', enableLargerThanScreen: true });
      cover.showInactive();
    }
    if (JSON.stringify(cover.getBounds()) !== JSON.stringify(bounds)) cover.setBounds(bounds);
    cover.moveAbove(test.getMediaSourceId());
    if (test.isFocused()) cover.focus();
  }, 100);
})()`;

/**
 * Start covering the test window (`--covered`); resolves true once the cover is shown, false if
 * VS Code exits first, and throws if it is not shown within 60 s.
 */
async function coverTestWindow(inspectPort, exited) {
  let gone = false;
  exited.then(() => {
    gone = true;
  });
  const inMain = async (expression) => {
    const [target] = await (await fetch(`http://127.0.0.1:${inspectPort}/json/list`)).json();
    return evaluateInTarget(target.webSocketDebuggerUrl, expression, { commandLineApi: true });
  };
  const deadline = Date.now() + 60000;
  let started = false;
  while (!gone) {
    try {
      if (!started) started = (await inMain(`${COVER_TEST_WINDOW}, true`)) === true;
      if (await inMain('Boolean(globalThis.palimtexCover?.isVisible())')) return true;
    } catch {
      // VS Code is still starting.
    }
    if (Date.now() > deadline) throw new Error('could not cover the test window within 60 s');
    await delay(250);
  }
  return false;
}

async function main() {
  const missing = missingBuild();
  if (missing.length > 0) {
    console.error(`missing ${missing.map((f) => path.relative(repoRoot, f)).join(', ')}`);
    console.error('run npm run build first');
    return 1;
  }
  const started = Date.now();
  const executable = await resolveVsCode();
  // VS Code puts a socket in the user data folder, and socket paths are limited to ~103
  // characters on macOS, so use a short temp folder (resolved, so paths compare equal).
  const tempBase = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(tempBase, 'palimtex-vsc-')));
  const resultsFile = path.join(tempRoot, 'results.jsonl');
  const log = fs.createWriteStream(path.join(tempRoot, 'vscode.log'));
  const run = {
    ...prepareRun(tempRoot),
    devtoolsPort: await freePort(),
    inspectPort: covered ? await freePort() : undefined,
  };
  const follower = followResults(resultsFile);
  const { child, exited } = launchVsCode(
    executable,
    run,
    {
      PALIMTEX_SCENARIO_RESULTS: resultsFile,
      PALIMTEX_SCENARIO_FILTER: filter,
      PALIMTEX_SCENARIO_PROJECTS: JSON.stringify(run.projects),
      PALIMTEX_SCENARIO_EXTENSION: extensionDir,
      PALIMTEX_SCENARIO_DEVTOOLS_PORT: String(run.devtoolsPort),
      PALIMTEX_SCENARIO_USER_DATA: run.userDataDir,
      // PalimTeX's records of PDFs it does not track: this run's own, never the person's.
      PALIMTEX_MACHINE_DIR: path.join(tempRoot, 'machine'),
    },
    log,
  );
  const interrupt = () => child.kill('SIGKILL');
  process.once('SIGINT', interrupt);
  let coverProblem = covered ? 'the run ended before the test window was covered' : undefined;
  if (covered) {
    coverTestWindow(run.inspectPort, exited).then(
      (shown) => {
        if (!shown) return;
        coverProblem = undefined;
        console.log('covered: the test window is behind another window and has no focus');
      },
      (error) => {
        coverProblem = error.message;
        child.kill('SIGKILL');
      },
    );
  }

  let problem;
  const first = await Promise.race([
    follower.done.then(() => 'done'),
    exited.then(() => 'exited'),
    delay(RUN_TIMEOUT_MS),
  ]);
  if (first === 'done') {
    if ((await Promise.race([exited, delay(QUIT_GRACE_MS)])) === 'timeout') child.kill('SIGKILL');
  } else if (first === 'exited') {
    follower.stop();
  }
  if (first === 'exited' && !follower.state.finished) {
    const { code, signal, error } = await exited;
    problem = error
      ? `VS Code could not start: ${error.message}`
      : `VS Code exited (${signal ?? `code ${code}`}) before every scenario reported`;
  } else if (first === 'timeout') {
    problem = `VS Code did not finish within ${RUN_TIMEOUT_MS / 1000} s`;
    child.kill('SIGKILL');
  }
  await exited;
  process.removeListener('SIGINT', interrupt);
  follower.stop();
  log.end();

  if (coverProblem) problem = coverProblem;
  const { results } = follower;
  const failures = results.filter((result) => !result.pass).length;
  if (!problem && results.length === 0) problem = 'no scenario matched';
  if (problem) console.log(`✗ run: ${problem}`);
  const ok = !problem && failures === 0;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    ok
      ? `vscode scenarios: all ${results.length} passed in ${seconds} s`
      : `vscode scenarios: ${failures} of ${results.length} failed in ${seconds} s`,
  );
  if (ok) {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } else {
    console.log(`kept for inspection: ${tempRoot} (VS Code output in vscode.log)`);
  }
  return ok ? 0 : 1;
}

process.exitCode = await main();
