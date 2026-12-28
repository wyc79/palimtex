/**
 * Shared helpers for webview scenario pages. Each page calls `scenario(name, fn)` for every
 * case, then `finish()`; the runner reads window.__results. The webview's acquireVsCodeApi is
 * replaced by a recorder (window.__posted); its saved state is window.__vscodeState (a page
 * sets it before the bundle loads to start the view as VS Code would after a reload).
 */
window.__posted = [];
window.__results = [];
window.__expectedCount = 0;
window.__page = location.pathname;
window.acquireVsCodeApi = () => ({
  postMessage: (m) => window.__posted.push(m),
  getState: () => window.__vscodeState,
  setState: (state) => {
    window.__vscodeState = state;
  },
});
const queue = [];
let finishing = false;
window.scenario = (name, fn) => {
  queue.push({ name, fn });
  if (!finishing) window.__expectedCount = queue.length;
};
window.wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
window.posted = (type) => window.__posted.filter((m) => m.type === type);
/** Messages without the number each has for its answer. */
window.unnumbered = (messages) => messages.map((message) => ({ ...message, requestId: undefined }));
window.clearPosted = () => {
  window.__posted.length = 0;
};
window.button = (root, text) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === text || b.title === text);
window.check = (condition, detail) => {
  if (!condition) throw new Error(detail);
};

// --- What things are called on screen: the host sends that with each message, worked out from the
// history. A page's made-up messages get the names it would send: who made it and its number.

const numberIn = (id) => Number(/\d+$/.exec(id)?.[0]);
const nameOf = (who, id) => [who, numberIn(id)].filter(Boolean).join(' · ');
const WORDS = { BLD: 'PDF', R: 'Round', SEND: 'Request', BATCH: 'Batch' };
const suggester = ({ by, provenance }) => by ?? provenance?.agentName ?? provenance?.author;
/** Every comment, suggestion, round and request a message holds, by number. */
function namesIn(message) {
  const shown = {};
  // Document View has the suggestions beside their batches, not in them.
  const ofBatch = Object.fromEntries((message.batches ?? []).map((b) => [b.batchId, suggester(b)]));
  const look = (value, who) => {
    if (Array.isArray(value)) value.forEach((item) => look(item, who));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const by = suggester(value) ?? ofBatch[value.batchId] ?? who;
    const author = typeof value.author === 'object' ? value.author?.name : value.author;
    if (value.commentId && value.body !== undefined && author)
      shown[value.commentId] ??= nameOf(author, value.commentId);
    if (value.revisionId && !value.commentId && by)
      shown[value.revisionId] ??= nameOf(by, value.revisionId);
    for (const key of ['requestId', 'roundId', 'batchId'])
      if (typeof value[key] === 'string') {
        const [kind] = /^[A-Z]+/.exec(value[key]) ?? [];
        shown[value[key]] ??=
          key === 'batchId' && value.name ? value.name : `${WORDS[kind]} ${numberIn(value[key])}`;
      }
    Object.values(value).forEach((item) => look(item, by));
  };
  look(message);
  return shown;
}
const NAMED = ['document.load', 'state.update', 'sidebar.snapshot'];
/** What is marked on a PDF's pages, each with its name. */
const named = (pin) => ({
  shown: nameOf(pin.author ?? (pin.kind === 'revision' ? 'Agent' : 'reviewer'), pin.id),
  ...pin,
  ...(pin.change?.answers && {
    change: {
      ...pin.change,
      answers: pin.change.answers.map((answer) => ({
        shown: nameOf(answer.author ?? 'reviewer', answer.commentId),
        ...answer,
      })),
    },
  }),
});
/** A page's message as the host would send it: with the names, and what goes with them. */
function asSent(message) {
  if (message?.overlays) return { ...message, overlays: message.overlays.map(named) };
  if (!NAMED.includes(message?.type)) return message;
  const holder = message.snapshot ?? message;
  const shown = { ...namesIn(holder), ...holder.shown };
  const fill = (value) => {
    if (Array.isArray(value)) return value.map(fill);
    if (!value || typeof value !== 'object') return value;
    const filled = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fill(item)]),
    );
    if (value.entryId) filled.happened ??= value.summary;
    if (value.revisionId && value.commentIds) filled.cited ??= [];
    if (value.batchId && value.revisions && value.provenance) filled.by ??= suggester(value);
    return filled;
  };
  const complete = { ...(message.snapshot ? fill(holder) : holder), shown };
  return message.snapshot ? { ...message, snapshot: complete } : complete;
}
const { postMessage: postAsItIs } = window;
window.postMessage = (message, ...rest) => postAsItIs.call(window, asSent(message), ...rest);
/**
 * For the app's window (app-window.js), which knows a view by the page that posts: a page posts
 * to it itself again. Returned: what a message to a view is as the host sends it.
 */
window.asTheHostSends = () => {
  window.postMessage = postAsItIs;
  return asSent;
};
/** No whole number of a thing (`C001`, `REV-k7qm-012`) is on screen in `root`, also on pointing. */
window.checkNoNumbers = (root, where) => {
  const texts = [root.innerText ?? root.textContent];
  for (const el of root.querySelectorAll('[title], [aria-label], [placeholder]')) {
    if (el.getClientRects().length === 0) continue;
    texts.push(
      ...['title', 'aria-label', 'placeholder'].map((name) => el.getAttribute(name) ?? ''),
    );
  }
  const found = texts
    .join('\n')
    .match(/(?<![\w/.-])(?:C|R|REV-|BATCH-|SEND-|SES-|CKP-|BLD-)(?:-?[a-z0-9]{2,}-)?\d{3,}(?!\w)/g);
  window.check(!found, `${where} shows ${[...new Set(found ?? [])].join(', ')}`);
};
/**
 * A comment as a page makes it up for KF-D186: `typed` has a line in the form of a checked quote
 * that nobody checked, `checked` one that was, and says so beside its text as the host does.
 */
window.QUOTED = {
  typed: 'It says so.\n\nrivers2019moss, page 4 of the PDF: “Moss grows faster in shade”',
  checked: {
    body: 'It says the opposite.\n\nrivers2019moss, page 4 of the PDF: “Moss grows slower in shade”',
    checkedQuote: {
      reference: 'rivers2019moss',
      pages: [4],
      words: 'Moss grows slower in shade',
    },
  },
};
/** What `root` shows as checked against a PDF, on screen: the words, and what is said of them. */
window.checkedQuotes = (root) =>
  [...root.querySelectorAll('.palimtex-checked-quote')]
    .filter((box) => box.checkVisibility() && box.getBoundingClientRect().height > 0)
    .map((box) => [...box.children].map((part) => part.innerText.trim()).join(' | '));
/** The two of {@link QUOTED}, each on its card: one shown as checked, the other as it was typed. */
window.checkQuotesOn = (checked, typed, where) => {
  const one = '“Moss grows slower in shade” | Checked against the PDF of rivers2019moss, page 4';
  window.check(window.checkedQuotes(checked).join() === one, `${where}: ${checked.innerText}`);
  // Not a second time, as the text it is stored as.
  window.check(!/of the PDF:/.test(checked.innerText), `${where}, twice: ${checked.innerText}`);
  window.check(checked.innerText.includes('It says the opposite.'), `${where}: its words are gone`);
  window.check(window.checkedQuotes(typed).length === 0, `${where}: ${typed.innerText}`);
  window.check(
    typed.innerText.includes('rivers2019moss, page 4 of the PDF: “Moss grows faster in shade”'),
    `${where}, not as typed: ${typed.innerText}`,
  );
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
  ...{ PageDown: 34, End: 35, ArrowLeft: 37, ArrowDown: 40, Delete: 46 },
};
/**
 * Press a key as a person does, on whatever has the focus; `mods`: `mod` (⌘, or Ctrl elsewhere),
 * `shift`, `alt` (⌥). True when the page took it (nothing else gets it then).
 */
window.pressKey = async (key, mods = {}) => {
  const mac = /Mac/.test(navigator.platform);
  const shift = Boolean(mods.shift);
  const params = {
    key: shift && key.length === 1 ? key.toUpperCase() : key,
    code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key,
    windowsVirtualKeyCode:
      VIRTUAL[key] ?? (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0),
    modifiers: (mods.mod ? (mac ? 4 : 2) : 0) | (shift ? 8 : 0) | (mods.alt ? 1 : 0),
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
/** Press the mouse, let something happen while it is held, and let go: no hand is quicker. */
window.holdAt = async (x, y, meanwhile) => {
  const at = { x, y, button: 'left', clickCount: 1 };
  await devtools('Input.dispatchMouseEvent', { ...at, type: 'mousePressed' });
  await meanwhile();
  await devtools('Input.dispatchMouseEvent', { ...at, type: 'mouseReleased' });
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
const compose = async (letters, gap = 0) => {
  for (let i = 1; i <= letters.length; i++) {
    const text = letters.slice(0, i);
    await devtools('Input.imeSetComposition', { text, selectionStart: i, selectionEnd: i });
    if (gap) await window.wait(gap);
  }
};
/** The letters of a word from an input method, which goes on until `putIn` ends it with the word. */
window.composeLetters = compose;
/** Words put in without a key: dictated, or picked in the panel of emoji. */
window.putIn = (text) => devtools('Input.insertText', { text });
/**
 * One word from an input method (Chinese, Japanese): its letters shown in the text while it is
 * composed, then the word put in for them.
 */
window.composeWord = async (letters, word, gap = 0) => {
  await compose(letters, gap);
  await window.putIn(word);
};
/** The same, given up with Escape before a word is picked. */
window.giveUpWord = async (letters, gap = 0) => {
  await compose(letters, gap);
  await devtools('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
};

window.finish = async () => {
  finishing = true;
  window.__expectedCount = queue.length;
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
