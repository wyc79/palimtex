/**
 * Shared helpers for webview scenario pages. Each page calls `scenario(name, fn)` for every
 * case, then `finish()`; the runner reads window.__results. The webview's acquireVsCodeApi is
 * replaced by a recorder (window.__posted); its saved state is window.__vscodeState (a page
 * sets it before the bundle loads to start the view as VS Code would after a reload).
 */
window.__posted = [];
window.__results = [];
window.acquireVsCodeApi = () => ({
  postMessage: (m) => window.__posted.push(m),
  getState: () => window.__vscodeState,
  setState: (state) => {
    window.__vscodeState = state;
  },
});
const queue = [];
window.scenario = (name, fn) => queue.push({ name, fn });
window.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
window.posted = (type) => window.__posted.filter((m) => m.type === type);
window.clearPosted = () => {
  window.__posted.length = 0;
};
window.button = (root, text) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === text || b.title === text);
window.check = (condition, detail) => {
  if (!condition) throw new Error(detail);
};
// --- Real input, through DevTools (the runner answers): what the browser does with it included.

const answered = new Map();
let asked = 0;
window.__devtoolsDone = (id) => {
  answered.get(id)?.();
  answered.delete(id);
};
const devtools = (method, params) =>
  new Promise((resolve) => {
    asked += 1;
    answered.set(asked, resolve);
    window.__devtools(JSON.stringify({ id: asked, method, params }));
  });
let lastKey;
window.addEventListener('keydown', (ev) => (lastKey = ev), true);
/** Shortcuts the page let through to its window: VS Code and the app take them from there. */
window.__reachedWindow = [];
window.addEventListener('keydown', (ev) => {
  if (ev.metaKey || ev.ctrlKey) window.__reachedWindow.push(ev.key.toLowerCase());
});
/** What the Edit menu does with a shortcut the page leaves (copying is left out: it would use this computer's clipboard). */
const MENU = { z: 'undo', 'shift+z': 'redo', a: 'selectAll' };
const VIRTUAL = {
  ...{ Enter: 13, Escape: 27, Backspace: 8, ' ': 32 },
  ...{ PageDown: 34, End: 35, ArrowLeft: 37, ArrowDown: 40 },
};
/**
 * Press a key as a person does, on whatever has the focus; `mods`: `mod` (⌘, or Ctrl elsewhere),
 * `shift`. True when the page took it (nothing else gets it then).
 */
window.pressKey = async (key, mods = {}) => {
  const mac = /Mac/.test(navigator.platform);
  const shift = Boolean(mods.shift);
  const params = {
    key: shift && key.length === 1 ? key.toUpperCase() : key,
    code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key,
    windowsVirtualKeyCode:
      VIRTUAL[key] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0),
    modifiers: (mods.mod ? (mac ? 4 : 2) : 0) | (shift ? 8 : 0),
  };
  const text = mods.mod ? undefined : key === 'Enter' ? '\r' : key.length === 1 ? key : undefined;
  const command = mods.mod && MENU[(shift ? 'shift+' : '') + key.toLowerCase()];
  lastKey = undefined;
  await devtools('Input.dispatchKeyEvent', {
    ...params,
    type: text ? 'keyDown' : 'rawKeyDown',
    ...(text ? { text } : {}),
    ...(command ? { commands: [command] } : {}),
  });
  // One pressed in a frame is not heard here.
  const taken = lastKey?.defaultPrevented ?? false;
  await devtools('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
  return taken;
};
/** Click with the mouse at a place of the window. */
window.clickAt = async (x, y) => {
  const at = { x, y, button: 'left', clickCount: 1 };
  for (const type of ['mousePressed', 'mouseReleased'])
    await devtools('Input.dispatchMouseEvent', { ...at, type });
};
/** Press at one place, move to another and let go there. */
window.dragOver = async (x1, y1, x2, y2) => {
  const move = (type, x, y) =>
    devtools('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 });
  await move('mousePressed', x1, y1);
  for (let i = 1; i <= 5; i++) {
    await move('mouseMoved', x1 + ((x2 - x1) * i) / 5, y1 + ((y2 - y1) * i) / 5);
    await window.wait(20);
  }
  await move('mouseReleased', x2, y2);
};
/** Type words key by key, `gap` ms apart. */
window.typeKeys = async (words, gap = 0) => {
  for (const key of words) {
    await window.pressKey(key);
    if (gap) await window.wait(gap);
  }
};
/**
 * One word from an input method (Chinese, Japanese): its letters shown in the text while it is
 * composed, then the word put in for them.
 */
window.composeWord = async (letters, word, gap = 0) => {
  for (let i = 1; i <= letters.length; i++) {
    const text = letters.slice(0, i);
    await devtools('Input.imeSetComposition', { text, selectionStart: i, selectionEnd: i });
    if (gap) await window.wait(gap);
  }
  await devtools('Input.insertText', { text: word });
};

window.finish = async () => {
  for (const { name, fn } of queue) {
    try {
      await fn();
      window.__results.push({ name, pass: true });
    } catch (error) {
      window.__results.push({
        name,
        pass: false,
        detail: String((error && error.message) || error),
      });
    }
  }
  window.__done = true;
};
