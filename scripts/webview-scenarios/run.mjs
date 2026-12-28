#!/usr/bin/env node
/**
 * Browser scenarios for known failures (docs/known-failures.md): the bundled PDF View and
 * Document View webviews driven in headless Chrome over the DevTools protocol, against a
 * generated PDF with invented content (and one with line numbers). Run after `npm run build`:
 *
 *   npm run test:webview            # all pages
 *   npm run test:webview -- pdf     # only pages whose name contains "pdf"
 *
 * Set CHROME_PATH to use a specific Chrome/Chromium. Without one, the run is skipped.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const dist = path.join(repoRoot, 'packages', 'extension', 'dist');
/** The desktop app's stylesheet for these pages, for the pages that check the calm look (D58). */
const appTheme = path.join(repoRoot, 'packages', 'app', 'src', 'webview', 'theme.css');
/**
 * The desktop app's own window, for the pages that press keys in all of it (app-window.js): its
 * page and the first script of every view, bundled as packages/app/scripts/build.mjs does it when
 * first asked for.
 */
const appSrc = path.join(repoRoot, 'packages', 'app', 'src');
const appFiles = {
  'workbench.css': path.join(appSrc, 'workbench', 'workbench.css'),
  'xterm.css': path.join(repoRoot, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'),
};
const appScripts = {
  'workbench.js': path.join(appSrc, 'workbench', 'main.ts'),
  'bootstrap.js': path.join(appSrc, 'webview', 'bootstrap.ts'),
  // Asked for by the window's page itself, beside it.
  'microphone-worklet.js': path.join(appSrc, 'workbench', 'microphone-worklet.ts'),
};
const bundled = new Map();
function appScript(name) {
  if (!bundled.has(name)) {
    const built = esbuild.build({
      entryPoints: [appScripts[name]],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome130',
      write: false,
      logLevel: 'warning',
    });
    bundled.set(
      name,
      built.then(({ outputFiles }) => outputFiles[0].contents),
    );
  }
  return bundled.get(name);
}
/** Invented projects, for the pages that show a whole one: served under /fixtures/. */
const fixtures = path.join(repoRoot, 'tests', 'fixtures');
/** The built core, for a stand-in host that does what the extension does with it: /core/. */
const core = path.join(repoRoot, 'packages', 'core', 'dist');
const diff = path.join(repoRoot, 'node_modules', 'diff', 'libesm');
const pagesDir = process.env.WEBVIEW_SCENARIOS_PAGES_DIR || path.join(here, 'pages');
const filter = process.argv[2] ?? '';

/** Wait for `<profile>/DevToolsActivePort` and return the page target WebSocket URL. */
async function waitForPageTarget(profile, getExitState, wait) {
  const activePortPath = path.join(profile, 'DevToolsActivePort');
  let debugPort = null;
  for (let i = 0; i < 50 && debugPort === null; i += 1) {
    const exitState = getExitState();
    if (exitState) throw new Error(exitState);
    if (fs.existsSync(activePortPath)) {
      const lines = fs.readFileSync(activePortPath, 'utf8').split(/\r?\n/);
      const parsed = Number.parseInt((lines[0] ?? '').trim(), 10);
      if (lines.length >= 2 && Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        debugPort = parsed;
        break;
      }
    }
    await wait(200);
  }
  if (debugPort === null) throw new Error(`timed out waiting for ${activePortPath}`);
  const listUrl = `http://127.0.0.1:${debugPort}/json/list`;
  for (let i = 0; i < 50; i += 1) {
    const exitState = getExitState();
    if (exitState) throw new Error(exitState);
    try {
      const targets = await (await fetch(listUrl)).json();
      const target = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (target) return target.webSocketDebuggerUrl;
    } catch {
      // Chrome is still starting its DevTools HTTP endpoint.
    }
    await wait(200);
  }
  throw new Error(`no DevTools page target found at ${listUrl}`);
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

/**
 * A two-page PDF: body text, a figure area with no text inside, a caption, and a far paragraph.
 * `moved`: a later build of it, with a line added above page 1's first sentence (served as
 * moved.pdf; KF D21, a draft placed again by its words). With more `pages` (long.pdf and
 * long-moved.pdf) it is a long paper, of which only the pages near the view are drawn (KF D100).
 */
async function makeScenarioPdf({ moved = false, pages = 2 } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= pages; n += 1) {
    const page = doc.addPage([612, 792]);
    const pushed = moved && n === 1;
    if (pushed)
      page.drawText('An added line now opens this page.', { x: 72, y: 720, size: 10, font });
    page.drawText(`Page ${n}. The second layout shortened the slowest station.`, {
      x: 72,
      y: pushed ? 650 : 720,
      size: 10,
      font,
    });
    page.drawRectangle({ x: 150, y: 420, width: 300, height: 200, color: rgb(0.85, 0.9, 1) });
    page.drawText(`Figure ${n}. Assembly time per station.`, { x: 150, y: 400, size: 10, font });
    page.drawText('A paragraph far below the figure.', { x: 72, y: 120, size: 10, font });
  }
  return Buffer.from(await doc.save());
}

/**
 * A two-column page with `lineno`-style numbers in both outer margins, 10 pt from the text
 * (D11). Left numbers come after their line in the text layer, right ones before it: both
 * orders put a number inside a selection that spans lines. Below them, two unnumbered lines
 * with words next to commas, brackets, a hyphen and an apostrophe (D33's comment handles).
 */
const LINENO_LINES = {
  left: [
    'Each layout was timed over one week.',
    'The second layout shortened the wait.',
    'Other layouts stayed close together.',
  ],
  right: [
    'Error rates by shift are in tables.',
    'Night shifts saw the fewest stops.',
    'Day shifts had the longest queues.',
  ],
  below: [
    'Night shifts, by contrast, had fewer stops.',
    "The timer's re-checked count (weekly) held.",
  ],
};
async function makeLinenoPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const size = 10;
  const top = 700;
  LINENO_LINES.left.forEach((line, i) => {
    const y = top - i * 14;
    const number = String(i + 1);
    page.drawText(line, { x: 72, y, size, font });
    page.drawText(number, { x: 62 - font.widthOfTextAtSize(number, size), y, size, font });
  });
  LINENO_LINES.right.forEach((line, i) => {
    const y = top - i * 14;
    page.drawText(String(i + 4), { x: 552, y, size, font });
    page.drawText(line, { x: 542 - font.widthOfTextAtSize(line, size), y, size, font });
  });
  LINENO_LINES.below.forEach((line, i) => {
    page.drawText(line, { x: 72, y: top - 100 - i * 14, size, font });
  });
  return Buffer.from(await doc.save());
}

const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.pdf': 'application/pdf',
};

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.log('webview scenarios skipped: no Chrome found (set CHROME_PATH)');
    return 0;
  }
  for (const file of [
    'webview-pdf.js',
    'webview-pdf.css',
    'webview-pdf.worker.mjs',
    'webview-doc.js',
    'webview-doc.css',
    'webview-settings.js',
    'webview-settings.css',
    'webview-sidebar.js',
    'webview-sidebar.css',
  ]) {
    if (!fs.existsSync(path.join(dist, file))) {
      console.error(`missing ${file}: run npm run build first`);
      return 1;
    }
  }
  const pages = fs.existsSync(pagesDir)
    ? fs
        .readdirSync(pagesDir)
        .filter((p) => p.endsWith('.html') && p.includes(filter))
        .sort()
    : [];
  if (pages.length === 0) {
    console.error(
      filter
        ? `webview scenarios: no pages matched filter "${filter}"`
        : `webview scenarios: no scenario pages found in ${pagesDir}`,
    );
    return 1;
  }
  const pdfs = {
    'scenario.pdf': await makeScenarioPdf(),
    'moved.pdf': await makeScenarioPdf({ moved: true }),
    'long.pdf': await makeScenarioPdf({ pages: 40 }),
    'long-moved.pdf': await makeScenarioPdf({ pages: 41, moved: true }),
    'lineno.pdf': await makeLinenoPdf(),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const name = path.basename(url.pathname);
    if (name in appScripts) {
      appScript(name).then(
        (script) => res.writeHead(200, { 'content-type': types['.js'] }).end(script),
        () => res.writeHead(500).end(),
      );
      return;
    }
    const file =
      name in pdfs
        ? null
        : url.pathname.startsWith('/app/')
          ? (appFiles[name] ?? '')
          : url.pathname.startsWith('/fixtures/')
            ? path.join(fixtures, url.pathname.slice('/fixtures/'.length))
            : url.pathname.startsWith('/core/')
              ? path.join(core, url.pathname.slice('/core/'.length))
              : url.pathname.startsWith('/diff/')
                ? path.join(diff, url.pathname.slice('/diff/'.length))
                : name === 'app-theme.css'
                  ? appTheme
                  : fs.existsSync(path.join(pagesDir, name))
                    ? path.join(pagesDir, name)
                    : fs.existsSync(path.join(here, name))
                      ? path.join(here, name)
                      : path.join(dist, name);
    if (!file) {
      res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdfs[name]);
      return;
    }
    if (!fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' });
    // A browser finds no package by its name.
    if (file.startsWith(core))
      res.end(fs.readFileSync(file, 'utf8').replace(`from 'diff'`, `from '/diff/index.js'`));
    else fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-webview-scenarios-'));
  const browser = spawn(
    chrome,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      '--window-size=1400,1200',
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let browserExited = null;
  let browserError = null;
  browser.once('exit', (code, signal) => {
    browserExited = { code, signal };
  });
  browser.once('error', (error) => {
    browserError = error;
  });
  const getExitState = () => {
    if (browserError) return `Chrome failed to start: ${browserError.message}`;
    if (browserExited) {
      return `Chrome exited early before DevTools was ready (code=${browserExited.code}, signal=${browserExited.signal})`;
    }
    return null;
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let failures = 0;
  let total = 0;
  try {
    let wsUrl;
    try {
      wsUrl = await waitForPageTarget(profile, getExitState, wait);
    } catch (error) {
      console.error(`webview scenarios: ${error.message}`);
      return 1;
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('DevTools WebSocket error')), {
        once: true,
      });
      ws.addEventListener('close', () => reject(new Error('DevTools WebSocket closed')), {
        once: true,
      });
    });
    let id = 0;
    const pending = new Map();
    const errors = [];
    let wsClosed = false;
    ws.addEventListener('close', () => {
      wsClosed = true;
      for (const resolve of pending.values()) resolve({ error: { message: 'WebSocket closed' } });
      pending.clear();
    });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(
          msg.params.exceptionDetails?.exception?.description ??
            msg.params.exceptionDetails?.text ??
            'exception',
        );
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        if (wsClosed || ws.readyState !== WebSocket.OPEN) {
          resolve({ error: { message: 'WebSocket closed' } });
          return;
        }
        id += 1;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    await send('Runtime.enable');
    await send('Page.enable');
    // The app's window asks before it closes with unsaved text: going to the next page is meant.
    // Nothing else may ask in the browser's own box, where nobody could answer in VS Code either.
    ws.addEventListener('message', (event) => {
      const { method, params } = JSON.parse(event.data);
      if (method !== 'Page.javascriptDialogOpening') return;
      const isLeaving = params.type === 'beforeunload';
      if (!isLeaving) {
        failures += 1;
        console.log(`✗ a page asked in the browser's own box (${params.type}): ${params.message}`);
      }
      void send('Page.handleJavaScriptDialog', { accept: isLeaving });
    });
    // A page presses real keys and composes words through here (scenario-kit.js, `devtools`).
    await send('Runtime.addBinding', { name: '__devtools' });
    ws.addEventListener('message', async (event) => {
      const { method, params } = JSON.parse(event.data);
      if (method !== 'Runtime.bindingCalled' || params.name !== '__devtools') return;
      const asked = JSON.parse(params.payload);
      if (asked.method.startsWith('Input.')) await send(asked.method, asked.params);
      await send('Runtime.evaluate', { expression: `window.__devtoolsDone(${asked.id})` });
    });
    for (const page of pages) {
      errors.length = 0;
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/${page}` });
      const expectedPort = String(port);
      const expectedPath = `/${page}`;
      const evalExpr = `(() => {
        if (location.port !== ${JSON.stringify(expectedPort)} || location.pathname !== ${JSON.stringify(expectedPath)}) return null;
        if (!window.__done) return null;
        return JSON.stringify({
          results: window.__results,
          expectedCount: window.__expectedCount,
        });
      })()`;
      let payload = null;
      for (let i = 0; i < 300 && !payload && !wsClosed; i += 1) {
        await wait(200);
        const r = await send('Runtime.evaluate', {
          expression: evalExpr,
          returnByValue: true,
        });
        if (r.result?.result?.value) payload = JSON.parse(r.result.result.value);
      }
      if (!payload) {
        failures += 1;
        const reason = errors.length ? ` (${errors[0]})` : wsClosed ? ' (Chrome closed)' : '';
        console.log(`✗ ${page}: did not finish${reason}`);
        for (const error of errors) console.log(`  page error: ${error}`);
        continue;
      }
      const { results, expectedCount } = payload;
      if (!Array.isArray(results)) {
        failures += 1;
        console.log(`✗ ${page}: invalid results (expected array, got ${typeof results})`);
        for (const error of errors) console.log(`✗ ${page} page error: ${error}`);
        continue;
      }
      for (const result of results) {
        total += 1;
        if (!result.pass) failures += 1;
        console.log(
          `${result.pass ? '✓' : '✗'} ${page} ${result.name}${result.pass ? '' : `\n    ${result.detail}`}`,
        );
      }
      if (results.length === 0) {
        failures += 1;
        console.log(
          `✗ ${page}: ran 0 scenarios (expected ${typeof expectedCount === 'number' ? expectedCount : 'number'}, got 0)`,
        );
      } else if (typeof expectedCount !== 'number' || results.length !== expectedCount) {
        failures += 1;
        console.log(
          `✗ ${page}: scenario count mismatch (expected ${expectedCount}, got ${results.length})`,
        );
      }
      if (errors.length > 0) {
        failures += errors.length;
        for (const error of errors) console.log(`✗ ${page} page error: ${error}`);
      }
    }
    ws.close();
  } finally {
    const exited = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill();
    await Promise.race([exited, wait(5000)]);
    server.close();
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A leftover temp profile is harmless.
    }
  }
  console.log(
    failures === 0
      ? `webview scenarios: all ${total} passed (${pages.length} pages)`
      : `webview scenarios: ${failures} failed (${total} scenarios, ${pages.length} pages)`,
  );
  return failures === 0 ? 0 : 1;
}

process.exitCode = await main();
