/**
 * Helpers for scenarios running inside the real VS Code Extension Host. Each scenario file calls
 * `scenario(name, fn)`; host.mjs calls `finish()`, which runs them in order with a timeout each,
 * appends one JSON line per result to the results file run.mjs prints, and throws on any failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { hasProjectConfig, initProject, setProjectRoots } from '@palimtex/core';
import { callInTarget, evaluateInTarget } from './devtools.mjs';

/** Temporary fixture copies, one per workspace folder, keyed by folder name (see run.mjs). */
export const projects = JSON.parse(process.env.PALIMTEX_SCENARIO_PROJECTS ?? '{}');
/** The extension development path VS Code loaded PalimTeX from. */
export const extensionDir = process.env.PALIMTEX_SCENARIO_EXTENSION ?? '';
/** The reviewer name the throwaway profile sets in palimtex.authorName (taken over once). */
export const AUTHOR = 'scenario-reviewer';
const devtoolsPort = process.env.PALIMTEX_SCENARIO_DEVTOOLS_PORT;

/**
 * What PalimTeX wrote to its output channel (the PalimTeX log) so far: VS Code keeps each output
 * channel in a file in the profile's log folder. Undefined before it has written anything.
 */
export function palimtexLog() {
  const files = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/-PalimTeX\.log$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(process.env.PALIMTEX_SCENARIO_USER_DATA ?? '', 'logs'));
  if (files.length === 0) return undefined;
  return files.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

/** How each fixture copy is set up when a scenario needs it initialized. */
const SETUPS = {
  'basic-paper': { rootTex: 'main.tex' },
  'away-paper': { rootTex: 'main.tex' },
  'older-paper': { rootTex: 'main.tex' },
  'two-doc-paper': {
    rootTex: 'src/article.tex',
    roots: [
      { path: 'src/article.tex', role: 'main' },
      { path: 'src/supplement.tex', role: 'supplement' },
    ],
  },
};

/** Initialize a fixture copy through core, as `palimtex init` would (once); returns its folder. */
export function setUpProject(name) {
  const dir = projects[name];
  const setup = SETUPS[name];
  check(dir && setup, `no fixture copy set up as ${name}`);
  if (!hasProjectConfig(dir)) {
    initProject(dir, { rootTex: setup.rootTex });
    if (setup.roots) setProjectRoots(dir, setup.roots);
  }
  return dir;
}

const queue = [];
export function scenario(name, fn, { timeout = 30000 } = {}) {
  queue.push({ name, fn, timeout });
}

export function check(condition, detail) {
  if (!condition) throw new Error(detail);
}

/**
 * Poll `probe` until it returns a truthy value (returned) or `timeout` ms pass. Use this to wait
 * for a real outcome (a tab, a file, an event); never wait a fixed time instead.
 */
export async function waitFor(what, probe, { timeout = 15000, interval = 50 } = {}) {
  const deadline = Date.now() + timeout;
  const step = { what, since: Date.now() };
  waiting.push(step);
  let lastError;
  try {
    for (;;) {
      try {
        const value = await probe();
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `timed out after ${timeout} ms waiting for ${what}${lastError ? ` (${lastError.message})` : ''}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  } finally {
    waiting.splice(waiting.indexOf(step), 1);
  }
}

/** The `waitFor` steps in progress, so a scenario that runs out of time says where it was. */
const waiting = [];

/** The PalimTeX extension as VS Code loaded it from the development path. */
export function palimtexExtension() {
  const ext = vscode.extensions.all.find(
    (candidate) => path.resolve(candidate.extensionPath) === path.resolve(extensionDir),
  );
  check(ext, `PalimTeX is not loaded from ${extensionDir}`);
  return ext;
}

export const allTabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs);

/** The open tab of custom editor `viewType` on `file`, if any. */
export function customEditorTab(viewType, file) {
  return allTabs().find(
    (tab) =>
      tab.input instanceof vscode.TabInputCustom &&
      tab.input.viewType === viewType &&
      path.resolve(tab.input.uri.fsPath) === path.resolve(file),
  );
}

/** The open webview panel tab whose view type ends with `viewType` (VS Code adds a prefix). */
export function webviewPanelTab(viewType, labelPart = '') {
  return allTabs().find(
    (tab) =>
      tab.input instanceof vscode.TabInputWebview &&
      tab.input.viewType.endsWith(viewType) &&
      tab.label.includes(labelPart),
  );
}

export function textEditorTab(file) {
  return allTabs().find(
    (tab) =>
      tab.input instanceof vscode.TabInputText &&
      path.resolve(tab.input.uri.fsPath) === path.resolve(file),
  );
}

export async function openTextEditor(file) {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  return vscode.window.showTextDocument(document, { preview: false });
}

/** Replace the first `find` in `document` with `replacement` through a WorkspaceEdit. */
export async function editText(document, find, replacement) {
  const text = document.getText();
  const at = text.indexOf(find);
  check(at >= 0, `"${find}" not found in ${path.basename(document.uri.fsPath)}`);
  const edit = new vscode.WorkspaceEdit();
  edit.replace(
    document.uri,
    new vscode.Range(document.positionAt(at), document.positionAt(at + find.length)),
    replacement,
  );
  check(await vscode.workspace.applyEdit(edit), 'the WorkspaceEdit was not applied');
}

/**
 * Leave the window as a scenario found it: revert unsaved documents (so nothing prompts to
 * save), close every editor and dismiss notifications.
 */
export async function resetWindow() {
  for (const document of vscode.workspace.textDocuments.filter((doc) => doc.isDirty)) {
    await vscode.window.showTextDocument(document, { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await waitFor(`${path.basename(document.uri.fsPath)} reverted`, () => !document.isDirty);
  }
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await waitFor('every editor closed', () => allTabs().length === 0);
  await vscode.commands.executeCommand('notifications.clearAll');
}

/**
 * Run `command` without waiting on it, and dismiss notifications until it settles: commands that
 * end with a message offering buttons only return once that message is closed.
 */
export async function runDismissing(command, args, { timeout = 15000 } = {}) {
  let settled = false;
  let failure;
  const running = Promise.resolve(vscode.commands.executeCommand(command, ...args)).then(
    () => {
      settled = true;
    },
    (error) => {
      settled = true;
      failure = error;
    },
  );
  await waitFor(
    `${command} to finish`,
    async () => {
      if (!settled) await vscode.commands.executeCommand('notifications.clearAll');
      return settled;
    },
    { timeout, interval: 200 },
  );
  await running;
  if (failure) throw failure;
}

/**
 * Run `fn(document, arg)` inside the open webview whose page title is `title` (Document View,
 * PDF View, the review sidebar, the Settings page), over the DevTools protocol, and return its
 * result; undefined while no such webview is loaded. `fn` must be self-contained: it is sent as
 * source text and runs in the webview, so it can read the page and click its buttons.
 */
export async function inWebview(title, fn, arg = null) {
  const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
  // VS Code hosts each webview's page in an inner frame of its own vscode-webview:// frame.
  const expression = `(() => {
    const doc = document.getElementById('active-frame')?.contentDocument;
    if (!doc || doc.readyState === 'loading' || doc.title !== ${JSON.stringify(title)}) return null;
    return (${fn.toString()})(doc, ${JSON.stringify(arg)});
  })()`;
  for (const target of targets) {
    if (target.type !== 'iframe' || !target.url.startsWith('vscode-webview://')) continue;
    let value;
    try {
      value = await evaluateInTarget(target.webSocketDebuggerUrl, expression);
    } catch {
      continue; // The frame went away while it was asked.
    }
    if (value !== null && value !== undefined) return value;
  }
  return undefined;
}

/**
 * Run `fn(document, arg)` in VS Code's own window (the workbench page) over the DevTools
 * protocol, e.g. to see whether the side bar is shown; undefined when it cannot be read.
 */
export async function inWorkbench(fn, arg = null) {
  const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
  const expression = `(() => (${fn.toString()})(document, ${JSON.stringify(arg)}))()`;
  for (const target of targets) {
    if (target.type !== 'page' || !target.url.includes('workbench')) continue;
    try {
      const value = await evaluateInTarget(target.webSocketDebuggerUrl, expression);
      if (value !== null && value !== undefined) return value;
    } catch {
      continue; // The window is reloading.
    }
  }
  return undefined;
}

/**
 * Send mouse and key events to VS Code's window as the operating system does for a person's
 * mouse and keyboard (DevTools `Input` domain on the workbench page): a click focuses what is
 * under it, inside a webview too, and a key goes to the focused element and through VS Code's
 * keybindings as a real key press does. `calls` are `Input.*` calls, e.g. from `keyPress`.
 */
export async function inputInWindow(calls) {
  const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
  const target = targets.find((t) => t.type === 'page' && t.url.includes('workbench'));
  check(target, 'VS Code window not found over DevTools');
  return callInTarget(target.webSocketDebuggerUrl, calls);
}

/** Key codes of the letters and named keys `keyPress` sends. */
const KEY_CODES = { Escape: 27, Enter: 13, Backspace: 8, End: 35, Home: 36, Tab: 9 };

/**
 * `Input` calls pressing `key` ('c', 'Escape') with modifiers held: `meta` (Cmd on macOS),
 * `ctrl`, `shift`, `alt`. A letter's key code is its upper-case character code.
 */
export function keyPress(key, { meta = false, ctrl = false, shift = false, alt = false } = {}) {
  const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (meta ? 4 : 0) | (shift ? 8 : 0);
  const letter = key.length === 1;
  const code = letter ? `Key${key.toUpperCase()}` : key;
  const keyCode = letter ? key.toUpperCase().charCodeAt(0) : KEY_CODES[key];
  const event = { modifiers, key, code, windowsVirtualKeyCode: keyCode };
  return [
    { method: 'Input.dispatchKeyEvent', params: { type: 'rawKeyDown', ...event } },
    { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...event } },
  ];
}

/** `Input` calls typing `text` one character at a time, as a keyboard does. */
export function typeKeys(text) {
  return [...text].flatMap((char) => [
    {
      method: 'Input.dispatchKeyEvent',
      params: { type: 'keyDown', key: char, text: char, unmodifiedText: char },
    },
    { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', key: char } },
  ]);
}

/** `Input` calls pressing the left mouse button at `from` and letting go at `to` (a click if same). */
export function mouseDrag(from, to = from) {
  const mouse = (type, { x, y }, extra = {}) => ({
    method: 'Input.dispatchMouseEvent',
    params: { type, x, y, button: 'left', clickCount: 1, ...extra },
  });
  const steps = [mouse('mouseMoved', from, { button: 'none' }), mouse('mousePressed', from)];
  for (let i = 1; i <= 5; i += 1) {
    const at = { x: from.x + ((to.x - from.x) * i) / 5, y: from.y + ((to.y - from.y) * i) / 5 };
    steps.push(mouse('mouseMoved', at, { buttons: 1 }));
  }
  steps.push(mouse('mouseReleased', to));
  return steps;
}

/**
 * Where a point of webview `title` is in VS Code's window, for `inputInWindow`: `fn(document,
 * arg)` runs in the webview's page (as in `inWebview`) and returns a point in that page, or null;
 * undefined while the webview or the point is not there.
 */
export async function webviewPointInWindow(title, fn, arg = null) {
  const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
  const expression = `(() => {
    const frame = document.getElementById('active-frame');
    const doc = frame?.contentDocument;
    if (!doc || doc.readyState === 'loading' || doc.title !== ${JSON.stringify(title)}) return null;
    const point = (${fn.toString()})(doc, ${JSON.stringify(arg)});
    if (!point) return null;
    const box = frame.getBoundingClientRect();
    return { x: box.left + point.x, y: box.top + point.y };
  })()`;
  for (const target of targets) {
    if (target.type !== 'iframe' || !target.url.startsWith('vscode-webview://')) continue;
    let inFrame;
    try {
      inFrame = await evaluateInTarget(target.webSocketDebuggerUrl, expression);
    } catch {
      continue; // The frame went away while it was asked.
    }
    if (!inFrame) continue;
    // The webview's own frame in VS Code's window is the one loading this target's page.
    const frameBox = await inWorkbench((doc, url) => {
      const frame = [...doc.querySelectorAll('iframe')].find((f) => f.src === url);
      const box = frame?.getBoundingClientRect();
      return box ? { x: box.left, y: box.top } : null;
    }, target.url);
    if (!frameBox) continue;
    return { x: frameBox.x + inFrame.x, y: frameBox.y + inFrame.y };
  }
  return undefined;
}

/**
 * Click with the mouse, as a person does, at the point `fn(document, arg)` returns in webview
 * `title` (see `webviewPointInWindow`), once it is there and has stopped moving (the editor area
 * settles after a view opens). Returns the point clicked in VS Code's window.
 */
export async function clickInWebview(title, fn, arg = null) {
  let last;
  const at = await waitFor(
    `a still point to click in ${title}`,
    async () => {
      const point = await webviewPointInWindow(title, fn, arg);
      const still = point && last && point.x === last.x && point.y === last.y;
      last = point;
      return still ? point : undefined;
    },
    { interval: 200 },
  );
  await inputInWindow(mouseDrag(at));
  return at;
}

/** Wait until webview `title` shows `text` in its page. */
export function waitForWebviewText(title, text, options) {
  return waitFor(
    `${title} to show "${text}"`,
    () => inWebview(title, (doc, wanted) => doc.body.innerText.includes(wanted), text),
    options,
  );
}

function withTimeout(promise, ms, name) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(async () => {
        // Say where it was: the steps it was waiting on and the webview pages open then.
        const steps = waiting.map(
          (s) => `${s.what} (${Math.round((Date.now() - s.since) / 100) / 10} s)`,
        );
        const pages = await webviewTitles().catch((error) => `unknown (${error.message})`);
        reject(
          new Error(
            `${name}: did not finish within ${ms} ms; waiting for: ${steps.join(', ') || 'no waitFor step'}; webview pages: ${pages}`,
          ),
        );
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The titles of the webview pages VS Code has open now, with how many have each. */
async function webviewTitles() {
  const targets = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json();
  const counts = new Map();
  for (const target of targets) {
    if (target.type !== 'iframe' || !target.url.startsWith('vscode-webview://')) continue;
    let title;
    try {
      title = await evaluateInTarget(
        target.webSocketDebuggerUrl,
        `document.getElementById('active-frame')?.contentDocument?.title ?? '(no page)'`,
      );
    } catch {
      title = '(went away)';
    }
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  return [...counts].map(([title, n]) => (n > 1 ? `${title} ×${n}` : title)).join(', ') || 'none';
}

export async function finish() {
  const resultsFile = process.env.PALIMTEX_SCENARIO_RESULTS;
  const filter = process.env.PALIMTEX_SCENARIO_FILTER ?? '';
  let failures = 0;
  for (const { name, fn, timeout } of queue) {
    if (filter && !name.includes(filter)) continue;
    const started = Date.now();
    let result;
    try {
      // A scenario may resolve to a note for the report (what it saw, e.g. the host's zone).
      const note = await withTimeout(Promise.resolve().then(fn), timeout, name);
      result = { name, pass: true, ...(typeof note === 'string' ? { note } : {}) };
    } catch (error) {
      failures += 1;
      result = { name, pass: false, detail: String((error && error.message) || error) };
    }
    result.ms = Date.now() - started;
    if (resultsFile) fs.appendFileSync(resultsFile, `${JSON.stringify(result)}\n`);
    try {
      await resetWindow();
    } catch (error) {
      failures += 1;
      const detail = `could not reset the window after "${name}": ${error.message}`;
      if (resultsFile) {
        fs.appendFileSync(
          resultsFile,
          `${JSON.stringify({ name: 'reset', pass: false, detail, ms: 0 })}\n`,
        );
      }
    }
  }
  if (resultsFile) fs.appendFileSync(resultsFile, `${JSON.stringify({ done: true, failures })}\n`);
  if (failures > 0) throw new Error(`${failures} scenario(s) failed`);
}
