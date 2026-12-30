import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ChangeSet } from '@codemirror/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Uri, uriToDto } from '../src/host/vscode/types.js';
import { Quitting } from '../src/main/quitting.js';
import { ProjectWindow, type WindowEnvironment } from '../src/main/window.js';
import { HostMethods, IpcChannels } from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair, type RpcMessage } from '../src/shared/rpc.js';
import { FilesBeingSaved, HeldWindow } from '../src/workbench/saving.js';
import { windowHost } from './support/window-host.js';

/** What the person presses on the system's question of a closing window, by its button. */
const question = vi.hoisted(() => ({ press: [] as string[] }));
/** A window and its host's process without Electron: their events come when a test sends them. */
vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class BrowserWindow extends Emitter {
    readonly webContents = Object.assign(new Emitter(), {
      setWindowOpenHandler: () => {},
      postMessage: () => {},
      send: vi.fn(),
    });
    loadURL = async () => {};
    isDestroyed = () => false;
    isFocused = () => false;
  }
  return {
    BrowserWindow,
    MessageChannelMain: class {},
    dialog: {
      showMessageBoxSync: (_window: unknown, { buttons }: { buttons: string[] }) =>
        buttons.indexOf(question.press.shift()!),
    },
    nativeTheme: {},
    utilityProcess: {
      fork: () => Object.assign(new Emitter(), { postMessage: vi.fn(), kill: vi.fn() }),
    },
  };
});

/**
 * The app's windows as Electron closes them: a quit asks every window to close; one with unsaved
 * text holds it up and the person answers, and then the quit itself is off.
 */
function app(open: string[], answers: Record<string, 'save' | 'discard' | 'cancel'> = {}) {
  const windows = new Set(open);
  let remembered: string[] | undefined;
  let ended = false;
  const quitting = new Quitting<string>({
    quit: () => quit(),
    rememberOpen: () => {
      remembered = [...windows];
    },
  });
  const close = (name: string) => {
    windows.delete(name);
    quitting.closed(name);
  };
  function quit(): void {
    quitting.begin();
    const before = [...windows];
    let held = false;
    for (const name of before) {
      const answer = answers[name];
      if (answer) quitting.answered(name, answer);
      if (answer === 'save' || answer === 'cancel') held = true;
      else close(name);
    }
    if (!held) ended = true;
  }
  return {
    quit,
    close,
    /** Save All is done: the page closes its window. */
    saved: (name: string) => {
      delete answers[name];
      close(name);
    },
    notSaved: (name: string) => quitting.notSaved(name),
    get ended() {
      return ended;
    },
    get remembered() {
      return remembered;
    },
  };
}

describe('quitting with unsaved text (KF-D85)', () => {
  it('original: Save All saves, closes the window and quits the app', () => {
    const one = app(['kettle'], { kettle: 'save' });
    one.quit();
    expect(one.ended).toBe(false);
    one.saved('kettle');
    expect(one.ended).toBe(true);
    // The paper comes back at the next start.
    expect(one.remembered).toEqual(['kettle']);
  });

  it('v1: with several papers, waits until each one is saved, and remembers them all', () => {
    const three = app(['kettle', 'grid', 'lamp'], { kettle: 'save', lamp: 'save' });
    three.quit();
    three.saved('lamp');
    expect(three.ended).toBe(false);
    three.saved('kettle');
    expect(three.ended).toBe(true);
    expect(three.remembered).toEqual(['kettle', 'grid', 'lamp']);
  });

  it('v2: Cancel keeps the app open, and a window closed later does not quit it', () => {
    const two = app(['kettle', 'grid'], { kettle: 'cancel' });
    two.quit();
    expect(two.ended).toBe(false);
    // Only the paper still open is opened again at the next start.
    expect(two.remembered).toEqual(['kettle']);
    two.close('kettle');
    expect(two.ended).toBe(false);
    expect(two.remembered).toEqual([]);
  });

  it('v3: Cancel in one window stops the quit another one is saving for', () => {
    const two = app(['kettle', 'grid'], { kettle: 'save', grid: 'cancel' });
    two.quit();
    two.saved('kettle');
    expect(two.ended).toBe(false);
    expect(two.remembered).toEqual(['grid']);
  });

  it('v4: a file that could not be saved keeps its window and the app open', () => {
    const one = app(['kettle'], { kettle: 'save' });
    one.quit();
    one.notSaved('kettle');
    one.close('kettle');
    expect(one.ended).toBe(false);
  });

  it('v5: Save All on a window closed by hand closes only that window', () => {
    const two = app(['kettle', 'grid'], { kettle: 'save' });
    two.close('grid');
    expect(two.remembered).toEqual(['kettle']);
    two.saved('kettle');
    expect(two.ended).toBe(false);
  });

  it('v6: Don’t Save quits at once, remembering the paper', () => {
    const one = app(['kettle'], { kettle: 'discard' });
    one.quit();
    expect(one.ended).toBe(true);
    expect(one.remembered).toEqual(['kettle']);
  });
});

describe('quitting while a file is being saved', () => {
  function quitter() {
    let asked = 0;
    const quitting = new Quitting<string>({ quit: () => asked++, rememberOpen: () => {} });
    return { quitting, asked: () => asked };
  }

  it('ends the app at once when nothing is being saved', () => {
    const { quitting, asked } = quitter();
    expect(quitting.mayEnd()).toBe(true);
    expect(asked()).toBe(0);
  });

  it('waits for the files of every closed window, saved or not, and then quits', async () => {
    const { quitting, asked } = quitter();
    let kettle = () => {};
    let grid: (error: Error) => void = () => {};
    quitting.finishes(new Promise((resolve) => (kettle = resolve)));
    quitting.finishes(new Promise((_, reject) => (grid = reject)));
    expect(quitting.mayEnd()).toBe(false);
    kettle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked()).toBe(0);
    grid(new Error('The host stopped'));
    await vi.waitFor(() => expect(asked()).toBe(1));
    expect(quitting.mayEnd()).toBe(true);
  });
});

describe('KF-D203 “Don’t Save” as the app quits with two windows, each with its own host', () => {
  const SAVED = 'Invented words.\n';
  const after: (() => void)[] = [];
  afterEach(() => {
    for (const end of after.splice(0)) end();
  });
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

  /** The app with these papers open, words typed in each and not saved, on real files. */
  async function quittingWith(...names: string[]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-quitting-'));
    after.push(() => fs.rmSync(root, { recursive: true, force: true }));
    let quits = 0;
    const quitting = new Quitting<ProjectWindow>({ quit: () => quits++, rememberOpen: () => {} });
    const papers = await Promise.all(names.map((name) => paperWindow(root, name, quitting)));
    quitting.begin();
    return { papers, quitting, quits: () => quits };
  }

  async function paperWindow(root: string, name: string, quitting: Quitting<ProjectWindow>) {
    const folder = path.join(root, name);
    const file = path.join(folder, 'main.tex');
    fs.mkdirSync(folder);
    fs.writeFileSync(file, SAVED);
    const win: ProjectWindow = new ProjectWindow(folder, {
      distDir: root,
      userDataPath: root,
      shellEnv: {},
      secrets: { release: () => {} } as unknown as WindowEnvironment['secrets'],
      onCloseAnswer: (answer) => quitting.answered(win, answer),
      onFinishing: (work) => quitting.finishes(work),
      log: () => {},
    } as Partial<WindowEnvironment> as WindowEnvironment);
    win.connectHost();
    // The process it started is a host of the test's: what one is sent, the other hears.
    const child = win['host'] as unknown as EventEmitter & {
      postMessage: ReturnType<typeof vi.fn<(message: RpcMessage) => void>>;
    };
    const [hostMain, mainEnd] = memoryTransportPair();
    const [hostEnd, pageEnd] = memoryTransportPair();
    const host = windowHost(folder, hostEnd, hostMain);
    after.push(() => host.dispose());
    child.postMessage.mockImplementation((message) => mainEnd.send(message));
    mainEnd.onMessage((message) => child.emit('message', message));
    const page = new RpcEndpoint(pageEnd);
    const doc = await host.documents.open(Uri.file(file));
    const uri = uriToDto(doc.uri);
    const type = (insert: string) =>
      page.request(HostMethods.docPush, {
        uri,
        version: doc.collabVersion,
        updates: [
          {
            clientID: 'source',
            changes: ChangeSet.of({ from: 0, insert }, doc.cmText.length).toJSON() as unknown,
          },
        ],
      });
    await type('One. ');
    const { webContents } = win.window;
    const held = new HeldWindow(
      new FilesBeingSaved(),
      async () => false,
      () => {},
      undefined,
      (asked) => page.notify(HostMethods.docAskedToSave, { asked }),
    );
    // What the page does of the menu's commands; the rest of it is in main.ts.
    vi.mocked(webContents.send).mockImplementation((_channel, command) => {
      if (command === 'palimtex.app.staysOpen' || command === 'palimtex.app.saveAllAndClose')
        held.notGivenUp();
    });
    return {
      onDisk: () => fs.readFileSync(file, 'utf8'),
      type,
      byItself: () => page.request<boolean>(HostMethods.docSaveByItself, { uri }),
      save: () => page.request<boolean>(HostMethods.docSave, { uri }),
      told: () => vi.mocked(webContents.send).mock.calls,
      /** The page holds the window with unsaved text, and waits for the app to ask. */
      holds: async () => {
        expect(held.closing([doc.uri.toString()])).toBe('asks');
        await settled();
      },
      /** The question comes up; whether the window closes, as the person answers. */
      asks: async (press: string) => {
        question.press.push(press);
        const event = { preventDefault: vi.fn() };
        webContents.emit('will-prevent-unload', event as never);
        await settled();
        return event.preventDefault.mock.calls.length > 0;
      },
      /** The window is gone, which the app hears of once no question is in its way. */
      closed: () => {
        win.window.emit('closed');
        quitting.closed(win);
      },
    };
  }

  it('v11: what is given up in one is not written while the other one’s question is up, nor after', async () => {
    const { papers, quitting, quits } = await quittingWith('kettle', 'grid');
    const [kettle, grid] = papers as [(typeof papers)[0], (typeof papers)[0]];
    // Both pages hold their window; the app asks one question at a time, and hears of nothing else.
    for (const { holds } of papers) await holds();
    expect([await kettle.byItself(), await grid.byItself()]).toEqual([false, false]);
    expect(await kettle.asks('Don’t Save')).toBe(true);
    await kettle.type('Two. ');
    expect([await kettle.byItself(), await grid.byItself()]).toEqual([false, false]);
    expect(await grid.asks('Don’t Save')).toBe(true);
    expect([await kettle.byItself(), await grid.byItself()]).toEqual([false, false]);
    expect([kettle.told(), grid.told()]).toEqual([[], []]);
    for (const { closed } of papers) closed();
    expect(quitting.mayEnd()).toBe(false); // their hosts are not over yet
    await vi.waitFor(() => expect(quits()).toBe(1));
    expect(quitting.mayEnd()).toBe(true);
    expect([kettle.onDisk(), grid.onDisk()]).toEqual([SAVED, SAVED]);
  });

  it('v12: Cancel in the other one keeps that open, where files are saved by themselves again, and by ⌘S', async () => {
    const { papers } = await quittingWith('kettle', 'grid');
    const [kettle, grid] = papers as [(typeof papers)[0], (typeof papers)[0]];
    for (const { holds } of papers) await holds();
    expect(await kettle.asks('Don’t Save')).toBe(true);
    expect(await grid.asks('Cancel')).toBe(false);
    expect(grid.told()).toEqual([[IpcChannels.menuCommand, 'palimtex.app.staysOpen']]);
    kettle.closed();
    expect(grid.onDisk()).toBe(SAVED);
    expect(await grid.byItself()).toBe(true);
    expect(grid.onDisk()).toBe(`One. ${SAVED}`);
    await grid.type('Two. ');
    expect(await grid.save()).toBe(true);
    expect([kettle.onDisk(), grid.onDisk()]).toEqual([SAVED, `Two. One. ${SAVED}`]);
  });

  it('v13: Save All in the other one has its page save, and what is typed until then may be saved by itself', async () => {
    const { papers } = await quittingWith('kettle', 'grid');
    const [kettle, grid] = papers as [(typeof papers)[0], (typeof papers)[0]];
    for (const { holds } of papers) await holds();
    expect(await kettle.asks('Don’t Save')).toBe(true);
    expect(await grid.asks('Save All')).toBe(false);
    expect(grid.told()).toEqual([[IpcChannels.menuCommand, 'palimtex.app.saveAllAndClose']]);
    expect(await grid.byItself()).toBe(true);
    expect([await kettle.byItself(), kettle.onDisk()]).toEqual([false, SAVED]);
    expect(grid.onDisk()).toBe(`One. ${SAVED}`);
  });
});
