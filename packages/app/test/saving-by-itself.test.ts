/**
 * Saving by itself (0.2): when what the person typed is saved without ⌘S and when not, and that it
 * never asks, nor writes over what another program wrote. The window's host with a clock of the
 * test's own, on real files, and what the page takes for going somewhere else.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ChangeSet, EditorState } from '@codemirror/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextDocumentImpl } from '../src/host/vscode/documents.js';
import { ConfigurationTarget, Uri, uriToDto } from '../src/host/vscode/types.js';
import {
  HostMethods,
  WorkbenchMethods,
  type MessageParams,
  type WebviewCreateParams,
} from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import { SAVING_SETTING, savingChoice } from '../src/shared/saving.js';
import { Notifications } from '../src/workbench/notifications.js';
import { onMovedOn } from '../src/workbench/saving.js';
import { hasJumped, sourceCursor } from '../src/workbench/source-cursor.js';
import { WebviewFrames } from '../src/workbench/webviews.js';
import { FakeElement, fakeGlobals } from './support/fake-page.js';
import { windowHost } from './support/window-host.js';

const SAVED = 'Invented words.\n';
const MINUTE = 60_000;

let folder: string;
let file: string;
let host: ReturnType<typeof windowHost>;
let rpc: RpcEndpoint;
/** What the person was told, and how often they were asked which text a file gets. */
let told: string[];
let asked: number;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-by-itself-'));
  file = path.join(folder, 'main.tex');
  fs.writeFileSync(file, SAVED);
  const [hostEnd, pageEnd] = memoryTransportPair();
  host = windowHost(folder, hostEnd);
  rpc = new RpcEndpoint(pageEnd);
  told = [];
  asked = 0;
  rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => {
    expect(p.unsaved?.path).toBe(uriToDto(Uri.file(file)).path);
    told.push(p.message);
  });
  rpc.handle(WorkbenchMethods.docWhoseText, () => (asked++, 'later'));
});
afterEach(() => {
  vi.restoreAllMocks();
  host.dispose();
  fs.rmSync(folder, { recursive: true, force: true });
});

const onDisk = (name = 'main.tex') => fs.readFileSync(path.join(folder, name), 'utf8');

/** Time passes only when the test says so. */
function clock() {
  let now = 0;
  const due = new Set<{ at: number; act: () => void }>();
  host.savingByItself.later = (ms, act) => {
    const one = { at: now + ms, act };
    due.add(one);
    return () => due.delete(one);
  };
  /** As much time passes, and every save that began in it is over. */
  return async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const [next] = [...due].filter(({ at }) => at <= until).sort((a, b) => a.at - b.at);
      if (!next) break;
      now = next.at;
      due.delete(next);
      next.act();
      await saved();
    }
    now = until;
  };
}

/** Every save asked for by now is over. */
const saved = async () => {
  await vi.waitFor(() => expect(host.documents.all.filter((doc) => doc.saving > 0)).toEqual([]), {
    interval: 1,
    timeout: 10_000,
  });
  await new Promise((resolve) => setImmediate(resolve));
};

/** A file open in Source, typed in as its editor sends it. */
async function source(name = 'main.tex') {
  const uri = Uri.file(path.join(folder, name));
  const doc = await host.documents.open(uri);
  host.documents.retain(doc);
  // The test says when a change on disk is noticed.
  host.documents['unwatch'](doc);
  const change = (changes: ChangeSet) =>
    rpc.request(HostMethods.docPush, {
      uri: uriToDto(uri),
      version: doc.collabVersion,
      updates: [{ clientID: 'source', changes: changes.toJSON() as unknown }],
    });
  const type = (insert: string) => change(ChangeSet.of({ from: 0, insert }, doc.cmText.length));
  const erase = (to: number) => change(ChangeSet.of({ from: 0, to }, doc.cmText.length));
  return { doc, type, erase };
}

/** The person clicks somewhere else, as the page tells the host. */
const moveOn = async () => {
  rpc.notify(HostMethods.movedOn);
  await new Promise((resolve) => setImmediate(resolve));
};
const set = (saving: unknown) =>
  host.configuration.update(SAVING_SETTING, saving, ConfigurationTarget.Global);

describe('what the person typed is saved by itself', () => {
  it('when they click somewhere else, and not at each letter', async () => {
    const pass = clock();
    const { doc, type } = await source();
    for (const letter of 'eno') await type(letter);
    await pass(MINUTE - 1);
    expect([onDisk(), doc.savesAsked, doc.isDirty]).toEqual([SAVED, 0, true]);
    await moveOn();
    await pass(1000);
    expect([onDisk(), doc.isDirty]).toEqual([`one${SAVED}`, false]);
    // Nothing typed since: a click saves nothing again.
    const { savesAsked } = doc;
    await moveOn();
    await pass(1000);
    expect(doc.savesAsked).toBe(savesAsked);
    expect([told, asked]).toEqual([[], 0]);
  });

  it('with the last letter, also when the click comes to the host before it', async () => {
    const pass = clock();
    const { doc, type } = await source();
    await type('e');
    await moveOn();
    await type('n');
    await type('o');
    await pass(1000);
    expect([onDisk(), doc.isDirty]).toEqual([`one${SAVED}`, false]);
  });

  it('in every file with something typed in it', async () => {
    const pass = clock();
    fs.writeFileSync(path.join(folder, 'notes.md'), 'A note.\n');
    const [main, note] = [await source(), await source('notes.md')];
    await main.type('One. ');
    await note.type('Two. ');
    await moveOn();
    await pass(1000);
    expect([onDisk(), onDisk('notes.md')]).toEqual([`One. ${SAVED}`, 'Two. A note.\n']);
  });

  it('after the set minutes while they go on typing, and not before', async () => {
    const pass = clock();
    await set({ on: true, minutes: 3 });
    const { doc, type } = await source();
    await type('One. ');
    await pass(2 * MINUTE);
    await type('Two. ');
    await pass(MINUTE - 1);
    expect([onDisk(), doc.savesAsked]).toEqual([SAVED, 0]);
    await pass(1);
    expect([onDisk(), doc.isDirty]).toEqual([`Two. One. ${SAVED}`, false]);
    // The minutes begin again with the next word, however long nothing was typed.
    await pass(20 * MINUTE);
    await type('Three. ');
    await pass(3 * MINUTE - 1);
    expect([onDisk(), doc.savesAsked]).toEqual([`Two. One. ${SAVED}`, 1]);
    await pass(1);
    expect(onDisk()).toBe(`Three. Two. One. ${SAVED}`);
  });

  it('counting from what is unsaved now: saved with ⌘S or undone, the minutes begin anew', async () => {
    const pass = clock();
    const { doc, type, erase } = await source();
    await type('One. ');
    await pass(MINUTE / 2);
    await rpc.request(HostMethods.docSave, { uri: uriToDto(doc.uri) });
    await type('Two. ');
    await pass(MINUTE - 1);
    await erase('Two. '.length);
    await type('Three. ');
    await pass(MINUTE - 1);
    expect([onDisk(), doc.savesAsked]).toEqual([`One. ${SAVED}`, 1]);
    await pass(1);
    expect(onDisk()).toBe(`Three. One. ${SAVED}`);
  });

  it('what is typed while it is being saved is saved the next time', async () => {
    const pass = clock();
    const { doc, type } = await source();
    await type('One. ');
    await moveOn();
    const passing = pass(1000);
    // The save has begun, and its text is taken.
    expect(doc.saving).toBe(1);
    await type('Two. ');
    await passing;
    expect(onDisk()).toMatch(/^(Two\. )?One\. /);
    await pass(MINUTE);
    expect([onDisk(), doc.isDirty]).toEqual([`Two. One. ${SAVED}`, false]);
  });

  it('not before a suggestion being stored is, and then at once', async () => {
    const pass = clock();
    const { doc, type } = await source();
    let stored = () => {};
    /** The extension, storing what Document View sends it. */
    const { webview } = host.webviews.createPanel(
      'palimtex.documentView',
      'main.tex',
      { kind: 'editor', group: 'active', preserveFocus: false },
      {},
    );
    webview.onDidReceiveMessage((message) =>
      (message as { type: string }).type.startsWith('suggest.')
        ? new Promise<void>((resolve) => (stored = resolve))
        : undefined,
    );
    await type('One. ');
    rpc.notify(HostMethods.webviewMessage, { id: webview.id, message: { type: 'suggest.sync' } });
    await moveOn();
    await pass(MINUTE);
    expect([onDisk(), doc.savesAsked]).toEqual([SAVED, 0]);
    stored();
    await vi.waitFor(() => expect(doc.savesAsked).toBe(1), 10_000);
    await saved();
    expect(onDisk()).toBe(`One. ${SAVED}`);
    // Anything else a view sends holds nothing up.
    rpc.notify(HostMethods.webviewMessage, { id: webview.id, message: { type: 'ready' } });
    await type('Two. ');
    await moveOn();
    await pass(1000);
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
  });

  it('one save at a time for each file, however often they click on a slow drive', async () => {
    const pass = clock();
    const { doc, type } = await source();
    const write = fs.promises.writeFile.bind(fs.promises);
    let goOn = () => {};
    const isHeld = new Promise<void>((held) => {
      vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce((async (
        ...args: Parameters<typeof write>
      ) => {
        held();
        await new Promise<void>((resolve) => (goOn = resolve));
        return write(...args);
      }) as typeof write);
    });
    await type('One. ');
    await moveOn();
    const passing = pass(1000);
    await isHeld;
    for (let i = 0; i < 5; i++) void host.savingByItself.save(doc);
    expect(doc.savesAsked).toBe(1);
    goOn();
    await passing;
    expect([onDisk(), doc.savesAsked]).toEqual([`One. ${SAVED}`, 1]);
  });
});

describe('what is not saved by itself', () => {
  const uriOf = (doc: TextDocumentImpl) => ({ uri: uriToDto(doc.uri) });

  it('anything, turned off: not on a click, nor ever, nor by a closing window; on again, it is', async () => {
    const pass = clock();
    const heard: unknown[] = [];
    rpc.on(WorkbenchMethods.saving, (saving) => heard.push(saving));
    const { doc, type } = await source();
    await type('One. ');
    await moveOn(); // and turned off right after the click
    await set({ on: false, minutes: 1 });
    await pass(1000);
    await moveOn();
    await pass(60 * MINUTE);
    expect(await rpc.request(HostMethods.docSaveByItself, uriOf(doc))).toBe(false);
    expect([onDisk(), doc.savesAsked, doc.isDirty]).toEqual([SAVED, 0, true]);
    await set({ on: true, minutes: 2 });
    await pass(1000);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    await type('Two. ');
    await pass(2 * MINUTE - 1);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    await pass(1);
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
    expect(heard).toEqual([
      { on: false, minutes: 1 },
      { on: true, minutes: 2 },
    ]);
  });

  it('a file another program changed: neither written nor asked about, told once, and the question comes with ⌘S', async () => {
    const pass = clock();
    const { doc, type } = await source();
    await type('Mine. ');
    for (const theirs of ['Theirs.\n', 'Theirs again.\n']) {
      fs.writeFileSync(file, theirs);
      for (let i = 0; i < 3; i++) {
        await moveOn();
        await pass(MINUTE);
      }
      expect([onDisk(), doc.getText(), doc.isDirty]).toEqual([theirs, `Mine. ${SAVED}`, true]);
    }
    expect(asked).toBe(0);
    expect(told).toEqual([
      expect.stringMatching(
        /^Another program has changed main\.tex, and you have unsaved changes in it, so it is not saved by itself now\. Press (⌘S|Ctrl\+S) to choose which text it gets\.$/,
      ),
    ]);
    // Asked now, and left as it is: they know, and hear nothing more.
    await rpc.request(HostMethods.docSave, uriOf(doc));
    expect(asked).toBe(1);
    await pass(3 * MINUTE);
    rpc.handle(WorkbenchMethods.docWhoseText, () => 'mine');
    await rpc.request(HostMethods.docSave, uriOf(doc));
    expect(onDisk()).toBe(`Mine. ${SAVED}`);
    expect(told).toHaveLength(1);
    // From here on it is saved by itself again.
    await type('More. ');
    await moveOn();
    await pass(1000);
    expect(onDisk()).toBe(`More. Mine. ${SAVED}`);
  });

  it('a file that is gone: it is not made again, and that is told once', async () => {
    const pass = clock();
    const { doc, type } = await source();
    await type('Mine. ');
    fs.rmSync(file);
    for (let i = 0; i < 3; i++) await pass(MINUTE);
    expect([fs.existsSync(file), doc.isDirty, asked]).toEqual([false, true, 0]);
    expect(told).toEqual([expect.stringContaining('main.tex was moved or deleted')]);
    await rpc.request(HostMethods.docSave, uriOf(doc));
    expect(onDisk()).toBe(`Mine. ${SAVED}`);
  });

  it('a file that is not UTF-8, also with words typed as it came in: never even tried', async () => {
    const pass = clock();
    const latin1 = Buffer.from('Caf\u00e9 words.\n', 'latin1');
    const { doc, type } = await source();
    await type('Mine. ');
    // Its text is taken for the person's, who gives theirs up, and a last word comes in after that.
    fs.writeFileSync(file, latin1);
    await rpc.request(HostMethods.docRevert, uriOf(doc));
    await type('More. ');
    expect([doc.isDirty, doc.isLossy]).toEqual([true, true]);
    await moveOn();
    await pass(3 * MINUTE);
    expect(await rpc.request(HostMethods.docSaveByItself, uriOf(doc))).toBe(false);
    expect(fs.readFileSync(file).equals(latin1)).toBe(true);
    expect(doc.savesAsked).toBe(0);
  });

  it('a file that cannot be written: told once in words, tried again as the minutes pass and not at every click', async () => {
    const pass = clock();
    const { doc, type } = await source();
    fs.chmodSync(file, 0o444);
    await type('Mine. ');
    await moveOn();
    await pass(1000);
    expect(told).toEqual([
      expect.stringMatching(
        /^main\.tex could not be saved\. Your text is still here\. Press (⌘S|Ctrl\+S) to try again, or copy what you wrote before closing it\.$/,
      ),
    ]);
    for (let i = 0; i < 3; i++) {
      await moveOn();
      await pass(1000);
    }
    expect([doc.savesAsked, doc.isDirty]).toEqual([1, true]);
    fs.chmodSync(file, 0o644);
    await pass(MINUTE);
    expect([onDisk(), told.length]).toEqual([`Mine. ${SAVED}`, 1]);
  });

  it('anything, once the window is closed: what was not saved may have been given up', async () => {
    const pass = clock();
    const { doc, type } = await source();
    await type('Mine. ');
    await moveOn();
    await host.documents.finish();
    await pass(3 * MINUTE);
    expect([onDisk(), doc.isDirty]).toEqual([SAVED, true]);
  });
});

describe('the choice, as it was saved', () => {
  it('is on, every minute, unless a person said something else that can be', () => {
    const usual = { on: true, minutes: 1 };
    for (const saved of [undefined, null, 'off', 3, {}, { minutes: 0 }, { minutes: 61 }])
      expect(savingChoice(saved)).toEqual(usual);
    expect(savingChoice({ on: false, minutes: 2.5 })).toEqual({ on: false, minutes: 1 });
    expect(savingChoice({ on: true, minutes: 60 })).toEqual({ on: true, minutes: 60 });
  });

  it('is the person’s: a paper that turns it off has no say', async () => {
    const pass = clock();
    await host.configuration.update(
      SAVING_SETTING,
      { on: false, minutes: 9 },
      ConfigurationTarget.Workspace,
    );
    const { type } = await source();
    await type('One. ');
    await pass(MINUTE);
    expect(onDisk()).toBe(`One. ${SAVED}`);
  });
});

describe('what is said of a file not saved by itself, in the page', () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('goes once nothing in that file is unsaved; anything else said stays', async () => {
    const parent = new FakeElement('div');
    const notifications = new Notifications(parent as unknown as HTMLElement);
    const say = (message: string, about?: string) =>
      notifications.show({
        severity: 'warning',
        message,
        items: [],
        modal: false,
        unsaved: about ? uriToDto(Uri.file(about)) : undefined,
      });
    const closed = say('Of main.tex. ', '/paper/main.tex');
    void say('Of notes.md. ', '/paper/notes.md');
    void say('Of nothing unsaved. ');
    notifications.saved('/paper/main.tex');
    expect(await closed).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(parent.textContent).toBe('Of notes.md. Of nothing unsaved. ');
    notifications.saved('/paper/main.tex');
    expect(parent.textContent).toBe('Of notes.md. Of nothing unsaved. ');
  });
});

describe('going somewhere else, for the page', () => {
  it('is a click, another part of the window or another window, and no key', () => {
    const page = Object.assign(new EventTarget(), { document: new EventTarget() });
    let moves = 0;
    onMovedOn(page as never, () => moves++);
    for (const key of ['keydown', 'keyup', 'input', 'wheel', 'mousemove'])
      for (const target of [page, page.document]) target.dispatchEvent(new Event(key));
    expect(moves).toBe(0);
    page.document.dispatchEvent(new Event('mousedown'));
    page.document.dispatchEvent(new Event('focusin'));
    page.dispatchEvent(new Event('blur'));
    expect(moves).toBe(3);
  });

  it('is a click in any page of the extension’s, such as What Tidying Moved', () => {
    const page = new EventTarget();
    for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
    vi.stubGlobal('window', page);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
      },
    );
    try {
      let moves = 0;
      const nothing = () => undefined;
      const frames = new WebviewFrames(new FakeElement('div') as unknown as HTMLElement, {
        keydown: nothing,
        contextmenu: nothing,
        focus: nothing,
        blur: nothing,
        movedOn: () => moves++,
      });
      const { iframe } = frames.create({
        id: 'tidied',
        viewType: 'palimtex.tidied',
        title: 'What Tidying Moved (paper)',
        options: { enableScripts: true },
        placement: { kind: 'editor' },
      } as WebviewCreateParams);
      /** What the page's own script tells the window (webview/bootstrap.ts). */
      const says = (type: string, more: object = {}) =>
        page.dispatchEvent(
          Object.assign(new Event('message'), {
            data: { __palimtexWebview: true, id: 'tidied', type, ...more },
            source: iframe.contentWindow,
          }),
        );
      says('keydown', { key: 'a' });
      says('state', { state: {} });
      expect(moves).toBe(0);
      says('focus', { focused: true });
      expect(moves).toBe(1);
      // Leaving it is one too: ⌘F takes the cursor into the window's box.
      says('focus', { focused: false });
      expect(moves).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is a click, a search or a place gone to in Source; the arrow keys and typing are not', () => {
    const state = EditorState.create({
      doc: 'One two three.\nFour.\n',
      extensions: [sourceCursor],
    });
    const at = (anchor: number, userEvent?: string) =>
      hasJumped(state.update({ selection: { anchor }, ...(userEvent ? { userEvent } : {}) }));
    // CodeMirror names the keys that move the cursor `select`, whichever they are.
    expect([at(1, 'select'), at(16, 'select')]).toEqual([false, false]);
    expect([at(8, 'select.pointer'), at(8, 'select.search'), at(8)]).toEqual([true, true, true]);
    expect(at(0)).toBe(false); // it is there
    const typed = { changes: { from: 0, insert: 'x' }, selection: { anchor: 1 } };
    expect(hasJumped(state.update({ ...typed, userEvent: 'input.type' }))).toBe(false);
    expect(hasJumped(state.update({ changes: { from: 9, insert: 'by another' } }))).toBe(false);
  });
});
