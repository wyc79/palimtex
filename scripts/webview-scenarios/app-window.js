/**
 * The desktop app's window in a browser: its own page (packages/app/src/workbench, bundled by the
 * runner) with stand-ins for the main process and the extension host, and the extension's real
 * pages in its frames, each with the app's own first script and stylesheet. Loaded after
 * scenario-kit.js and before /app/workbench.js.
 *
 * A page gives the paper (`appWindow({ paper, files, texts, views, keptTexts })`), and with
 * `commands` those the extension puts above it, each run by `onCommand`; with `dictation` what is
 * said into the window (`write(sound)`, `putRight`, `begin`); then clicks (`clickOn`) and
 * presses keys (`press`) as a person does: the page with the focus has a key first, and on a Mac
 * the menu what a view leaves.
 */
const { clickAt, pressKey, wait } = window;
const asSent = window.asTheHostSends();

const FOLDER = '/invented/station-paper';
const isMac = /Mac/.test(navigator.platform);
const relPathOf = ({ path }) => path.slice(FOLDER.length + 1);

/** What the window asked of the host and the main process, and what its views posted. */
window.__asked = [];
/** The paper's files as the host has them, by path. */
window.__texts = {};

/** Saving by itself (0.2) turned on, as it is in the app until a person turns it off. */
window.savesByItself = false;
/** How long the host waits for what was typed right before a click (host/saving-by-itself.ts). */
const ARRIVES_MS = 300;

let menuCommand = () => undefined;
let host;
const pages = new Map();
let given;

window.appWindow = async (setUp) => {
  given = setUp;
  // Nothing kept from the page before: a window opened for the first time.
  localStorage.clear();
  window.__texts = { ...setUp.texts };
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/app/workbench.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('the window’s page could not be bundled'));
    document.head.append(script);
  });
  for (let i = 0; i < 100 && !document.querySelector('.paper-sections .row'); i += 1) {
    await wait(50);
  }
};

window.palimtex = {
  invoke: async (channel, ...args) => {
    window.__asked.push([channel, ...args]);
    if (channel === 'app:info') {
      return {
        platform: isMac ? 'darwin' : 'linux',
        version: '0',
        folder: FOLDER,
        recent: [],
        home: '/invented',
        newPapersIn: '/invented',
      };
    }
    if (channel === 'webview:content') pages.set(args[0], args[1]);
    if (channel === 'speech:write') return given.dictation.write(args[0]);
    if (channel === 'note:apps') return [{ id: 'invented', name: 'Notepad' }];
    return undefined;
  },
  on: (channel, listener) => {
    if (channel === 'menu:command') menuCommand = listener;
    return () => undefined;
  },
  closeWaits: () => undefined,
  spelledRight: (words) => words,
  connectHost: () => {
    const { port1, port2 } = new MessageChannel();
    host = hostOn(port2);
    window.postMessage('palimtex:host-port', '*', [port1]);
  },
};

// --- The extension host

/** The pages opened by a command. */
const OPENS = {
  'palimtex.openHistory': 'palimtex.history',
  'palimtex.openTodos': 'palimtex.todos',
  'palimtex.openReviewThreads': 'palimtex.reviewThreads',
  'palimtex.openSettings': 'palimtex.settings',
  'palimtex.showTidied': 'palimtex.tidied',
};

function hostOn(port) {
  const tell = (m, p) => {
    const sent = m === 'webview.post' ? { ...p, message: asSent(p.message) } : p;
    port.postMessage({ k: 'ntf', m, p: sent });
  };
  const versions = {};
  /** The files with something typed in them that is not saved, by path. */
  const unsaved = new Map();
  const saveAll = () => {
    for (const [key, uri] of unsaved) {
      window.__asked.push(['saved by itself', key]);
      tell('doc.dirty', { uri, dirty: false });
    }
    unsaved.clear();
  };
  let saving;
  const movedOn = () => {
    if (!window.savesByItself) return;
    saving ??= setTimeout(() => {
      saving = undefined;
      saveAll();
    }, ARRIVES_MS);
  };
  let frames = 0;
  const frame = (viewType, placement) => {
    frames += 1;
    const id = `view${frames}`;
    const { title, html, load } = given.views[viewType];
    tell('webview.create', {
      id,
      viewType,
      title,
      options: {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true,
        localResourceRoots: [],
      },
      placement,
    });
    tell('webview.html', { id, html, roots: [] });
    for (const message of load) tell('webview.post', { id, message });
    return id;
  };
  const open = {};
  const panel = (viewType, customEditorUri) => {
    const placement = {
      kind: 'editor',
      group: 'active',
      preserveFocus: false,
      ...(customEditorUri ? { customEditorUri } : {}),
    };
    if (open[viewType])
      tell('webview.reveal', { id: open[viewType], group: 'active', preserveFocus: false });
    else open[viewType] = frame(viewType, placement);
  };
  /** Dictate, as the extension and the host pass it on once PalimTeX's own is chosen. */
  const dictate = () => given.dictation && tell('dictation.press', {});
  const answers = {
    'dictation.begin': () =>
      given.dictation.begin
        ? given.dictation.begin()
        : { model: 'sensevoice-small', language: 'auto' },
    'dictation.said': ({ text }) => given.dictation.putRight?.(text) ?? text,
    'host.ready': () => ({
      contributions: {
        commands: given.commands ?? [],
        menus: {},
        submenus: [],
        keybindings: [],
        settingDefaults: {},
        customEditors: [],
        views: [{ id: 'palimtex.reviewSidebar', name: 'Review', container: 'palimtex' }],
      },
      commands: [],
      folders: [{ name: 'station-paper', path: FOLDER }],
      platform: isMac ? 'darwin' : 'linux',
    }),
    'paper.read': () => given.paper,
    'files.find': () => given.files,
    'views.resolve': () =>
      frame('palimtex.reviewSidebar', { kind: 'view', viewId: 'palimtex.reviewSidebar' }),
    'editor.open': ({ uri: file }) => openText(file),
    'commands.execute': ({ id, args }) => {
      if (id === 'palimtex.showPlace') {
        const [{ $uri }, view] = args;
        if (view === 'pdf') panel('palimtex.pdfPanel');
        else if (view === 'source') return openText($uri);
        else panel('palimtex.documentView', $uri);
      } else if (OPENS[id]) panel(OPENS[id]);
      else if (id === 'palimtex.dictate') dictate();
      return given.onCommand?.(id);
    },
    'doc.attach': ({ uri: file }) => ({
      version: 0,
      lines: window.__texts[relPathOf(file)].split('\n'),
      eol: '\n',
      dirty: false,
      languageId: file.path.endsWith('.md') ? 'markdown' : 'latex',
    }),
    // What is typed in Source: taken as it comes, and written down.
    'doc.push': ({ uri: file, version, updates }) => {
      const key = relPathOf(file);
      if (version !== (versions[key] ?? 0)) return false;
      versions[key] = version + updates.length;
      window.__asked.push(['typed in', key]);
      tell('doc.updates', { uri: file, version, updates, edits: [], saved: false });
      tell('doc.dirty', { uri: file, dirty: true });
      unsaved.set(key, file);
      return true;
    },
    // A text kept of a file, by its checkpoint (`setUp.keptTexts`).
    'keptText.read': ({ id }) => given.keptTexts[id],
    'agent.call': ({ call }) =>
      ({ state: given.agent, conversations: [given.agent.conversation] })[call],
  };
  const openText = async (file) => {
    const editorId = `text:${file.path}`;
    port.postMessage({
      k: 'req',
      id: 1_000_000 + Math.floor(Math.random() * 1e6),
      m: 'editor.openText',
      p: {
        editorId,
        uri: file,
        title: relPathOf(file).split('/').pop(),
        group: 'active',
        preserveFocus: false,
        preview: false,
      },
    });
  };
  port.onmessage = async ({ data: message }) => {
    if (message.k === 'ntf') {
      if (message.m === 'terminal.new') {
        tell('terminal.create', { id: 'term1', name: 'zsh', cwd: FOLDER });
        tell('terminal.data', { id: 'term1', data: given.terminal });
        tell('terminal.show', { id: 'term1', preserveFocus: false });
      } else if (message.m === 'webview.message') {
        window.__asked.push(['posted', message.p.message.type, message.p.message]);
        if (/^(?:comment\.|pdf\.)?dictate$/.test(message.p.message.type)) dictate();
      } else if (message.m === 'terminal.input') window.__asked.push(['shell', message.p.data]);
      else if (message.m === 'editor.movedOn') movedOn();
      else if (message.m === 'doc.askedToSave') window.__asked.push([message.m, message.p]);
      return;
    }
    if (message.k !== 'req') return;
    window.__asked.push([message.m, message.p]);
    port.postMessage({ k: 'res', id: message.id, r: await answers[message.m]?.(message.p) });
  };
  return { tell };
}

// --- The main process's pages: each view's own, with what the app puts before it. They are served
// from here instead of palimtex-webview://, an origin a browser does not know: what the window
// writes to it reaches the frame's page all the same.

const inFrame = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
  ...inFrame,
  get() {
    const page = inFrame.get.call(this);
    if (page && !page.__isWrittenTo) {
      page.__isWrittenTo = true;
      const { postMessage: write } = page;
      page.postMessage = (message, to, transfer) => write.call(page, message, '*', transfer);
    }
    return page;
  },
});
const { origin } = window.location;
const framed = (id) => `<!doctype html><html><head>
  <base href="${origin}/">
  <script>window.__palimtexWebview = { id: '${id}', state: null };</script>
  <script src="/app/bootstrap.js"></script>
  <link rel="stylesheet" href="/app-theme.css">
  ${pages.get(id)}`;
const source = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
  ...source,
  set(url) {
    const id = /^palimtex-webview:\/\/([^/]+)/.exec(url)?.[1];
    const page = id && new Blob([framed(id)], { type: 'text/html' });
    source.set.call(this, page ? URL.createObjectURL(page) : url);
  },
});

// --- What a person does

/** The page of a view, by its type. */
window.viewPage = async (viewType, ready = 'body') => {
  for (let i = 0; i < 200; i += 1) {
    const frame = document.querySelector(`iframe[title="${given.views[viewType].title}"]`);
    const page = frame?.contentWindow;
    const isShown = frame?.closest('.webview-host:not(.hidden)') && frame.offsetWidth > 0;
    if (isShown && page.document.querySelector(ready)) return page;
    await wait(50);
  }
  throw new Error(`${viewType} shows no ${ready}`);
};

/** Where an element or range is in the window, though it may be in a view's page. */
window.placeOf = (at) => {
  const { left, top, width, height } = at.getBoundingClientRect();
  const page = (at.startContainer ?? at).ownerDocument.defaultView;
  const frame = page.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  return { x: frame.left + left, y: frame.top + top, width, height };
};

/** All that the window and its views have written to each other so far is read, answered and drawn. */
window.settled = async () => {
  const echo = (page) =>
    new Promise((resolve) => {
      const hear = ({ data }) => {
        if (data !== 'echo') return;
        page.removeEventListener('message', hear);
        resolve();
      };
      page.addEventListener('message', hear);
      page.postMessage('echo', '*');
      // One whose page is only being loaded never answers.
      setTimeout(resolve, 2000);
    });
  for (let i = 0; i < 2; i += 1) {
    const frames = [...document.querySelectorAll('iframe')];
    await Promise.all(frames.map((frame) => echo(frame.contentWindow)));
    await echo(window);
  }
  // And drawn: a view shown before is over the new one until then, and would get the click.
  await new Promise((resolve) => requestAnimationFrame(resolve));
};

/** Scroll to it, as one does before pointing at it. */
window.bringUp = (at) =>
  (at.startContainer?.parentElement ?? at).scrollIntoView({ block: 'nearest' });

/** Click on it with the mouse: in its middle, or `from` its left and top. */
window.clickOn = async (at, from) => {
  window.bringUp(at);
  const { x, y, width, height } = window.placeOf(at);
  await clickAt(x + (from?.x ?? width / 2), y + (from?.y ?? height / 2));
  await window.settled();
};

/** What the menu runs for a shortcut a view leaves (packages/app/src/main/menu.ts). */
const MENU_RUNS = {
  r: 'palimtex.refresh',
  f: 'actions.find',
  g: 'palimtex.app.findNext',
  'shift+g': 'palimtex.app.findPrevious',
};
/** Press a key on whatever has the focus, in the window's page or in a view's. */
window.press = async (key, mods = {}) => {
  let heard;
  const hear = (event) => (heard = event);
  const inViews = [...document.querySelectorAll('iframe')].map((frame) => frame.contentWindow);
  for (const page of inViews) page.addEventListener('keydown', hear, { capture: true });
  await pressKey(key, mods);
  for (const page of inViews) page.removeEventListener('keydown', hear, { capture: true });
  // Heard by a view and left by it.
  const command = MENU_RUNS[(mods.shift ? 'shift+' : '') + key];
  if (isMac && mods.mod && command && heard && !heard.defaultPrevented) menuCommand(command);
  await window.settled();
};
window.typeWords = async (words) => {
  for (const key of words) await pressKey(key);
  await window.settled();
};

/** Tell the window something as the host does. */
window.hostTells = (method, params) => host.tell(method, params);
window.viewId = (viewType) =>
  document.querySelector(`iframe[title="${given.views[viewType].title}"]`).closest('[data-webview]')
    .dataset.webview;
