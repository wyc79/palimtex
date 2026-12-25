/**
 * Text changed while its file is being written: it is unsaved until a save has it, in the host's
 * documents and in the page (the unsaved mark, what closing a view or the window asks).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import { ChangeSet, EditorState } from '@codemirror/state';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Position, Range, Uri, WorkspaceEdit, uriToDto } from '../src/host/vscode/types.js';
import {
  HostMethods,
  WorkbenchMethods,
  type DocUpdatesParams,
  type WebviewCreateParams,
} from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import type { ContextKeys } from '../src/workbench/commands.js';
import type { EditorAreaDeps } from '../src/workbench/editors.js';
import { connectLeftSide } from '../src/workbench/left-side.js';
import type { PaperPanel } from '../src/workbench/paper-panel.js';
import { DOCUMENT_VIEW_TYPE } from '../src/workbench/views.js';
import type { WebviewFrames } from '../src/workbench/webviews.js';
import { FakeElement, fakeGlobals } from './support/fake-page.js';
import { windowHost } from './support/window-host.js';

const SAVED = 'Invented words.\n';

let folder: string;
let file: string;
let host: ReturnType<typeof windowHost>;
let rpc: RpcEndpoint;
beforeEach(() => {
  for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
  const scheme = { matches: false, addEventListener: () => {} };
  vi.stubGlobal('window', { matchMedia: () => scheme });
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-saving-'));
  file = path.join(folder, 'main.tex');
  fs.writeFileSync(file, SAVED);
  const [hostEnd, pageEnd] = memoryTransportPair();
  host = windowHost(folder, hostEnd);
  rpc = new RpcEndpoint(pageEnd);
});
afterEach(() => {
  host.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(folder, { recursive: true, force: true });
});

const onDisk = () => fs.readFileSync(file, 'utf8');
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/**
 * Writes of the paper take as long as the test says, as on a slow drive. As a real one does, a
 * write empties the file first and then fills it.
 */
function slowWrites() {
  const write = fs.promises.writeFile.bind(fs.promises);
  interface Held {
    /** The text is in the file, and the write has not said so yet. */
    land(): Promise<void>;
    done(): Promise<void>;
    fail(): void;
  }
  const held: Held[] = [];
  const slow = ((target: string, data: string) => {
    if (target !== file) return write(target, data);
    fs.truncateSync(target);
    return new Promise<void>((resolve, reject) => {
      const land = () => write(target, data);
      held.push({
        land,
        async done() {
          await land();
          resolve();
          await settled();
        },
        fail: () => reject(new Error('The drive is gone')),
      });
    });
  }) as typeof fs.promises.writeFile;
  vi.spyOn(fs.promises, 'writeFile').mockImplementation(slow);
  return {
    /** The writes under way now, the last begun first. */
    async underWay(): Promise<Held[]> {
      await settled();
      return held.splice(0).reverse();
    },
    async one(): Promise<Held> {
      const [only, ...others] = await this.underWay();
      expect(others).toEqual([]);
      return only!;
    },
  };
}

/** Reads of the paper take as long as the test says too. */
function slowReads() {
  const read = fs.promises.readFile.bind(fs.promises);
  interface Held {
    /** What the file holds now is what was read. */
    look(): void;
    end(): Promise<void>;
  }
  const held: Held[] = [];
  const slow = ((target: string, how: 'utf8') => {
    if (target !== file) return read(target, how);
    return new Promise<string>((resolve) => {
      let text: string | undefined;
      const look = () => void (text ??= onDisk());
      held.push({
        look,
        async end() {
          look();
          resolve(text!);
          await settled();
        },
      });
    });
  }) as typeof fs.promises.readFile;
  vi.spyOn(fs.promises, 'readFile').mockImplementation(slow);
  /** The reads under way now. */
  return async (): Promise<Held[]> => {
    await settled();
    return held.splice(0);
  };
}

async function opened() {
  const doc = await host.documents.open(Uri.file(file));
  host.documents.retain(doc);
  /** Written in Document: the extension's own edit. */
  const insert = async (text: string) => {
    const edit = new WorkspaceEdit();
    edit.insert(doc.uri, new Position(0, 0), text);
    await host.documents.applyEdit(edit);
  };
  const remove = async (length: number) => {
    const edit = new WorkspaceEdit();
    edit.replace(doc.uri, new Range(0, 0, 0, length), '');
    await host.documents.applyEdit(edit);
  };
  /** Typed in Source, as its editor sends it. */
  const type = (text: string) =>
    rpc.request(HostMethods.docPush, {
      uri: uriToDto(doc.uri),
      version: doc.collabVersion,
      updates: [
        {
          clientID: 'source',
          changes: ChangeSet.of({ from: 0, insert: text }, doc.cmText.length).toJSON() as unknown,
        },
      ],
    });
  return { doc, insert, remove, type };
}

describe('text changed while its file is being saved: the host', () => {
  /** What the page was told, each time a document became unsaved (true) or saved. */
  function told() {
    const said: boolean[] = [];
    rpc.on('doc.dirty', (p: { dirty: boolean }) => said.push(p.dirty));
    return said;
  }

  it('stays unsaved when typed during the write, until the next save has it', async () => {
    const { doc, insert } = await opened();
    const said = told();
    const writes = slowWrites();
    await insert('One. ');
    const first = host.documents.save(doc);
    const write = await writes.one();
    await insert('Two. ');
    await write.done();
    expect(await first).toBe(true);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    expect(doc.isDirty).toBe(true);
    expect(said).toEqual([true]);
    await insert('Three. ');
    const second = host.documents.save(doc);
    await (await writes.one()).done();
    await second;
    expect(onDisk()).toBe(`Three. Two. One. ${SAVED}`);
    expect(said).toEqual([true, false]);
  });

  it('has the latest text on disk after two saves at once, whichever write is slower', async () => {
    const { doc, insert } = await opened();
    const said = told();
    const writes = slowWrites();
    await insert('One. ');
    const saves = [host.documents.save(doc)];
    await settled();
    await insert('Two. ');
    saves.push(host.documents.save(doc));
    for (let round = 0; round < 2; round++)
      for (const write of await writes.underWay()) await write.done();
    expect(await Promise.all(saves)).toEqual([true, true]);
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
    expect(doc.isDirty).toBe(false);
    expect(said).toEqual([true, false]);
  });

  it('knows where the saved text is in the text now, changed before, between and during two saves', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const saves = [host.documents.save(doc)];
    const first = await writes.one();
    await insert('Two. ');
    saves.push(host.documents.save(doc));
    await insert('Three. ');
    await first.done();
    const second = await writes.one();
    await insert('Four. ');
    await second.done();
    await Promise.all(saves);
    expect(doc.savedContent).toBe(onDisk());
    const at = (text: string) => ['Three.', 'Two.', 'One.', 'words'].map((w) => text.indexOf(w));
    expect(at(onDisk()).map((place) => doc.offsetNow(place))).toEqual(at(doc.getText()));
    expect(doc.offsetNow(0)).toBe('Four. '.length);
  });

  it('stays unsaved when the write fails, and the save waiting behind it goes on', async () => {
    const { doc, insert } = await opened();
    const said = told();
    const writes = slowWrites();
    await insert('One. ');
    const first = host.documents.save(doc);
    const failed = expect(first).rejects.toThrow('The drive is gone');
    const write = await writes.one();
    await insert('Two. ');
    const second = host.documents.save(doc);
    write.fail();
    await failed;
    expect(doc.isDirty).toBe(true);
    expect(said).toEqual([true]);
    await (await writes.one()).done();
    expect(await second).toBe(true);
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
    expect(said).toEqual([true, false]);
  });

  it('is unsaved again when undone during the write, and no reload takes the undoing back', async () => {
    const { doc, insert, remove } = await opened();
    const said = told();
    const writes = slowWrites();
    await insert('One. ');
    const saving = host.documents.save(doc);
    const write = await writes.one();
    await write.land();
    await remove('One. '.length);
    const reload = host.documents.reloadIfChanged(doc);
    await settled();
    await write.done();
    await Promise.all([saving, reload]);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    expect(doc.getText()).toBe(SAVED);
    expect(doc.isDirty).toBe(true);
    await settled();
    expect(said).toEqual([true, false, true]);
  });

  it('keeps its text saved twice in a row, with a reload waiting for the first', async () => {
    const { doc, insert } = await opened();
    const said = told();
    const writes = slowWrites();
    await insert('One. ');
    const saves = [host.documents.save(doc)];
    const first = await writes.one();
    const reload = host.documents.reloadIfChanged(doc);
    await settled();
    saves.push(host.documents.save(doc));
    await first.done();
    for (const write of await writes.underWay()) await write.done();
    await Promise.all([...saves, reload]);
    expect(doc.getText()).toBe(`One. ${SAVED}`);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    expect(said).toEqual([true, false]);
  });

  it('keeps its text when a slow reload began before the second save and ends after it', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const first = host.documents.save(doc);
    await (await writes.one()).done();
    await first;
    const reads = slowReads();
    const reload = host.documents.reloadIfChanged(doc);
    const [read] = await reads();
    const second = host.documents.save(doc);
    // Were the second write not to wait for the read, the read would find the file half filled.
    const [write] = await writes.underWay();
    if (write) fs.writeFileSync(file, `One. ${SAVED}`.slice(0, 8));
    read!.look();
    await write?.done();
    await read!.end();
    for (const waited of await writes.underWay()) await waited.done();
    await Promise.all([second, reload]);
    expect(doc.getText()).toBe(`One. ${SAVED}`);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    expect(doc.isDirty).toBe(false);
  });

  it('is saved after one reload more, however often the file was seen to change', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    const reads = slowReads();
    const reloads = [host.documents.reloadIfChanged(doc)];
    const [running] = await reads();
    for (let i = 0; i < 5; i++) reloads.push(host.documents.reloadIfChanged(doc));
    await insert('One. ');
    const saving = host.documents.save(doc);
    for (let i = 0; i < 5; i++) reloads.push(host.documents.reloadIfChanged(doc));
    fs.writeFileSync(file, 'By another program.\n');
    await running!.end();
    // The one that waited sees what has changed since, and is all the save waits for.
    const [waited, ...others] = await reads();
    expect(others).toEqual([]);
    await waited!.end();
    expect(await reads()).toEqual([]);
    await (await writes.one()).done();
    expect(await saving).toBe(true);
    await Promise.all(reloads);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    // A change seen from here on is looked at again.
    const later = host.documents.reloadIfChanged(doc);
    fs.writeFileSync(file, 'By another program.\n');
    await (await reads())[0]!.end();
    await later;
    expect(doc.getText()).toBe('By another program.\n');
  });

  it('shows the text of another program when the save it was passed over for fails', async () => {
    const { doc } = await opened();
    fs.writeFileSync(file, 'Theirs.\n');
    const reads = slowReads();
    const reload = host.documents.reloadIfChanged(doc);
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(new Error('No permission'));
    const saving = host.documents.save(doc);
    const failed = expect(saving).rejects.toThrow('No permission');
    for (const read of await reads()) await read.end();
    await Promise.all([reload, failed]);
    expect(doc.getText()).toBe(SAVED);
    // At once, not when the folder says something the next time.
    const again = await reads();
    expect(again).toHaveLength(1);
    await again[0]!.end();
    expect(doc.getText()).toBe('Theirs.\n');
    expect(doc.isDirty).toBe(false);
    expect(onDisk()).toBe('Theirs.\n');
  });

  it('keeps its text saved twice in a row, with giving it up waiting for the first', async () => {
    const { doc, insert } = await opened();
    const said = told();
    const writes = slowWrites();
    await insert('One. ');
    const saves = [host.documents.save(doc)];
    const first = await writes.one();
    const reverting = host.documents.revert(doc);
    await settled();
    saves.push(host.documents.save(doc));
    await first.done();
    for (const write of await writes.underWay()) await write.done();
    await Promise.all([...saves, reverting]);
    expect(doc.getText()).toBe(`One. ${SAVED}`);
    expect(onDisk()).toBe(`One. ${SAVED}`);
    expect(doc.isDirty).toBe(false);
    expect(said.at(-1)).toBe(false);
  });

  it('keeps its text when the second save comes while the first is noticed on disk', async () => {
    // How long a write takes and when the second save comes, with the folder really watched.
    const timings = [
      [200, 150],
      [200, 180],
      [400, 150],
      [400, 180],
    ] as const;
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const takes = new Map<string, number>();
    const write = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (target: string, data: string) => {
      const ms = takes.get(target);
      if (ms === undefined) return write(target, data);
      fs.truncateSync(target);
      await pause(ms);
      return write(target, data);
    }) as typeof fs.promises.writeFile);
    const texts = await Promise.all(
      timings.map(async ([ms, after]) => {
        const target = path.join(folder, `part-${ms}-${after}.tex`);
        fs.writeFileSync(target, SAVED);
        takes.set(target, ms);
        const doc = await host.documents.open(Uri.file(target));
        host.documents.retain(doc);
        await pause(200); // its folder is watched by now, and has nothing left to say
        const edit = new WorkspaceEdit();
        edit.insert(doc.uri, new Position(0, 0), 'One. ');
        await host.documents.applyEdit(edit);
        const saves = [host.documents.save(doc)];
        await pause(after);
        saves.push(host.documents.save(doc));
        await Promise.all(saves);
        await pause(400); // what the folder says of the second is dealt with too
        return [doc.getText(), fs.readFileSync(target, 'utf8'), doc.isDirty];
      }),
    );
    expect(texts).toEqual(timings.map(() => [`One. ${SAVED}`, `One. ${SAVED}`, false]));
  });

  it('given up, it is the file’s text whole, also where something is just being erased in Source', async () => {
    fs.writeFileSync(file, 'the words.\n');
    const { doc, insert } = await opened();
    await insert('the ');
    let source = EditorState.create({
      doc: doc.cmText,
      extensions: [collab({ startVersion: doc.collabVersion })],
    });
    await settled();
    rpc.on(WorkbenchMethods.docUpdates, ({ updates }: DocUpdatesParams) => {
      const received = updates.map(({ clientID, changes }) => ({
        clientID,
        changes: ChangeSet.fromJSON(changes),
      }));
      source = receiveUpdates(source, received).state;
    });
    // The first of the two is erased, and the host has not heard of it.
    source = source.update({ changes: { from: 0, to: 4 } }).state;
    await host.documents.revert(doc);
    await settled();
    expect(doc.getText()).toBe('the words.\n');
    expect(source.doc.toString()).toBe('the words.\n');
  });

  it('takes no emptied or cut file for the text while a save waits, whoever is writing it', async () => {
    for (const left of ['', 'Inven']) {
      fs.writeFileSync(file, SAVED);
      const { doc } = await opened();
      // Another program has begun to write the file, which is noticed as the person saves.
      fs.writeFileSync(file, left);
      const reload = host.documents.reloadIfChanged(doc);
      const saving = host.documents.save(doc);
      await Promise.all([reload, saving]);
      expect(doc.getText()).toBe(SAVED);
      expect(onDisk()).toBe(SAVED);
      expect(doc.isDirty).toBe(false);
    }
  });

  it('given up during the write, it is what the write leaves on disk', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const saving = host.documents.save(doc);
    const write = await writes.one();
    await insert('Two. ');
    const reverting = host.documents.revert(doc);
    await settled();
    await write.done();
    await Promise.all([saving, reverting]);
    expect(doc.getText()).toBe(onDisk());
    expect(doc.isDirty).toBe(false);
  });
});

describe('text changed while its file is being saved: the page', () => {
  /** The middle of the window with main.tex shown in Document, connected as main.ts does. */
  async function shown(...answers: Awaited<ReturnType<EditorAreaDeps['confirmClose']>>[]) {
    const { EditorArea } = await import('../src/workbench/editors.js');
    const document = await opened();
    const asked: string[] = [];
    const notSaved: string[] = [];
    const nothing = () => {};
    const editors = new EditorArea(new FakeElement('div') as unknown as HTMLElement, {
      frames: {
        create: nothing,
        get: nothing,
        place: nothing,
        focus: nothing,
        dispose: nothing,
      } as unknown as WebviewFrames,
      context: { set: nothing } as unknown as ContextKeys,
      host: () => rpc,
      confirmClose: async (label) => {
        asked.push(label);
        return answers.shift() ?? 'cancel';
      },
      noteOf: () => undefined,
      notSaved: (label) => notSaved.push(label),
      picture: async () => undefined,
      focusState: () => 'editor',
      changed: nothing,
    });
    connectLeftSide({
      rpc,
      layout: { onDidChangeVisibility: () => nothing },
      panel: { edited: nothing, saved: nothing, reveal: nothing } as unknown as PaperPanel,
      editors,
      relPathOf: () => 'main.tex',
      readPaper: nothing,
    });
    const view = editors.openWebview({
      id: 'document',
      viewType: DOCUMENT_VIEW_TYPE,
      title: 'main.tex',
      placement: {
        kind: 'editor',
        group: 'active',
        preserveFocus: false,
        customEditorUri: uriToDto(document.doc.uri),
      },
    } as WebviewCreateParams)!;
    /** The files a closing window asks about, and Save All before it closes leaves unsaved. */
    const unsaved = () => editors.dirtyUris().map((uri) => path.basename(uri.path));
    return { ...document, editors, view, asked, notSaved, unsaved };
  }

  it('typed in Source during a save: still marked, and closing it or the window asks', async () => {
    const { type, editors, view, asked, unsaved } = await shown('cancel');
    const writes = slowWrites();
    await type('One. ');
    expect(unsaved()).toEqual(['main.tex']);
    const saving = editors.save();
    const write = await writes.one();
    await type('Two. ');
    await write.done();
    await saving;
    expect(view.dirty).toBe(true);
    expect(unsaved()).toEqual(['main.tex']);
    expect(await editors.close(view)).toBe(false);
    expect(asked).toEqual(['main.tex']);
    // Saved with nothing typed meanwhile, neither asks.
    const again = editors.save();
    await (await writes.one()).done();
    await again;
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
    expect(unsaved()).toEqual([]);
    expect(await editors.close(view)).toBe(true);
    expect(asked).toEqual(['main.tex']);
  });

  it('typed while Save All runs before the window closes: a file is left, so the window stays', async () => {
    const { insert, editors, unsaved } = await shown();
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const saving = editors.saveAll();
    const write = await writes.one();
    await insert('Two. ');
    await write.done();
    await saving;
    expect(unsaved()).toEqual(['main.tex']);
  });

  it('typed while a closing view is saved: it asks again, and closes with everything on disk', async () => {
    const { insert, editors, view, asked } = await shown('save', 'save');
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const closing = editors.close(view);
    const write = await writes.one();
    await insert('Two. ');
    await write.done();
    expect(asked).toEqual(['main.tex', 'main.tex']);
    expect(editors.view(view.id)).toBe(view);
    await (await writes.one()).done();
    expect(await closing).toBe(true);
    expect(editors.view(view.id)).toBeUndefined();
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
  });

  it('saved twice in quick succession on a slow drive: the text stays, and closing asks nothing', async () => {
    const { doc, insert, editors, view, asked, unsaved } = await shown('save');
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const saves = [editors.save()];
    const first = await writes.one();
    const reload = host.documents.reloadIfChanged(doc);
    saves.push(editors.save());
    await settled();
    await first.done();
    for (const write of await writes.underWay()) await write.done();
    expect(await Promise.all(saves)).toEqual([true, true]);
    await reload;
    await settled();
    expect(doc.getText()).toBe(`One. ${SAVED}`);
    expect(unsaved()).toEqual([]);
    expect(await editors.close(view)).toBe(true);
    expect(asked).toEqual([]);
    expect(onDisk()).toBe(`One. ${SAVED}`);
  });

  it('a closing view whose save fails stays open, still marked, and it is said', async () => {
    const { insert, editors, view, asked, notSaved, unsaved } = await shown('save');
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const closing = editors.close(view);
    (await writes.one()).fail();
    expect(await closing).toBe(false);
    expect(asked).toEqual(['main.tex']);
    expect(notSaved).toEqual(['main.tex']);
    expect(editors.view(view.id)).toBe(view);
    expect(unsaved()).toEqual(['main.tex']);
  });
});

describe('saving, typing, reloading and giving up, in any order on a slow drive', () => {
  /** What the person does; `elsewhere`: another program writes the file, seen before they go on. */
  const STEPS = ['type', 'type', 'write', 'erase', 'save', 'save', 'give up', 'elsewhere'] as const;

  interface Drive {
    text: string;
    /** Reads and writes under way. */
    busy: number;
    s: fc.Scheduler;
    /** The file changed, and its folder is watched. */
    changed(): void;
  }

  /** The drives of the files under test: each step of a read or a write comes when `s` lets it. */
  function drives() {
    const files = new Map<string, Drive>();
    const { readFile, writeFile } = fs.promises;
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async (target: string, how: 'utf8') => {
      const drive = files.get(target);
      if (!drive) return readFile(target, how);
      drive.busy++;
      await drive.s.schedule(Promise.resolve(), 'a read begins');
      const { text } = drive;
      await drive.s.schedule(Promise.resolve(), 'a read ends');
      drive.busy--;
      return text;
    }) as typeof readFile);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (target: string, data: string) => {
      const drive = files.get(target);
      if (!drive) return writeFile(target, data);
      drive.busy++;
      // Emptied, then filled.
      for (const length of [0, Math.ceil(data.length / 2), data.length]) {
        await drive.s.schedule(Promise.resolve(), `a write of ${data.length} is at ${length}`);
        drive.text = data.slice(0, length);
        drive.changed();
      }
      await drive.s.schedule(Promise.resolve(), 'a write ends');
      drive.busy--;
    }) as typeof writeFile);
    return files;
  }

  /** Source: an editor that follows the host's document, sending what is typed as the page does. */
  function editor(target: string, s: fc.Scheduler) {
    const doc = host.documents.get(Uri.file(target))!;
    const uri = uriToDto(doc.uri);
    let state = EditorState.create({
      doc: doc.cmText,
      extensions: [collab({ startVersion: doc.collabVersion })],
    });
    let pushing = false;
    const push = async (): Promise<void> => {
      if (pushing || sendableUpdates(state).length === 0) return;
      pushing = true;
      await s.schedule(Promise.resolve(), 'what was typed is sent');
      await rpc.request(HostMethods.docPush, {
        uri,
        version: getSyncedVersion(state),
        updates: sendableUpdates(state).map(({ clientID, changes }) => ({
          clientID,
          changes: changes.toJSON() as unknown,
        })),
      });
      pushing = false;
      return push();
    };
    const off = rpc.on(WorkbenchMethods.docUpdates, (p: DocUpdatesParams) => {
      if (p.uri.path !== uri.path) return;
      const fresh = p.updates.slice(getSyncedVersion(state) - p.version);
      state = receiveUpdates(
        state,
        fresh.map(({ clientID, changes }) => ({
          clientID,
          changes: ChangeSet.fromJSON(changes),
        })),
      ).state;
    });
    return {
      text: () => state.doc.toString(),
      change(from: number, to: number, insert: string) {
        state = state.update({ changes: { from, to, insert } }).state;
        void push();
      },
      unsent: () => pushing || sendableUpdates(state).length > 0,
      off,
    };
  }

  const WORD = /<\d+>/g;
  const wordsOf = (text: string): string[] => text.match(WORD) ?? [];

  let runs = 0;
  /** One order of things, to its end: the words the person has, and the texts there are. */
  async function live(
    files: Map<string, Drive>,
    s: fc.Scheduler,
    steps: readonly { step: (typeof STEPS)[number]; where: number }[],
  ) {
    const target = path.join(folder, `run-${++runs}.tex`);
    fs.writeFileSync(target, SAVED);
    const doc = await host.documents.open(Uri.file(target));
    host.documents.retain(doc);
    const uri = uriToDto(doc.uri);
    const drive: Drive = {
      text: SAVED,
      busy: 0,
      s,
      changed: () =>
        void s
          .schedule(Promise.resolve(), 'the change is noticed')
          .then(() => host.documents.reloadIfChanged(doc)),
    };
    files.set(target, drive);
    const source = editor(target, s);
    let marked = false;
    const off = rpc.on(
      WorkbenchMethods.docDirty,
      (p: { uri: { path: string }; dirty: boolean }) => {
        if (p.uri.path === uri.path) marked = p.dirty;
      },
    );

    const kept = new Set<string>();
    /** Written or erased while changes were being given up: there or not, both are right. */
    const either = new Set<string>();
    let givingUp = 0;
    let written = 0;
    let asked = 0;
    const ask = async (method: string, then?: () => void) => {
      asked++;
      await rpc.request(method, { uri });
      then?.();
      asked--;
    };
    const newWord = () => {
      const word = `<${++written}>`;
      (givingUp > 0 ? either : kept).add(word);
      return word;
    };
    const act = {
      type(where: number) {
        const text = source.text();
        const at = [0, text.indexOf('words'), text.length][where]!;
        source.change(at, at, newWord());
      },
      /** In Document: the extension's edit of the host's text. */
      async write() {
        const edit = new WorkspaceEdit();
        edit.insert(doc.uri, new Position(0, 0), newWord());
        await host.documents.applyEdit(edit);
      },
      erase() {
        const text = source.text();
        const word = [...kept].filter((known) => text.includes(known)).at(-1);
        if (word === undefined) return;
        const at = text.indexOf(word);
        source.change(at, at + word.length, '');
        kept.delete(word);
        if (givingUp > 0) either.add(word);
      },
      save: () => void ask(HostMethods.docSave),
      'give up'() {
        givingUp++;
        void ask(HostMethods.docRevert, () => {
          // The text is the file's again, but for what is still on its way from Source.
          const [inFile, inSource] = [wordsOf(drive.text), wordsOf(source.text())];
          kept.clear();
          either.clear();
          for (const word of [...inFile, ...inSource]) {
            const both = inFile.includes(word) && inSource.includes(word);
            (both ? kept : either).add(word);
          }
          givingUp--;
        });
      },
      async elsewhere() {
        const idle = drive.busy === 0 && asked === 0 && !source.unsent();
        if (!idle || doc.isDirty) return;
        drive.text = newWord() + drive.text;
        await host.documents.reloadIfChanged(doc);
      },
    };
    void (async () => {
      for (const { step, where } of steps) {
        await s.schedule(Promise.resolve(), `the person: ${step}`);
        await act[step](where);
      }
    })();

    /** Until nothing is left to do. */
    const settle = async () => {
      const quiet = () => new Promise((resolve) => setImmediate(resolve));
      await quiet();
      while (s.count() > 0) {
        await s.waitOne();
        await quiet();
      }
      return { editor: source.text(), host: doc.getText(), file: drive.text, marked };
    };
    const before = await settle();
    void ask(HostMethods.docSave);
    const after = await settle();
    source.off();
    off();
    files.delete(target);
    host.documents.release(doc);
    return { before, after, kept, either };
  }

  it('leaves the editor, the host and the file with the last text the person had', async () => {
    const files = drives();
    const step = fc.record({ step: fc.constantFrom(...STEPS), where: fc.nat(2) });
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(step, { minLength: 1, maxLength: 10 }),
        async (s, steps) => {
          const { before, after, kept, either } = await live(files, s, steps);
          const text = before.editor;
          // Every word the person has, once, and nothing of the rest lost. What was written while
          // changes were given up may be anywhere, so it is taken out first.
          let sure = text;
          for (let left = ''; left !== sure;)
            sure = [...either].reduce((rest, word) => rest.replace(word, ''), (left = sure));
          expect(wordsOf(sure).sort()).toEqual(
            [...kept].filter((word) => !either.has(word)).sort(),
          );
          expect(sure.replace(WORD, '')).toBe(SAVED);
          // The host has that text too, marked as unsaved exactly when the file has another.
          expect(before).toEqual({ ...before, host: text, marked: before.file !== text });
          expect(after).toEqual({ editor: text, host: text, file: text, marked: false });
        },
      ),
      { numRuns: 300 },
    );
  });
});
