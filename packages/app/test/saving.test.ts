/**
 * Text changed while its file is being written: it is unsaved until a save has it, in the host's
 * documents and in the page (the unsaved mark, what closing a view or the window asks).
 */
import { execFileSync } from 'node:child_process';
import fsModule, * as fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import { ChangeSet, EditorState } from '@codemirror/state';
import {
  SAVE_DRAFT_PREFIX,
  initProject,
  listCheckpoints,
  readSnapshotSource,
  resolveTextVersion,
} from '@palimtex/core';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaperReader } from '../src/host/paper.js';
import { withUnsaved } from '../src/host/setup.js';
import type { TextDocumentImpl } from '../src/host/vscode/documents.js';
import { Position, Range, Uri, WorkspaceEdit, uriToDto } from '../src/host/vscode/types.js';
import {
  HostMethods,
  WorkbenchMethods,
  type DocAttachResult,
  type DocUpdatesParams,
  type MessageBoxParams,
  type MessageParams,
  type PaperDto,
  type UriDto,
  type WebviewCreateParams,
  type WhoseText,
} from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import type { ContextKeys } from '../src/workbench/commands.js';
import type { EditorAreaDeps, OpenView } from '../src/workbench/editors.js';
import { connectLeftSide } from '../src/workbench/left-side.js';
import { PaperPanel, type PaperPanelDeps } from '../src/workbench/paper-panel.js';
import { onlyRead } from '../src/workbench/read-only.js';
import {
  FilesBeingSaved,
  HeldWindow,
  askCloseAnyway,
  askWhoseText,
} from '../src/workbench/saving.js';
import { ViewHeader, type ViewHeaderDeps } from '../src/workbench/view-header.js';
import { DOCUMENT_VIEW_TYPE, savedState, titleSavedState } from '../src/workbench/views.js';
import type { WebviewFrames } from '../src/workbench/webviews.js';
import { FakeElement, fakeGlobals } from './support/fake-page.js';
import { windowHost } from './support/window-host.js';

/** How a file is copied with all the system keeps of it: as the system does, unless a test says. */
const copying = vi.hoisted(() => ({
  whole: undefined as ((from: string, to: string) => Promise<void>) | undefined,
}));
vi.mock('../src/platform/index.js', async (load) => {
  const platform = await load<typeof import('../src/platform/index.js')>();
  return {
    ...platform,
    currentPlatform: () => {
      const current = platform.currentPlatform();
      return { ...current, copyWhole: copying.whole ?? current.copyWhole };
    },
  };
});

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
  copying.whole = undefined;
  host.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(folder, { recursive: true, force: true });
});

const onDisk = () => fs.readFileSync(file, 'utf8');
const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** A new file on its way to take the paper's place. */
const isDraft = (target: string) => path.basename(target).startsWith(SAVE_DRAFT_PREFIX);

/** What is held by now; waited for while a save or a reload may still come to it. */
async function heldNow<T>(held: T[]): Promise<T[]> {
  const until = Date.now() + 500;
  do await settled();
  while (held.length === 0 && Date.now() < until);
  return held.splice(0);
}

/**
 * Writes of the paper take as long as the test says, as on a slow drive. As a real one does, a
 * write empties what it writes to first and then fills it.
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
    if (target !== file && !isDraft(target)) return write(target, data);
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
      return (await heldNow(held)).reverse();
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
  const slow = ((target: string) => {
    if (target !== file) return read(target);
    return new Promise<Buffer>((resolve) => {
      let text: Buffer | undefined;
      const look = () => void (text ??= fs.readFileSync(file));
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
  return (): Promise<Held[]> => heldNow(held);
}

/** What the person answers when another program changed the file too, and how often they are asked. */
function answering(...answers: WhoseText[]) {
  const asked: string[] = [];
  rpc.handle(WorkbenchMethods.docWhoseText, (p: { uri: UriDto }) => {
    asked.push(path.basename(p.uri.path));
    return answers.shift() ?? 'later';
  });
  return asked;
}

async function opened(target = file) {
  const doc = await host.documents.open(Uri.file(target));
  host.documents.retain(doc);
  // The test says when a change on disk is noticed.
  host.documents['unwatch'](doc);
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

/**
 * The paper's title on the left side and the middle's header, drawn as main.ts does, and what a
 * person sees and hears of saving in them. The left side is shown, as at every start.
 */
function windowOn() {
  const title = new FakeElement('div');
  const actions = new FakeElement('div');
  const shortcut = () => '⌘S';
  const header = new ViewHeader(
    title as unknown as HTMLElement,
    actions as unknown as HTMLElement,
    {
      context: { onChange: () => {}, get: () => undefined, lookup: () => undefined },
      contributions: () => undefined,
      shortcut,
    } as unknown as ViewHeaderDeps,
  );
  const panel = new PaperPanel({
    folder: { name: 'paper', path: '/paper' },
    shortcut,
  } as unknown as PaperPanelDeps);
  const left = panel.element as unknown as FakeElement;
  /** The sign in one of them, with any word in it; '' where it is empty, undefined where there is none. */
  const signIn = (part: FakeElement) => {
    const mark = part.querySelector('.saved-mark')!;
    return {
      seen: () => {
        if (mark.hidden) return undefined;
        const check = mark.querySelector('.icon') ? '✓' : '';
        const dot = mark.querySelector('.unsaved-dot')!.hidden ? '' : '●';
        return check + dot + mark.textContent;
      },
      pointedAt: () => (mark as unknown as { title: string }).title,
      /** The check that is being drawn anew, a new one each time. */
      drawn: () => mark.querySelector('.drawn'),
    };
  };
  let isTitleShown = true;
  let last: Parameters<typeof update> = [undefined, { unsaved: [], isSaving: false }];
  function update(
    active: OpenView | undefined,
    files: { unsaved: readonly UriDto[]; isSaving: boolean },
    hasPaper = true,
  ): void {
    last = [active, files, hasPaper];
    header.update(active, [], hasPaper, undefined, { ...files, isTitleShown });
    panel.showSaved(titleSavedState({ ...files, hasPaper, isTitleShown }), files.isSaving);
  }
  return {
    update,
    savedAsAsked: () => {
      header.savedAsAsked();
      panel.savedAsAsked();
    },
    showLeftSide: (shown: boolean) => {
      isTitleShown = shown;
      update(...last);
    },
    /** Beside the paper's title. */
    ...signIn(left),
    /** Beside the name of what is shown. */
    inHeader: signIn(title),
    /** What is not saved behind the view shown, in words. */
    behind: () => title.querySelector('.unsaved-behind')!.textContent,
    /** What is read out of saving, wherever; what Refresh found is the line before the header's. */
    readOut: () =>
      [left, actions]
        .map((part) => part.querySelectorAll('.only-read-out').at(-1)!.textContent)
        .join(''),
  };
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
    const asked = answering('mine');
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
    expect(asked).toEqual(['main.tex']);
    // A change seen from here on is looked at again.
    const later = host.documents.reloadIfChanged(doc);
    fs.writeFileSync(file, 'By another program.\n');
    await (await reads())[0]!.end();
    await later;
    expect(doc.getText()).toBe('By another program.\n');
  });

  it('shows the text of another program at once, also a shorter one while a save waits, and writes nothing', async () => {
    const { doc } = await opened();
    fs.writeFileSync(file, 'Theirs.\n');
    const reads = slowReads();
    const reload = host.documents.reloadIfChanged(doc);
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(new Error('Nothing is written'));
    const saving = host.documents.save(doc);
    for (const read of await reads()) await read.end();
    await Promise.all([reload, saving]);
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
      const ms = takes.get(path.dirname(target));
      if (ms === undefined) return write(target, data);
      fs.truncateSync(target);
      await pause(ms);
      return write(target, data);
    }) as typeof fs.promises.writeFile);
    const texts = await Promise.all(
      timings.map(async ([ms, after]) => {
        const part = path.join(folder, `part-${ms}-${after}`);
        const target = path.join(part, 'main.tex');
        fs.mkdirSync(part);
        fs.writeFileSync(target, SAVED);
        takes.set(part, ms);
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

  it('takes no emptied or cut file for the text while another program is writing it, a save waiting or not', async () => {
    for (const [left, whole, saves] of [
      ['', `Theirs. ${SAVED}`, true],
      ['Theirs. Inv', `Theirs. ${SAVED}`, true],
      ['Inven', 'Invented.\n', true],
      [`Theirs, longer. ${SAVED}`.slice(0, 25), `Theirs, longer. ${SAVED}`, false],
    ] as const) {
      fs.writeFileSync(file, SAVED);
      const { doc } = await opened();
      const texts = new Set<string>();
      const off = host.documents.onDidChange.event(() => texts.add(doc.getText()));
      // Another program has begun to write the file, which is noticed as the person saves.
      fs.writeFileSync(file, left);
      const reload = host.documents.reloadIfChanged(doc);
      const saving = saves && host.documents.save(doc);
      await new Promise((resolve) => setTimeout(resolve, 60));
      fs.writeFileSync(file, whole);
      await Promise.all([reload, saving]);
      expect([doc.getText(), onDisk(), doc.isDirty]).toEqual([whole, whole, false]);
      expect([...texts]).toEqual([whole]);
      off.dispose();
      await host.documents.revert(doc);
      host.documents.release(doc);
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

describe('a file another program changed too: the host', () => {
  const THEIRS = `Theirs. ${SAVED}`;
  /** The change is on disk and noticed, unless the person saves before that. */
  async function changed(text = THEIRS, { noticed = true } = {}) {
    const document = await opened();
    await document.insert('Mine. ');
    fs.writeFileSync(file, text);
    if (noticed) await host.documents.reloadIfChanged(document.doc);
    return document;
  }
  const state = (doc: TextDocumentImpl) => [doc.getText(), onDisk(), doc.isDirty];

  for (const noticed of [true, false]) {
    const when = noticed ? '' : ', saved before the change is noticed';
    it(`is not written over until the person says which text it gets${when}`, async () => {
      const { doc } = await changed(THEIRS, { noticed });
      const mine = `Mine. ${SAVED}`;
      const asked = answering('later', 'mine');
      expect(await host.documents.save(doc)).toBe(false);
      expect(state(doc)).toEqual([mine, THEIRS, true]);
      expect(await host.documents.save(doc)).toBe(true);
      expect(state(doc)).toEqual([mine, mine, false]);
      expect(asked).toEqual(['main.tex', 'main.tex']);
      // Said once, it is the person's file again.
      await host.documents.save(doc);
      expect(asked).toHaveLength(2);
    });

    it(`gives the file’s text when the person says so${when}`, async () => {
      const { doc } = await changed(THEIRS, { noticed });
      answering('theirs');
      expect(await host.documents.save(doc)).toBe(true);
      expect(state(doc)).toEqual([THEIRS, THEIRS, false]);
    });
  }

  it('is taken without a question when nothing is unsaved, also right before it is noticed', async () => {
    const { doc } = await opened();
    const asked = answering();
    for (const theirs of [THEIRS, 'Shorter.\n', `Longer. ${SAVED}${SAVED}`]) {
      fs.writeFileSync(file, theirs);
      expect(await host.documents.save(doc)).toBe(true);
      expect(state(doc)).toEqual([theirs, theirs, false]);
    }
    expect(asked).toEqual([]);
  });

  it('is what undoing gives, not the text saved before', async () => {
    const { doc, remove } = await changed();
    const asked = answering();
    await remove('Mine. '.length);
    // Not what the file has, so not shown as saved.
    expect(doc.isDirty).toBe(true);
    await vi.waitFor(() => expect(state(doc)).toEqual([THEIRS, THEIRS, false]), 10_000);
    expect(await host.documents.save(doc)).toBe(true);
    expect(onDisk()).toBe(THEIRS);
    expect(asked).toEqual([]);
  });

  it('with the text the person typed too is saved, with nothing to ask, then or later', async () => {
    const { doc, insert } = await changed(`Mine. ${SAVED}`);
    const asked = answering();
    expect(doc.isDirty).toBe(false);
    expect(await host.documents.save(doc)).toBe(true);
    // Theirs first, and the same typed here after that.
    fs.writeFileSync(file, `More. Mine. ${SAVED}`);
    await insert('re. ');
    await host.documents.reloadIfChanged(doc);
    expect(doc.isDirty).toBe(true);
    await insert('Mo');
    expect(doc.isDirty).toBe(false);
    await insert('Again. ');
    expect(await host.documents.save(doc)).toBe(true);
    expect(asked).toEqual([]);
    expect(onDisk()).toBe(`Again. More. Mine. ${SAVED}`);
  });

  it('half written as the person’s own change is undone, it is not taken before it is whole', async () => {
    const { doc, insert, remove } = await opened();
    await insert('Mine. ');
    const texts = new Set<string>();
    host.documents.onDidChange.event(() => texts.add(doc.getText()));
    fs.writeFileSync(file, 'Theirs. Inv');
    const reads = slowReads();
    const reload = host.documents.reloadIfChanged(doc);
    const [read] = await reads();
    await remove('Mine. '.length);
    vi.mocked(fs.promises.readFile).mockRestore();
    await read!.end();
    await reload;
    fs.writeFileSync(file, THEIRS);
    await vi.waitFor(() => expect(state(doc)).toEqual([THEIRS, THEIRS, false]), 10_000);
    expect([...texts]).toEqual([SAVED, THEIRS]);
  });

  it('changed again while the person is asked: they are asked about that too', async () => {
    const { doc } = await changed();
    let times = 0;
    rpc.handle(WorkbenchMethods.docWhoseText, (): WhoseText => {
      if (++times === 1) fs.writeFileSync(file, `Again. ${THEIRS}`);
      return times === 1 ? 'mine' : 'later';
    });
    expect(await host.documents.save(doc)).toBe(false);
    expect(times).toBe(2);
    expect(state(doc)).toEqual([`Mine. ${SAVED}`, `Again. ${THEIRS}`, true]);
  });

  it('is asked about once for saves in quick succession, and not for those nobody asked for', async () => {
    const { doc, insert } = await changed();
    const asked = answering();
    const { documents } = host;
    expect(await Promise.all([documents.save(doc), documents.save(doc)])).toEqual([false, false]);
    expect(asked).toHaveLength(1);
    await insert('More. ');
    for (let i = 0; i < 3; i++) expect(await documents.save(doc, { unasked: true })).toBe(false);
    expect(asked).toHaveLength(1);
    // Another change of theirs is another question, which waits for a save of the person's own.
    fs.writeFileSync(file, `Again. ${THEIRS}`);
    for (let i = 0; i < 3; i++) expect(await documents.save(doc, { unasked: true })).toBe(false);
    expect(asked).toHaveLength(1);
    expect(state(doc)).toEqual([`More. Mine. ${SAVED}`, `Again. ${THEIRS}`, true]);
    await documents.save(doc);
    expect(asked).toHaveLength(2);
    expect(onDisk()).toBe(`Again. ${THEIRS}`);
  });

  it('while a save nobody asked for looks at the file, or right before its write: left alone, unasked', async () => {
    const { doc, insert } = await opened();
    const asked = answering('mine');
    await insert('Mine. ');
    const reads = slowReads();
    fs.writeFileSync(file, `First. ${SAVED}`);
    const looking = host.documents.save(doc, { unasked: true });
    const [read] = await reads();
    fs.writeFileSync(file, THEIRS);
    await read!.end();
    vi.restoreAllMocks();
    expect(await looking).toBe(false);
    expect(state(doc)).toEqual([`Mine. ${SAVED}`, THEIRS, true]);
    await host.documents.revert(doc);

    await insert('Mine. ');
    const writes = slowWrites();
    const writing = host.documents.save(doc, { unasked: true });
    const write = await writes.one();
    fs.writeFileSync(file, `Again. ${THEIRS}`);
    await write.done();
    expect(await writing).toBe(false);
    expect(state(doc)).toEqual([`Mine. ${THEIRS}`, `Again. ${THEIRS}`, true]);
    expect(asked).toEqual([]);
  });

  it('gone, is made again by the person’s save, and by no other', async () => {
    const { doc, insert } = await opened();
    await insert('Mine. ');
    fs.rmSync(file);
    expect(await host.documents.save(doc, { unasked: true })).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(await host.documents.save(doc)).toBe(true);
    expect(state(doc)).toEqual([`Mine. ${SAVED}`, `Mine. ${SAVED}`, false]);
  });

  it('given other line endings, keeps them; the page counts them and unsaved text stays', async () => {
    const eols: unknown[] = [];
    rpc.on(WorkbenchMethods.docUpdates, (p: DocUpdatesParams) => p.eol && eols.push(p.eol));
    const windows = SAVED.replaceAll('\n', '\r\n');
    const { doc, insert } = await changed(windows);
    const asked = answering();
    expect(await host.documents.save(doc)).toBe(true);
    expect(state(doc)).toEqual([`Mine. ${windows}`, `Mine. ${windows}`, false]);
    expect(eols).toEqual(['\r\n']);
    await insert('More. ');
    fs.writeFileSync(file, `Mine. ${SAVED}`);
    expect(await host.documents.save(doc)).toBe(true);
    expect(onDisk()).toBe(`More. Mine. ${SAVED}`);
    expect(asked).toEqual([]);
  });

  it('is shown whole when the file is opened while another program is writing it', async () => {
    for (const left of ['', 'Theirs. Inv']) {
      fs.writeFileSync(file, left);
      const opening = opened();
      await new Promise((resolve) => setTimeout(resolve, 60));
      fs.writeFileSync(file, THEIRS);
      const { doc } = await opening;
      expect(state(doc)).toEqual([THEIRS, THEIRS, false]);
      host.documents.release(doc);
    }
  });

  it('right after the file was opened, before its folder is watched, is shown too', async () => {
    const doc = await host.documents.open(Uri.file(file));
    for (const watcher of host.documents['watchers'].get(doc.uri.toString())!) watcher.close();
    fs.writeFileSync(file, THEIRS);
    await vi.waitFor(() => expect(state(doc)).toEqual([THEIRS, THEIRS, false]), 5000);
  });

  it('is asked about when it was half written as the person typed into it', async () => {
    const { doc, insert } = await opened();
    // A program that stops for long in the middle: its half is the file's text for a while.
    fs.writeFileSync(file, 'Theirs. Inv');
    await host.documents.reloadIfChanged(doc);
    await insert('Mine. ');
    fs.writeFileSync(file, THEIRS);
    const asked = answering('theirs');
    await host.documents.save(doc);
    expect(asked).toHaveLength(1);
    expect(state(doc)).toEqual([THEIRS, THEIRS, false]);
  });

  it('saved by the app is no change of another program: no text is taken and nothing asked', async () => {
    const doc = await host.documents.open(Uri.file(file));
    host.documents.retain(doc);
    const asked = answering();
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await pause(200); // its folder is watched by now, and has nothing left to say
    let events = 0;
    for (let i = 0; i < 4; i++) {
      const edit = new WorkspaceEdit();
      edit.insert(doc.uri, new Position(0, 0), 'x');
      await host.documents.applyEdit(edit);
      const off = host.documents.onDidChange.event(() => events++);
      await host.documents.save(doc);
      await pause(250);
      off.dispose();
    }
    expect(events).toBe(0);
    expect(asked).toEqual([]);
    expect(state(doc)).toEqual([`xxxx${SAVED}`, `xxxx${SAVED}`, false]);
  });
});

describe('a file closed, or a drive that does not answer, while it is saved: the host', () => {
  it('saved twice and closed, opens again whole while it is still being written', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const saves = [host.documents.save(doc)];
    const first = await writes.one();
    saves.push(host.documents.save(doc));
    await first.done();
    const others = await writes.underWay();
    host.documents.release(doc);
    const opening = host.documents.open(Uri.file(file));
    await settled();
    for (const write of others) await write.done();
    await Promise.all(saves);
    expect((await opening).getText()).toBe(`One. ${SAVED}`);
    expect(onDisk()).toBe(`One. ${SAVED}`);
  });

  it('is read only after the write of a document that is closed already', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const saving = host.documents.save(doc);
    const write = await writes.one();
    host.documents['close'](doc);
    let text: string | undefined;
    const opening = host.documents.open(Uri.file(file)).then((again) => (text = again.getText()));
    await settled();
    expect(text).toBeUndefined();
    await write.done();
    await Promise.all([saving, opening]);
    expect(text).toBe(`One. ${SAVED}`);
  });

  it('undone while it is written, a text no view shows any more stays open, unsaved', async () => {
    const { doc, insert, remove } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const saving = host.documents.save(doc);
    const write = await writes.one();
    await remove('One. '.length);
    host.documents.release(doc);
    await write.done();
    await saving;
    expect(host.documents.get(doc.uri)).toBe(doc);
    expect([doc.getText(), doc.isDirty]).toEqual([SAVED, true]);
    // Saved, it is let go of.
    const again = host.documents.save(doc);
    await (await writes.one()).done();
    await again;
    expect(host.documents.get(doc.uri)).toBeUndefined();
    expect(onDisk()).toBe(SAVED);
  });

  it('is saved before a closed window’s host ends, and a question left open is no answer', async () => {
    const { doc, insert } = await opened();
    const writes = slowWrites();
    await insert('One. ');
    const saving = host.documents.save(doc);
    const write = await writes.one();
    let finished = false;
    const finishing = host.documents.finish().then(() => (finished = true));
    await settled();
    expect(finished).toBe(false);
    await write.done();
    await Promise.all([saving, finishing]);
    expect(onDisk()).toBe(`One. ${SAVED}`);

    await insert('Two. ');
    fs.writeFileSync(file, 'Theirs.\n');
    rpc.handle(WorkbenchMethods.docWhoseText, () => new Promise(() => {}));
    const left = host.documents.save(doc);
    await host.documents.finish();
    expect(await left).toBe(false);
    expect(onDisk()).toBe('Theirs.\n');
  });

  /** Reads of the paper never end, until the test is over; time passes as fast as it can. */
  async function onSilentDrive(act: () => Promise<unknown>): Promise<{ after: number }> {
    const read = fs.promises.readFile.bind(fs.promises);
    const waiting: (() => void)[] = [];
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((target: string) =>
      target === file
        ? new Promise((resolve) => waiting.push(() => resolve(Buffer.alloc(0))))
        : read(target)) as typeof fs.promises.readFile);
    const realTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let after = 0;
      let over = false;
      void act().finally(() => (over = true));
      for (; !over; after += 100) {
        await new Promise((next) => realTimeout(next, 5));
        vi.advanceTimersByTime(100);
      }
      return { after };
    } finally {
      vi.useRealTimers();
      for (const end of waiting) end();
      await settled();
    }
  }

  it('said not to be saved and in the file after all, is the text saved, and not another program’s', async () => {
    fs.chmodSync(folder, 0o555);
    try {
      const { doc, insert } = await opened();
      const asked = answering('later');
      let land = () => {};
      const { open } = fs.promises;
      let [isFirst, isHeld] = [true, false];
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await open(...args);
        // Its folder takes no draft, so it is written in place.
        if (args[1] === 'r+' && isFirst)
          vi.spyOn(handle, 'sync').mockImplementation(
            () => ((isHeld = true), new Promise<void>((done) => (land = done))),
          );
        isFirst &&= args[1] !== 'r+';
        return handle;
      });
      await insert('Mine. ');
      const realTimeout = setTimeout;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const refused = expect(host.documents.save(doc)).rejects.toThrow('does not answer');
      while (!isHeld) await new Promise((next) => realTimeout(next, 1));
      await insert('More. ');
      vi.advanceTimersByTime(31_000);
      await refused;
      vi.useRealTimers();
      land();
      await vi.waitFor(async () => {
        expect(await host.documents.save(doc)).toBe(true);
        expect(onDisk()).toBe(`More. Mine. ${SAVED}`);
      }, 10_000);
      expect(asked).toEqual([]);
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  });

  for (const [what, isLonger] of [
    ['longer', true],
    ['shorter', false],
  ] as const)
    it(`said not to be saved, and saved again just as it reaches the file after all: the words stay, there and here, a ${what} text`, async () => {
      const messages: string[] = [];
      rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
      const { open } = fs.promises;
      for (const step of [50, 300]) {
        fs.writeFileSync(file, SAVED);
        fs.chmodSync(folder, 0o555);
        const { doc, insert, remove } = await opened();
        /** The drive is silent in the middle of a write, and slow from then on. */
        let answer = () => {};
        let isHeld = false;
        const slowly = async <T>(act: () => Promise<T>) => {
          await new Promise((resolve) => setTimeout(resolve, step));
          return act();
        };
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (args[1] !== 'r+' || isHeld) return handle;
          for (const name of ['write', 'truncate', 'sync', 'stat', 'readFile'] as const) {
            const act = handle[name].bind(handle) as (...args: unknown[]) => Promise<unknown>;
            vi.spyOn(handle, name).mockImplementation((async (...args: unknown[]) => {
              if (isHeld) return slowly(() => act(...args));
              isHeld = true;
              await new Promise<void>((resolve) => (answer = resolve));
              return act(...args);
            }) as never);
          }
          return handle;
        });
        if (isLonger) await insert('Mine. ');
        else await remove('Invented '.length);
        const typed = doc.getText();
        const realTimeout = setTimeout;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const uri = uriToDto(doc.uri);
        const refused = rpc.request(HostMethods.docSave, { uri });
        while (!isHeld) await new Promise((next) => realTimeout(next, 1));
        vi.advanceTimersByTime(31_000);
        expect(await refused).toBeUndefined();
        vi.useRealTimers();
        expect([onDisk(), doc.isDirty]).toEqual([SAVED, true]);
        answer();
        await vi.waitFor(() => expect(onDisk()).not.toBe(SAVED), { interval: 1, timeout: 10_000 });
        expect(await rpc.request(HostMethods.docSave, { uri })).toBe(true);
        // All that is still to come of it has come, and is noticed.
        await new Promise((resolve) => setTimeout(resolve, 6 * step));
        await host.documents.reloadIfChanged(doc);
        expect([onDisk(), doc.getText(), doc.isDirty]).toEqual([typed, typed, false]);
        expect(messages.splice(0)).toEqual([
          'main.tex was not saved: the drive it is on does not answer. Your text is still here. Save again once the drive is back.',
          'main.tex was saved after all: the drive took it late, and the file now has the text you tried to save. If another program changed the file in between, that change may be gone.',
        ]);
        fs.chmodSync(folder, 0o755);
        await rpc.request(HostMethods.docRevert, { uri });
        host.documents.release(doc);
        vi.restoreAllMocks();
      }
    }, 30_000);

  it('said not to be saved, given up, and in the file after all: looked at only once it is whole there, also when it is opened anew', async () => {
    const { open } = fs.promises;
    fs.chmodSync(folder, 0o555);
    try {
      for (const isOpenedAnew of [false, true]) {
        const first = await opened();
        let land = () => {};
        let goOn = () => {};
        let isHeld = false;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (args[1] !== 'r+' || isHeld) return handle;
          vi.spyOn(handle, 'write').mockImplementationOnce((async (all: Buffer) => {
            isHeld = true;
            await new Promise<void>((resolve) => (land = resolve));
            fs.writeSync(handle.fd, all, 0, all.length, 0);
            return { bytesWritten: all.length, buffer: all };
          }) as never);
          // Shorter than what was there, it is in the file with an end that is not its own.
          vi.spyOn(handle, 'truncate').mockImplementation(async (length) => {
            await new Promise<void>((resolve) => (goOn = resolve));
            fs.ftruncateSync(handle.fd, length);
          });
          return handle;
        });
        const before = first.doc.getText();
        await first.remove(3);
        const typed = first.doc.getText();
        const realTimeout = setTimeout;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const refused = expect(host.documents.save(first.doc)).rejects.toThrow('does not answer');
        while (!isHeld) await new Promise((next) => realTimeout(next, 1));
        vi.advanceTimersByTime(31_000);
        await refused;
        vi.useRealTimers();
        await host.documents.revert(first.doc);
        if (isOpenedAnew) host.documents.release(first.doc);
        const { doc } = isOpenedAnew ? await opened() : first;
        const shown: string[] = [];
        host.documents.onDidChange.event(({ document }) => shown.push(document.getText()));
        land();
        await vi.waitFor(() => expect(onDisk()).toBe(typed + before.slice(typed.length)), 10_000);
        await host.documents.reloadIfChanged(doc);
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect([doc.getText(), shown]).toEqual([before, []]);
        goOn();
        await vi.waitFor(
          () => expect([doc.getText(), doc.isDirty]).toEqual([typed, false]),
          10_000,
        );
        expect([onDisk(), shown]).toEqual([typed, [typed]]);
        vi.restoreAllMocks();
        host.documents.release(doc);
      }
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  }, 30_000);

  /**
   * A save in place that takes longer than it may: held at one step of the write (`at`), and
   * refused in words. `goOn`: the drive answers.
   */
  async function refusedAt(at: 'open' | 'write' | 'half', doc: TextDocumentImpl) {
    const { open } = fs.promises;
    let goOn = () => {};
    let isHeld = false;
    const held = () => ((isHeld = true), new Promise<void>((resolve) => (goOn = resolve)));
    const opens = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[1] !== 'r+' || isHeld) return handle;
      if (at === 'open') await held();
      vi.spyOn(handle, 'write').mockImplementationOnce((async (all: Buffer) => {
        const part = at === 'half' ? all.length >> 1 : all.length;
        if (at === 'write') await held();
        fs.writeSync(handle.fd, all, 0, part, 0);
        if (at === 'half') await held();
        return { bytesWritten: part, buffer: all };
      }) as never);
      return handle;
    });
    const realTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refused = expect(host.documents.save(doc)).rejects.toThrow('does not answer');
    while (!isHeld) await new Promise((next) => realTimeout(next, 1));
    vi.advanceTimersByTime(31_000);
    await refused;
    vi.useRealTimers();
    return { goOn: () => goOn(), opens, open };
  }
  const messagesTold = () => {
    const messages: string[] = [];
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
    return messages;
  };

  for (const [what, act] of [
    ['replaced by git or a sync client', () => fs.writeFileSync(file, 'Theirs.\n')],
    ['deleted', () => {}],
  ] as const)
    it(`said not to be saved, and ${what} before the drive takes it: it is said that the text is not in the file`, async () => {
      const messages = messagesTold();
      const { doc, insert } = await opened();
      await insert('Mine. ');
      fs.chmodSync(folder, 0o555);
      const { goOn } = await refusedAt('write', doc);
      fs.chmodSync(folder, 0o755);
      fs.rmSync(file);
      act();
      goOn();
      await vi.waitFor(() => expect(messages).toHaveLength(1), 10_000);
      expect(messages).toEqual([
        'Another program replaced or deleted main.tex while its drive did not answer, so the text you tried to save is not in it. Your text is still here, unsaved. Save again when you are ready.',
      ]);
      expect([doc.getText(), doc.isDirty]).toEqual([`Mine. ${SAVED}`, true]);
      const asked = answering('mine');
      expect(await host.documents.save(doc)).toBe(true);
      expect([onDisk(), asked.length]).toEqual([`Mine. ${SAVED}`, what === 'deleted' ? 0 : 1]);
    });

  it('said not to be saved, given up, and replaced before the drive takes it: nothing of the person’s is missing, so nothing is said', async () => {
    const messages = messagesTold();
    const { doc, insert } = await opened();
    await insert('Mine. ');
    fs.chmodSync(folder, 0o555);
    const { goOn } = await refusedAt('write', doc);
    fs.chmodSync(folder, 0o755);
    await host.documents.revert(doc);
    fs.rmSync(file);
    fs.writeFileSync(file, 'Theirs.\n');
    goOn();
    await vi.waitFor(() => expect(doc.getText()).toBe('Theirs.\n'), 10_000);
    expect([onDisk(), doc.isDirty, messages]).toEqual(['Theirs.\n', false, []]);
  });

  it('waited for a late save, and changed once by another program: that is asked about, not said to go on', async () => {
    fs.chmodSync(folder, 0o555);
    try {
      const { doc, insert } = await opened();
      await insert('Mine. ');
      const { goOn, opens, open } = await refusedAt('open', doc);
      const asked = answering('later');
      const saving = host.documents.save(doc);
      await settled();
      // It waits for longer than another program may keep changing the file.
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 7_000);
      opens.mockImplementation(async (...args) => {
        // Between the look at the file and the write.
        if (args[1] === 'r+' && onDisk() === SAVED) fs.writeFileSync(file, 'Theirs.\n');
        return open(...args);
      });
      goOn();
      expect(await saving).toBe(false);
      expect([asked.length, onDisk(), doc.isDirty]).toEqual([1, 'Theirs.\n', true]);
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  });

  it('given up while half of a late save is in the file: the half is not taken for the saved text', async () => {
    fs.chmodSync(folder, 0o555);
    try {
      const { doc, insert } = await opened();
      await insert('Mine. ');
      const { goOn } = await refusedAt('half', doc);
      expect(onDisk()).not.toBe(SAVED);
      await rpc.request(HostMethods.docRevert, { uri: uriToDto(doc.uri) });
      expect(doc.getText()).toBe(SAVED);
      await insert('More. ');
      const asked = answering('mine');
      const saving = host.documents.save(doc);
      goOn();
      expect(await saving).toBe(true);
      expect([onDisk(), doc.getText(), asked]).toEqual([`More. ${SAVED}`, `More. ${SAVED}`, []]);
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  });

  it('while a late save may still come to the file, nothing is saved that nobody asked for', async () => {
    fs.chmodSync(folder, 0o555);
    try {
      const { doc, insert } = await opened();
      await insert('Mine. ');
      const { goOn } = await refusedAt('half', doc);
      const half = onDisk();
      expect(half).not.toBe(SAVED);
      expect(await host.documents.save(doc, { unasked: true })).toBe(false);
      expect([onDisk(), doc.isDirty]).toEqual([half, true]);
      goOn();
      await vi.waitFor(async () => {
        expect(await host.documents.save(doc, { unasked: true })).toBe(true);
        expect([onDisk(), doc.isDirty]).toEqual([`Mine. ${SAVED}`, false]);
      }, 10_000);
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  });

  it('taken late by the drive, as the window closes: its host ends once the file is whole', async () => {
    fs.chmodSync(folder, 0o555);
    try {
      const { doc, remove } = await opened();
      await remove('Invented '.length);
      const { goOn } = await refusedAt('half', doc);
      let isOver = false;
      const finished = host.documents.finish().then(() => (isOver = true));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(isOver).toBe(false);
      goOn();
      await finished;
      expect(onDisk()).toBe(SAVED);
    } finally {
      fs.chmodSync(folder, 0o755);
    }
  });

  for (const kind of ['in a folder that takes no new file', 'with a second name'])
    it(`${kind}, written by another program between the last look and the write: never called saved with a part of its text`, async () => {
      const OLD = '@misc{one, title={Invented}}\n';
      const theirs = `${OLD}@misc{three, title={Theirs, a longer title}}\n@misc{four, title={Theirs too}}\n`;
      fs.writeFileSync(file, OLD);
      if (kind === 'with a second name') fs.linkSync(file, path.join(folder, 'second.bib'));
      else fs.chmodSync(folder, 0o555);
      try {
        const { doc, insert } = await opened();
        await insert('@misc{two, title={Mine}}\n');
        const mine = doc.getText();
        const { open } = fs.promises;
        let isFirst = true;
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (args[1] !== 'r+' || !isFirst) return handle;
          isFirst = false;
          const write = handle.write.bind(handle) as (...all: unknown[]) => Promise<never>;
          vi.spyOn(handle, 'write').mockImplementationOnce(((...all: unknown[]) => {
            fs.writeFileSync(file, theirs);
            return write(...all);
          }) as never);
          return handle;
        });
        const asked = answering('later', 'mine');
        expect(await host.documents.save(doc)).toBe(false);
        expect([doc.getText(), doc.isDirty, asked.length]).toEqual([mine, true, 1]);
        expect(await host.documents.save(doc)).toBe(true);
        expect([onDisk(), doc.isDirty, asked.length]).toEqual([mine, false, 2]);
      } finally {
        fs.chmodSync(folder, 0o755);
      }
    });

  it('in place, with another program writing at any one moment, heard of by nobody: no mix is called saved, but for what the size of the file cannot tell', async () => {
    const line = 'Invented words of a paper.\n';
    const old = line.repeat(20);
    const { documents } = host;
    documents.pause = async () => {};
    fs.writeFileSync(file, old);
    fs.chmodSync(folder, 0o555);
    const mixes: string[] = [];
    const unnoticed: string[] = [];
    let tried = 0;
    try {
      const { doc } = await opened();
      for (const [mineIs, mineHas] of [
        ['longer', 30],
        ['shorter', 10],
      ] as const)
        for (const [theirsIs, theirsHas] of [
          ['longer than both', 40],
          ['shorter than both', 5],
          ['as long as mine', mineHas],
        ] as const)
          for (let moment = 0, isOver = false; !isOver; moment++) {
            fs.writeFileSync(file, old);
            await documents.reloadIfChanged(doc);
            await documents.revert(doc);
            expect([doc.getText(), doc.isDirty]).toEqual([old, false]);
            const mine = `Mine. ${line.repeat(mineHas)}`;
            const theirs = `Them. ${line.repeat(theirsHas)}`;
            const edit = new WorkspaceEdit();
            edit.replace(doc.uri, new Range(new Position(0, 0), doc.positionAt(old.length)), mine);
            await documents.applyEdit(edit);
            let steps = 0;
            let at: string | undefined;
            const step = (name: string) => {
              if (steps++ !== moment) return;
              fs.writeFileSync(file, theirs);
              at = name;
            };
            const real = { ...fs.promises };
            const around = <T extends object>(from: T, names: readonly (keyof T & string)[]) => {
              for (const name of names) {
                const act = (from[name] as (...args: unknown[]) => Promise<unknown>).bind(from);
                vi.spyOn(from as Record<string, () => unknown>, name).mockImplementation((async (
                  ...args: unknown[]
                ) => {
                  step(`before ${name}`);
                  const result = await act(...args);
                  if (name === 'open' && args[1] === 'r+')
                    around(result as Record<string, unknown>, [
                      'write',
                      'read',
                      'truncate',
                      'sync',
                      'stat',
                      'close',
                    ]);
                  step(`after ${name}`);
                  return result;
                }) as never);
              }
            };
            around(fs.promises as unknown as Record<string, unknown>, [
              'stat',
              'readFile',
              'realpath',
              'access',
              'open',
            ]);
            let asked = answering();
            const isSaved = await documents.save(doc);
            Object.assign(fs.promises, real);
            vi.restoreAllMocks();
            isOver = at === undefined;
            if (isOver) break;
            tried++;
            const has = onDisk();
            const which = `mine ${mineIs}, theirs ${theirsIs}: ${at}`;
            if (!isSaved) {
              expect([doc.getText(), doc.isDirty, asked.length]).toEqual([mine, true, 1]);
              continue;
            }
            if (has !== mine && has !== theirs) mixes.push(which);
            if (has === mine) continue;
            // Written after mine, it is found by the next save.
            const more = new WorkspaceEdit();
            more.insert(doc.uri, new Position(0, 0), 'More. ');
            await documents.applyEdit(more);
            asked = answering();
            await documents.save(doc);
            if (asked.length === 0) unnoticed.push(which);
          }
    } finally {
      fs.chmodSync(folder, 0o755);
    }
    // Before the end of the old text is cut off a shorter one, the file is read (KF-D160): only
    // between that and the cut can theirs be cut to the length of mine. One as long as mine looks
    // like it; only reading the file again after each save would tell.
    const beforeCut = ['after read', 'before truncate'];
    const cut = ['longer than both', 'shorter than both'].flatMap((theirs) =>
      beforeCut.map((at) => `mine shorter, theirs ${theirs}: ${at}`),
    );
    const after = ['after write', 'before sync', 'after sync', 'before stat'];
    const asLong = [
      ...after.map((at) => `mine longer, theirs as long as mine: ${at}`),
      ...[...beforeCut, 'after truncate', ...after.slice(1)].map(
        (at) => `mine shorter, theirs as long as mine: ${at}`,
      ),
    ];
    expect(tried).toBeGreaterThan(100);
    expect(mixes).toEqual(cut);
    expect(unnoticed.sort()).toEqual([...cut, ...asLong].sort());
  }, 60_000);

  it('is saved behind a read that never ends, as nobody else changed it', async () => {
    const { doc, insert } = await opened();
    await insert('Mine. ');
    const { after } = await onSilentDrive(async () => {
      void host.documents.reloadIfChanged(doc);
      await new Promise((begun) => setImmediate(begun));
      void host.documents.reloadIfChanged(doc);
      expect(await host.documents.save(doc)).toBe(true);
    });
    expect(after).toBeLessThan(8_000);
    expect(onDisk()).toBe(`Mine. ${SAVED}`);
  });

  it('is not saved when it was changed and cannot be read, and that is said in plain words', async () => {
    const { doc, insert } = await opened();
    const messages: string[] = [];
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
    const asked = answering();
    await insert('Mine. ');
    fs.writeFileSync(file, 'Theirs.\n');
    const uri = uriToDto(doc.uri);
    let saved: unknown = 'not yet';
    const { after } = await onSilentDrive(async () => {
      void host.documents.reloadIfChanged(doc);
      saved = await rpc.request(HostMethods.docSave, { uri });
    });
    // Nothing more for the page to say.
    expect(saved).toBeUndefined();
    expect(after).toBeLessThan(12_000);
    expect(messages).toEqual([
      'main.tex was not saved: the drive it is on does not answer. Your text is still here. Save again once the drive is back.',
    ]);
    expect([doc.getText(), onDisk(), doc.isDirty]).toEqual([`Mine. ${SAVED}`, 'Theirs.\n', true]);
    expect(asked).toEqual([]);
  });
});

describe('a file that is not plain UTF-8: the host', () => {
  const ACCENTS = 'Un café, déjà vu.\n';
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  const bytes = () => fs.readFileSync(file);
  /** What the page and the person are told. */
  function told() {
    const messages: string[] = [];
    const locks: (string | undefined)[] = [];
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
    rpc.on(WorkbenchMethods.docReadOnly, (p: { why?: string }) => locks.push(p.why));
    return { messages, locks };
  }

  it('in Latin-1, nothing the app does changes a byte of it, and why is said once', async () => {
    fs.writeFileSync(file, latin1(ACCENTS));
    const { messages } = told();
    const { doc, insert } = await opened();
    const uri = uriToDto(doc.uri);
    // Saved with nothing changed, changed by the extension, saved again, given up.
    expect(await rpc.request(HostMethods.docSave, { uri })).toBe(true);
    const again: string[] = [];
    host.documents.onDidChange.event(() => again.push(doc.getText()));
    await insert('Mine. ');
    await insert('More. ');
    expect(await rpc.request(HostMethods.docSave, { uri })).toBe(true);
    await rpc.request(HostMethods.docRevert, { uri });
    expect(bytes()).toEqual(latin1(ACCENTS));
    expect([doc.getText(), doc.isDirty]).toEqual(['Un caf\uFFFD, d\uFFFDj\uFFFD vu.\n', false]);
    // A view that shows the change already is given the text again.
    expect(again).toEqual([doc.getText(), doc.getText()]);
    expect(messages).toEqual([
      'main.tex can only be read here. It is not saved as UTF-8, the form PalimTeX writes: its accented letters show as \uFFFD, and changing it here would damage them. To edit it, save it as UTF-8 in another editor first. If it has a line like \\usepackage[latin1]{inputenc}, write utf8 there instead of latin1.',
    ]);
    // Source is told as it opens, and says so itself.
    const attached = await rpc.request<DocAttachResult>(HostMethods.docAttach, { uri });
    expect(attached.whyReadOnly).toBe(messages[0]);
  });

  it('in Latin-1 and deleted, is put back by the person’s save as it was', async () => {
    fs.writeFileSync(file, latin1(ACCENTS));
    const { doc } = await opened();
    fs.rmSync(file);
    expect(await host.documents.save(doc)).toBe(true);
    expect(bytes()).toEqual(latin1(ACCENTS));
    expect([doc.isDirty, doc.whyReadOnly === undefined]).toEqual([false, false]);
  });

  /** Words on their way as a text came in whose letters cannot be read here. */
  async function typedAsItCame() {
    fs.writeFileSync(file, latin1(ACCENTS));
    const { messages } = told();
    const asked = answering('mine', 'mine', 'mine');
    const document = await opened();
    await document.type('Mine. ');
    const mine = 'Mine. Un caf\uFFFD, d\uFFFDj\uFFFD vu.\n';
    const { doc } = document;
    /** Saved by the person: not written, the words stay, and it is said how to go on. */
    const isRefused = async (there: Buffer) => {
      expect(await rpc.request(HostMethods.docSave, { uri: uriToDto(doc.uri) })).toBe(undefined);
      expect([bytes(), doc.getText(), doc.isDirty]).toEqual([there, mine, true]);
      expect([messages.splice(0), asked]).toEqual([
        [
          'main.tex was not saved: another program has saved it with letters that are not UTF-8, so its accented letters show as \uFFFD here, and saving this text would damage them. What you typed is still here. Copy it, close the file without saving, and put it in again once the file is saved as UTF-8.',
        ],
        [],
      ]);
    };
    return { ...document, isRefused };
  }

  it('in Latin-1, with words typed as it came in: \uFFFD is never written over its letters, then or once it is UTF-8', async () => {
    const { doc, isRefused } = await typedAsItCame();
    await isRefused(latin1(ACCENTS));
    fs.writeFileSync(file, ACCENTS);
    await isRefused(Buffer.from(ACCENTS));
    // Closed without saving, it is the file's text, and can be changed.
    await rpc.request(HostMethods.docRevert, { uri: uriToDto(doc.uri) });
    expect([doc.getText(), doc.isDirty, doc.whyReadOnly]).toEqual([ACCENTS, false, undefined]);
  });

  it('in Latin-1 and deleted, with words typed as it came in: put back as it was, and the words stay', async () => {
    const { isRefused } = await typedAsItCame();
    fs.rmSync(file);
    await isRefused(latin1(ACCENTS));
  });

  it('in Latin-1, changed to other letters that read the same: noticed, and not written over', async () => {
    fs.writeFileSync(file, latin1(ACCENTS));
    const { doc } = await opened();
    const other = latin1(ACCENTS.replaceAll('é', 'è'));
    fs.writeFileSync(file, other);
    await host.documents.reloadIfChanged(doc);
    expect(doc.file.bytes).toEqual(other);
    await host.documents.save(doc);
    expect(bytes()).toEqual(other);
  });

  it('can be changed once another program has saved it as UTF-8, and no more after Latin-1', async () => {
    fs.writeFileSync(file, latin1(ACCENTS));
    const { locks } = told();
    const { doc, insert } = await opened();
    fs.writeFileSync(file, ACCENTS);
    await host.documents.reloadIfChanged(doc);
    expect(doc.getText()).toBe(ACCENTS);
    await insert('Mine. ');
    expect(await host.documents.save(doc)).toBe(true);
    expect(bytes()).toEqual(Buffer.from(`Mine. ${ACCENTS}`));
    fs.writeFileSync(file, latin1(ACCENTS));
    await host.documents.reloadIfChanged(doc);
    await settled();
    expect(locks).toEqual([undefined, expect.stringContaining('can only be read here')]);
  });

  it('saved as Latin-1 by another program under unsaved text: refused in words, and nothing is lost', async () => {
    const { messages } = told();
    const { doc, insert } = await opened();
    const asked = answering('mine');
    await insert('Mine. ');
    fs.writeFileSync(file, latin1(ACCENTS));
    const saved = await rpc.request(HostMethods.docSave, { uri: uriToDto(doc.uri) });
    expect([saved, asked]).toEqual([undefined, []]);
    expect(bytes()).toEqual(latin1(ACCENTS));
    expect([doc.getText(), doc.isDirty]).toEqual([`Mine. ${SAVED}`, true]);
    expect(messages).toEqual([
      'main.tex was not saved: another program has saved it with letters that are not UTF-8, and saving your text over it would damage them. Your text is still here. Save the file as UTF-8 in the other program, then save again here.',
    ]);
    // That file gone, nothing is left to damage.
    fs.rmSync(file);
    expect(await host.documents.save(doc)).toBe(true);
    expect(onDisk()).toBe(`Mine. ${SAVED}`);
  });

  it('with a byte-order mark: it is no part of the text, and stays first in the file', async () => {
    const MARK = '\uFEFF';
    fs.writeFileSync(file, `${MARK}${ACCENTS}`);
    const { doc, type } = await opened();
    expect(doc.getText()).toBe(ACCENTS);
    await type('Typed at the very start. ');
    await host.documents.save(doc);
    expect(bytes().toString()).toBe(`${MARK}Typed at the very start. ${ACCENTS}`);
    // Taken out by another program, it stays out, with nothing to ask.
    const asked = answering();
    fs.writeFileSync(file, bytes().subarray(3));
    await type('More. ');
    await host.documents.save(doc);
    expect(bytes().toString()).toBe(`More. Typed at the very start. ${ACCENTS}`);
    expect(asked).toEqual([]);
  });

  it('with a byte-order mark, a section is found where it is in text not saved yet', async () => {
    const text = `${ACCENTS}\\section{One}\n`;
    fs.writeFileSync(file, `\uFEFF${text}`);
    const { insert } = await opened();
    await insert('Mine. ');
    const place = { file: 'main.tex', from: text.indexOf('\\section'), to: text.length };
    const paper = { documents: [{ contents: [place], figures: [] }] } as unknown as PaperDto;
    const reader = { folder, files: { text: () => onDisk() } } as unknown as PaperReader;
    withUnsaved(paper, reader, host.documents);
    expect(place.from).toBe('Mine. '.length + text.indexOf('\\section'));
  });

  it('in UTF-16 it is no text file, as before', async () => {
    fs.writeFileSync(file, Buffer.from(ACCENTS, 'utf16le'));
    await expect(host.documents.open(Uri.file(file))).rejects.toThrow('is not a text file');
  });

  it('in Source it takes no typing, by whatever command, and still follows its file', () => {
    const start = EditorState.create({ doc: ACCENTS, extensions: [collab(), onlyRead('Why.')] });
    expect(start.readOnly).toBe(true);
    const typed = start.update({ changes: { from: 0, insert: 'x' } }).state;
    expect(typed.doc.toString()).toBe(ACCENTS);
    const changes = ChangeSet.of({ from: 0, insert: 'Theirs. ' }, ACCENTS.length);
    const followed = receiveUpdates(start, [{ clientID: 'disk', changes }]).state;
    expect(followed.doc.toString()).toBe(`Theirs. ${ACCENTS}`);
  });
});

describe('the text not chosen is kept: the host', () => {
  const elsewhere: string[] = [];
  afterEach(() => {
    for (const dir of elsewhere.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const paper = '\\documentclass{article}\n\\begin{document}\nInvented words.\n\\end{document}\n';
  const mine = `Mine. ${paper}`;
  const theirs = `% Theirs\n${paper}`;

  /** A paper with main.tex as `text`, changed here and by another program. */
  async function twoTexts(...answers: WhoseText[]) {
    fs.writeFileSync(file, paper);
    initProject(folder, { rootTex: 'main.tex' });
    const document = await opened();
    await document.insert('Mine. ');
    fs.writeFileSync(file, theirs);
    const asked: { kept: boolean }[] = [];
    rpc.handle(WorkbenchMethods.docWhoseText, (p: { kept: boolean }) => {
      asked.push(p);
      return answers.shift() ?? 'later';
    });
    return { ...document, asked };
  }
  const versions = () =>
    listCheckpoints(folder, { rootTex: 'main.tex' }).map(({ checkpointId, name }) => {
      const { snapshotId } = resolveTextVersion(folder, 'main.tex', checkpointId);
      return { name, text: readSnapshotSource(folder, snapshotId, 'main.tex') };
    });

  it('the other program’s, before mine is written over it', async () => {
    const { doc, asked } = await twoTexts('later', 'mine');
    expect(await host.documents.save(doc)).toBe(false);
    expect(versions()).toEqual([]);
    expect(await host.documents.save(doc)).toBe(true);
    expect(onDisk()).toBe(mine);
    expect(asked.map(({ kept }) => kept)).toEqual([true, true]);
    const name = expect.stringMatching(
      /^main\.tex as another program wrote it, \d{4}-\d\d-\d\d \d\d:\d\d$/,
    ) as string;
    expect(versions()).toEqual([{ name, text: theirs }]);
  });

  it('mine, before the file’s is taken, also what the undo no longer has', async () => {
    const { doc } = await twoTexts('theirs');
    expect(await host.documents.save(doc)).toBe(true);
    expect([doc.getText(), onDisk()]).toEqual([theirs, theirs]);
    const name = expect.stringMatching(/^main\.tex as typed here, not saved, /) as string;
    expect(versions()).toEqual([{ name, text: mine }]);
  });

  /** Why a text cannot be kept, and how that is over again. */
  const CANNOT_KEEP: Record<string, () => () => void> = {
    'nothing can be stored': () => {
      const store = path.join(folder, 'palimtex', 'snapshots');
      fs.rmSync(store, { recursive: true, force: true });
      fs.writeFileSync(store, 'in the way');
      return () => fs.rmSync(store);
    },
    'palimtex/ is read-only': () => {
      const all = execFileSync('find', [path.join(folder, 'palimtex')], { encoding: 'utf8' });
      for (const each of all.trim().split('\n')) fs.chmodSync(each, 0o555);
      return () => void execFileSync('chmod', ['-R', 'u+w', path.join(folder, 'palimtex')]);
    },
  };
  for (const [why, prevent] of Object.entries(CANNOT_KEEP)) {
    it(`or, as ${why}, the person is asked again and told that it is not, and that is what happens`, async () => {
      const messages: string[] = [];
      rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
      const { doc, asked } = await twoTexts('mine', 'later', 'theirs', 'theirs', 'mine', 'mine');
      const over = prevent();
      try {
        expect(await host.documents.save(doc)).toBe(false);
        expect(asked.splice(0).map(({ kept }) => kept)).toEqual([true, false]);
        expect([doc.getText(), onDisk(), doc.isDirty]).toEqual([mine, theirs, true]);
        expect(await host.documents.save(doc)).toBe(true);
        expect(asked.splice(0).map(({ kept }) => kept)).toEqual([true, false]);
        expect([doc.getText(), onDisk(), doc.isDirty]).toEqual([theirs, theirs, false]);
        const { insert } = await opened();
        await insert('Mine. ');
        fs.writeFileSync(file, paper);
        expect(await host.documents.save(doc)).toBe(true);
        expect(asked.splice(0).map(({ kept }) => kept)).toEqual([true, false]);
        expect([onDisk(), doc.isDirty]).toEqual([`Mine. ${theirs}`, false]);
      } finally {
        over();
      }
      expect([messages, versions()]).toEqual([[], []]);
    });
  }

  for (const lock of ['events.lock', 'snapshots.lock'])
    it(`the same, in seconds, while another process holds the paper’s ${lock}`, async () => {
      const { doc, asked } = await twoTexts('mine', 'mine');
      const file = path.join(folder, 'palimtex', 'state', lock);
      const at = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at }));
      const start = performance.now();
      expect(await host.documents.save(doc)).toBe(true);
      expect(performance.now() - start).toBeLessThan(10_000);
      expect([asked.map(({ kept }) => kept), onDisk()]).toEqual([[true, false], mine]);
      fs.rmSync(file);
      expect(versions()).toEqual([]);
    }, 60_000);

  /** Everything asked about this file never comes. */
  function silent(relPath: string) {
    const never = path.join(folder, ...relPath.split('/'));
    for (const name of ['stat', 'open', 'readFile'] as const) {
      const real = fs.promises[name].bind(fs.promises) as (...args: unknown[]) => unknown;
      vi.spyOn(fs.promises, name).mockImplementation(((target: string, ...more: unknown[]) =>
        path.basename(String(target)) === path.basename(never)
          ? new Promise(() => {})
          : real(target, ...more)) as never);
    }
  }
  it('a figure whose size and date never come holds up neither the question nor keeping the text', async () => {
    fs.writeFileSync(path.join(folder, 'plot.png'), 'not looked at');
    const { doc, asked } = await twoTexts('mine');
    const withFigure = paper.replace('Invented words.', '\\includegraphics{plot.png}\n$&');
    fs.writeFileSync(file, withFigure);
    silent('plot.png');
    const start = performance.now();
    expect(await Promise.all([host.documents.save(doc), host.documents.save(doc)])).toEqual([
      true,
      true,
    ]);
    expect(performance.now() - start).toBeLessThan(2_500);
    expect([asked.map(({ kept }) => kept), onDisk()]).toEqual([[true], mine]);
    expect(versions().map(({ text }) => text)).toEqual([withFigure]);
  });

  it('references whose size and date never come: asked at once, and again within seconds as the text cannot be kept', async () => {
    fs.writeFileSync(path.join(folder, 'refs.bib'), '');
    const { doc, asked } = await twoTexts('mine', 'mine');
    fs.writeFileSync(
      file,
      theirs.replace('\\end{document}', '\\bibliography{refs}\n\\end{document}'),
    );
    silent('refs.bib');
    const start = performance.now();
    const saves = [host.documents.save(doc), host.documents.save(doc)];
    await vi.waitFor(() => expect(asked).toHaveLength(1), 10_000);
    expect(performance.now() - start).toBeLessThan(2_500);
    expect(await Promise.all(saves)).toEqual([true, true]);
    expect(performance.now() - start).toBeLessThan(8_000);
    expect([asked.map(({ kept }) => kept), onDisk(), versions()]).toEqual([
      [true, false],
      mine,
      [],
    ]);
  }, 60_000);

  it('a chapter whose size and date never come: asked within seconds, told that it is not kept, and each button works', async () => {
    fs.writeFileSync(path.join(folder, 'chapter.tex'), 'Invented too.\n');
    const { doc, asked, insert } = await twoTexts('later', 'mine', 'theirs');
    fs.writeFileSync(file, `\\input{chapter}\n${theirs}`);
    silent('chapter.tex');
    const start = performance.now();
    expect(await host.documents.save(doc)).toBe(false);
    expect(performance.now() - start).toBeLessThan(6_000);
    expect(await host.documents.save(doc)).toBe(true);
    expect(onDisk()).toBe(mine);
    await insert('More. ');
    fs.writeFileSync(file, `\\input{chapter}\n${theirs}`);
    expect(await host.documents.save(doc)).toBe(true);
    expect(doc.getText()).toBe(`\\input{chapter}\n${theirs}`);
    expect(asked.map(({ kept }) => kept)).toEqual([false, false, false]);
  }, 60_000);

  /** The window is on this folder instead. */
  function windowOn(dir: string) {
    host.dispose();
    const [hostEnd, pageEnd] = memoryTransportPair();
    host = windowHost(dir, hostEnd);
    rpc = new RpcEndpoint(pageEnd);
  }
  /** The names under Compare with, whichever document the left side has there. */
  const listed = async (dir: string) => {
    const read = await rpc.request<PaperDto>(HostMethods.readPaper, { root: dir });
    return read.documents.flatMap(({ versions: them }) => them.map(({ name }) => name));
  };
  for (const [what, make] of Object.entries<() => { window: string; at: string; kept: boolean }>({
    'in a window on a folder inside the project that is set up': () => {
      initProject(folder, { rootTex: 'src/main.tex' });
      return { window: 'src', at: 'src/main.tex', kept: false };
    },
    'in a project inside another one that has the same document': () => {
      initProject(folder, { rootTex: 'src/main.tex' });
      initProject(path.join(folder, 'src'), { rootTex: 'main.tex' });
      return { window: 'src', at: 'src/main.tex', kept: true };
    },
    'of another paper beside the one in the window': () => {
      initProject(path.join(folder, 'src'), { rootTex: 'main.tex' });
      fs.mkdirSync(path.join(folder, 'other'));
      return { window: 'other', at: 'src/main.tex', kept: false };
    },
    'of the second of two papers in the window, which its left side leaves out': () => {
      fs.cpSync(path.join(folder, 'src'), path.join(folder, 'another'), { recursive: true });
      initProject(path.join(folder, 'another'), { rootTex: 'main.tex' });
      initProject(path.join(folder, 'src'), { rootTex: 'main.tex' });
      return { window: '', at: 'src/main.tex', kept: false };
    },
    'of the first of them': () => {
      fs.cpSync(path.join(folder, 'src'), path.join(folder, 'another'), { recursive: true });
      initProject(path.join(folder, 'another'), { rootTex: 'main.tex' });
      initProject(path.join(folder, 'src'), { rootTex: 'main.tex' });
      return { window: '', at: 'another/main.tex', kept: true };
    },
  }))
    it(`a file ${what}: listed under Compare with exactly when the question says so, and stored nowhere else`, async () => {
      fs.rmSync(file);
      fs.mkdirSync(path.join(folder, 'src'));
      fs.writeFileSync(path.join(folder, 'src', 'main.tex'), paper);
      const { window, at, kept } = make();
      const dir = path.join(folder, window);
      windowOn(dir);
      file = path.join(folder, at);
      const { doc, insert } = await opened();
      const asked: boolean[] = [];
      rpc.handle(WorkbenchMethods.docWhoseText, (p: { kept: boolean }): WhoseText => {
        asked.push(p.kept);
        return 'mine';
      });
      await insert('Mine. ');
      fs.writeFileSync(file, theirs);
      expect(await host.documents.save(doc)).toBe(true);
      expect([onDisk(), asked]).toEqual([mine, [kept]]);
      expect(await listed(dir)).toEqual(
        kept ? [expect.stringContaining('main.tex as another program wrote it')] : [],
      );
      const everywhere = ['', 'src', 'other', 'another'].flatMap((each) => {
        const project = path.join(folder, each);
        return fs.existsSync(path.join(project, 'palimtex')) ? listCheckpoints(project) : [];
      });
      expect(everywhere).toHaveLength(kept ? 1 : 0);
    });

  it('of a file named with emoji only, whose name is not cut within one', async () => {
    file = path.join(folder, `a${'\u{1F600}'.repeat(61)}.tex`);
    fs.writeFileSync(file, paper);
    const rootTex = path.basename(file);
    initProject(folder, { rootTex });
    const { doc, insert } = await opened();
    answering('mine');
    await insert('Mine. ');
    fs.writeFileSync(file, theirs);
    expect(await host.documents.save(doc)).toBe(true);
    const [{ name } = { name: '' }] = listCheckpoints(folder, { rootTex });
    expect(name).toMatch(/^a\u{1F600}+\u2026\u{1F600}+\.tex as another program wrote it, /u);
    expect(name).not.toMatch(/\p{Surrogate}/u);
  });

  it('also of a file with a very long name', async () => {
    file = path.join(folder, `${'long name '.repeat(17)}.tex`);
    fs.writeFileSync(file, paper);
    const rootTex = path.basename(file);
    expect(rootTex).toHaveLength(174);
    initProject(folder, { rootTex });
    const { doc, insert } = await opened();
    const asked = answering('mine');
    await insert('Mine. ');
    fs.writeFileSync(file, theirs);
    expect(await host.documents.save(doc)).toBe(true);
    expect([onDisk(), asked.length]).toEqual([mine, 1]);
    const [kept] = listCheckpoints(folder, { rootTex });
    expect(kept!.name).toMatch(
      /^long name long name .*…name long name \.tex as another program wrote it, \d{4}-/,
    );
  });

  for (const [what, make] of Object.entries({
    'a note': () => path.join(folder, 'notes.md'),
    'a .tex file in no document': () => path.join(folder, 'old.tex'),
    'references behind a link out of the paper': () => {
      const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-saving-shared-'));
      elsewhere.push(shared);
      fs.writeFileSync(path.join(shared, 'refs.bib'), '');
      const link = path.join(folder, 'refs.bib');
      fs.symlinkSync(path.join(shared, 'refs.bib'), link);
      return link;
    },
  })) {
    it(`not of ${what}, as nobody would find it: the question says so, and nothing is stored`, async () => {
      fs.writeFileSync(
        file,
        paper.replace('\\end{document}', '\\bibliography{refs}\n\\end{document}'),
      );
      initProject(folder, { rootTex: 'main.tex' });
      file = make();
      fs.writeFileSync(file, 'First.\n');
      const { doc, insert } = await opened();
      const kept: boolean[] = [];
      rpc.handle(WorkbenchMethods.docWhoseText, (p: { kept: boolean }): WhoseText => {
        kept.push(p.kept);
        return 'mine';
      });
      await insert('Mine. ');
      fs.writeFileSync(file, 'Theirs.\n');
      expect(await host.documents.save(doc)).toBe(true);
      expect([onDisk(), kept, listCheckpoints(folder)]).toEqual(['Mine. First.\n', [false], []]);
    });
  }

  const { renameSync } = fsModule;
  /** Each act comes between the app's last look at the file and a move of a new one over it. */
  function asItMoves(...acts: (() => void)[]) {
    const moves = vi.spyOn(fsModule, 'renameSync');
    moves.mockImplementation((from, to) => {
      if (path.basename(String(from)).startsWith(SAVE_DRAFT_PREFIX)) acts.shift()?.();
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    return () => {
      moves.mockRestore();
      syncBuiltinESMExports();
    };
  }
  const second = `% Theirs, again\n${paper}`;
  /** A new file takes its place, `ms` before the app's own does: long, when the computer is busy. */
  const putInPlace = (text: string, ms: number) => {
    fs.writeFileSync(path.join(folder, 'theirs.new'), text);
    renameSync(path.join(folder, 'theirs.new'), file);
    for (const until = performance.now() + ms; performance.now() < until;);
  };
  const LOST =
    'Another program changed main.tex at the very moment it was saved here. What it wrote is not in the file';
  for (const [what, isSetUp, acts, has, message, names] of [
    [
      'cannot be read, not kept',
      true,
      [() => fs.writeFileSync(file, theirs), () => putInPlace(second, 1)],
      theirs,
      `${LOST} any more.`,
      [],
    ],
    ...[1, 30].map(
      (ms) =>
        [
          `can be read in part, kept in part (${ms} ms before the app's own move)`,
          true,
          [
            () => fs.writeFileSync(file, theirs),
            () => fs.writeFileSync(file, second),
            () => putInPlace(paper, ms),
          ],
          second,
          `${LOST} any more, and only a part of that is kept: as an earlier version of the paper, listed under Compare with.`,
          [theirs],
        ] as const,
    ),
    [
      'can be read, kept',
      true,
      [() => fs.writeFileSync(file, theirs), () => fs.writeFileSync(file, second)],
      second,
      `${LOST}, but is kept as an earlier version of the paper, listed under Compare with.`,
      [theirs],
    ],
    [
      'is in a folder that is not set up, not kept',
      false,
      [() => fs.writeFileSync(file, theirs), () => fs.writeFileSync(file, second)],
      second,
      `${LOST} any more.`,
      [],
    ],
  ] as const) {
    it(`what came in the very moment of a save and is in no file ${what}, and the person is told`, async () => {
      if (process.platform !== 'darwin') return;
      fs.writeFileSync(file, paper);
      if (isSetUp) initProject(folder, { rootTex: 'main.tex' });
      const messages: string[] = [];
      rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
      const { doc, insert } = await opened();
      answering('later');
      await insert('Mine. ');
      const over = asItMoves(...acts);
      try {
        expect(await host.documents.save(doc)).toBe(false);
      } finally {
        over();
      }
      expect([onDisk(), doc.getText(), doc.isDirty]).toEqual([has, mine, true]);
      expect(messages).toEqual([message]);
      expect(isSetUp ? versions().map(({ text }) => text) : []).toEqual(names);
    });
  }

  it('what came in the very moment of a save, twice, and is in no file: both are kept, and it is told once', async () => {
    fs.writeFileSync(file, paper);
    initProject(folder, { rootTex: 'main.tex' });
    const messages: string[] = [];
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
    const { doc, insert } = await opened();
    answering('later');
    await insert('Mine. ');
    const over = asItMoves(
      () => fs.writeFileSync(file, theirs),
      () => fs.writeFileSync(file, second),
    );
    const third = `% Theirs, a third time\n${paper}`;
    const { writeFile } = fs.promises;
    let drafts = 0;
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      await writeFile(...args);
      if (isDraft(String(args[0])) && ++drafts === 3) fs.writeFileSync(file, third);
    });
    try {
      expect(await host.documents.save(doc)).toBe(false);
    } finally {
      over();
    }
    expect([onDisk(), doc.getText()]).toEqual([third, mine]);
    expect(messages).toEqual([
      `${LOST}, but is kept as an earlier version of the paper, listed under Compare with.`,
    ]);
    expect(
      versions()
        .map(({ text }) => text)
        .sort(),
    ).toEqual([theirs, second].sort());
  });

  it('not where PalimTeX is not set up: the question says so, and nothing is made there', async () => {
    const { doc, insert } = await opened();
    await insert('Mine. ');
    fs.writeFileSync(file, 'Theirs.\n');
    const kept: boolean[] = [];
    rpc.handle(WorkbenchMethods.docWhoseText, (p: { kept: boolean }): WhoseText => {
      kept.push(p.kept);
      return 'mine';
    });
    expect(await host.documents.save(doc)).toBe(true);
    expect(kept).toEqual([false]);
    expect(fs.existsSync(path.join(folder, 'palimtex'))).toBe(false);
  });
});

describe('a file that is somewhere else, or gone: the host', () => {
  /** main.tex is a link into a folder of its own. */
  async function linked() {
    const shared = path.join(folder, 'shared');
    const real = path.join(shared, 'real.tex');
    fs.mkdirSync(shared);
    fs.renameSync(file, real);
    fs.symlinkSync(path.join('shared', 'real.tex'), file);
    return { shared, real, link: () => fs.readlinkSync(file) };
  }

  it('behind a link whose file is missing, it is made where the link leads', async () => {
    const { real, link } = await linked();
    const { doc, insert } = await opened();
    await insert('Mine. ');
    fs.rmSync(real);
    expect(await host.documents.save(doc)).toBe(true);
    expect(link()).toBe(path.join('shared', 'real.tex'));
    expect(fs.readFileSync(real, 'utf8')).toBe(`Mine. ${SAVED}`);
  });

  it('behind a link whose folder is missing, as of a drive taken out: not saved, and said so', async () => {
    const { shared, real, link } = await linked();
    const messages: string[] = [];
    rpc.handle(WorkbenchMethods.showMessage, (p: MessageParams) => void messages.push(p.message));
    const { doc, insert } = await opened();
    await insert('Mine. ');
    fs.renameSync(shared, `${shared}-away`);
    const uri = uriToDto(doc.uri);
    expect(await rpc.request(HostMethods.docSave, { uri })).toBeUndefined();
    expect([link(), doc.isDirty]).toEqual([path.join('shared', 'real.tex'), true]);
    expect(messages).toEqual([
      expect.stringMatching(
        /^main\.tex was not saved: the folder it belongs in is not there now \(.*shared\)\. Your text is still here\. Save again once the folder is back\.$/,
      ),
    ]);
    fs.renameSync(`${shared}-away`, shared);
    expect(await rpc.request(HostMethods.docSave, { uri })).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe(`Mine. ${SAVED}`);
  });

  it('opened, the drafts a crash left beside it are cleared, also where a link leads', async () => {
    const { lstat } = fs.promises;
    vi.spyOn(fs.promises, 'lstat').mockImplementation((async (target: string) => {
      const stat = await lstat(target);
      stat.ctimeMs -= 3_600_000;
      return stat;
    }) as typeof lstat);
    const leave = (dir: string) => {
      const draft = path.join(dir, `${SAVE_DRAFT_PREFIX}1.tmp`);
      fs.writeFileSync(draft, 'Half a te');
      return () => vi.waitFor(() => expect(fs.existsSync(draft)).toBe(false), 10_000);
    };
    const isCleared = leave(folder);
    const { doc } = await opened();
    await isCleared();
    host.documents.release(doc);
    const { shared } = await linked();
    const isClearedThere = leave(shared);
    await opened();
    await isClearedThere();
  });

  it('behind a link, another program’s change is noticed though it is in another folder', async () => {
    const { real } = await linked();
    const doc = await host.documents.open(Uri.file(file));
    host.documents.retain(doc);
    // Past the looks that come with opening it.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    fs.writeFileSync(real, 'Theirs.\n');
    await vi.waitFor(() => expect(doc.getText()).toBe('Theirs.\n'), 10_000);
  });

  it('deleted, it is shown as unsaved until it is saved or back, and closes once given up', async () => {
    const { doc } = await opened();
    const said: boolean[] = [];
    rpc.on(WorkbenchMethods.docDirty, (p: { dirty: boolean }) => said.push(p.dirty));
    fs.rmSync(file);
    await host.documents.reloadIfChanged(doc);
    expect([doc.getText(), doc.isDirty]).toEqual([SAVED, true]);
    fs.writeFileSync(file, 'Back, and another.\n');
    await host.documents.reloadIfChanged(doc);
    expect([doc.getText(), doc.isDirty]).toEqual(['Back, and another.\n', false]);
    fs.rmSync(file);
    await host.documents.reloadIfChanged(doc);
    expect(await host.documents.save(doc)).toBe(true);
    expect([onDisk(), doc.isDirty]).toEqual(['Back, and another.\n', false]);
    fs.rmSync(file);
    await host.documents.reloadIfChanged(doc);
    host.documents.release(doc);
    expect(host.documents.get(doc.uri)).toBeUndefined();
    await settled();
    const changes = said.filter((dirty, i) => dirty !== said[i - 1]);
    expect(changes).toEqual([true, false, true, false, true]);
  });

  // The orders 4403 and 5030 the random test found: a half was taken for the paper.
  for (const [how, half] of [
    ['emptied', ''],
    ['half written', 'Inv'],
  ] as const) {
    it(`${how} by another program and then deleted, giving up the changes gives the last whole text`, async () => {
      const { doc, insert } = await opened();
      await insert('Mine. ');
      fs.writeFileSync(file, half);
      await host.documents.reloadIfChanged(doc);
      fs.rmSync(file);
      await rpc.request(HostMethods.docRevert, { uri: uriToDto(doc.uri) });
      expect([doc.getText(), doc.isDirty]).toEqual([SAVED, true]);
      expect(await host.documents.save(doc)).toBe(true);
      expect([onDisk(), doc.isDirty]).toEqual([SAVED, false]);
    });

    it(`${how} by another program on a drive that falls silent, giving up the changes does too`, async () => {
      const { doc, insert } = await opened();
      await insert('Mine. ');
      fs.writeFileSync(file, half);
      await host.documents.reloadIfChanged(doc);
      const reads = vi.spyOn(fs.promises, 'readFile').mockRejectedValue(new Error('Not now'));
      await rpc.request(HostMethods.docRevert, { uri: uriToDto(doc.uri) });
      expect(doc.getText()).toBe(SAVED);
      // Whole again, it is the file's text that is shown.
      reads.mockRestore();
      fs.writeFileSync(file, 'Whole again.\n');
      await host.documents.reloadIfChanged(doc);
      expect([doc.getText(), doc.isDirty]).toEqual(['Whole again.\n', false]);
    });
  }

  it('typed to what another program wrote, that is the last whole text: given up once the file is gone, it is there', async () => {
    const { doc, insert } = await opened();
    await insert('Mine. ');
    fs.writeFileSync(file, `More. Mine. ${SAVED}`);
    await host.documents.reloadIfChanged(doc);
    await insert('More. ');
    expect(doc.isDirty).toBe(false);
    await insert('And more. ');
    fs.rmSync(file);
    await rpc.request(HostMethods.docRevert, { uri: uriToDto(doc.uri) });
    expect(doc.getText()).toBe(`More. Mine. ${SAVED}`);
  });

  it('replaced in two steps by another program, it is not unsaved in between', async () => {
    const { doc } = await opened();
    const said: boolean[] = [];
    rpc.on(WorkbenchMethods.docDirty, (p: { dirty: boolean }) => said.push(p.dirty));
    fs.rmSync(file);
    const reload = host.documents.reloadIfChanged(doc);
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.writeFileSync(file, SAVED);
    await reload;
    expect(said).toEqual([]);
  });

  it('that grows all the time, as a log does, opens with what is there', async () => {
    const growing = setInterval(() => fs.appendFileSync(file, 'More.\n'), 20);
    try {
      const { doc } = await opened();
      expect(doc.getText()).toMatch(/^Invented words\.\n(More\.\n)+$/);
    } finally {
      clearInterval(growing);
    }
  });

  it('beside three that do not answer, is saved at once', async () => {
    const silent = ['one', 'two', 'three'].map((name) => path.join(folder, `${name}.tex`));
    for (const other of silent) fs.writeFileSync(other, SAVED);
    const { doc, insert } = await opened();
    const others = await Promise.all(silent.map((other) => host.documents.open(Uri.file(other))));
    for (const other of others) host.documents['unwatch'](other);
    // Read, a pipe nobody writes to answers never.
    for (const other of silent) {
      fs.rmSync(other);
      execFileSync('mkfifo', [other]);
    }
    try {
      for (const other of others) void host.documents.reloadIfChanged(other);
      await settled();
      await insert('Mine. ');
      const start = performance.now();
      expect(await host.documents.save(doc)).toBe(true);
      expect(performance.now() - start).toBeLessThan(2000);
      expect(onDisk()).toBe(`Mine. ${SAVED}`);
    } finally {
      for (const other of silent) fs.closeSync(fs.openSync(other, 'r+'));
    }
  });
});

describe('KF-D203 after “Don’t Save” nothing more is written: the host', () => {
  /** The question is on screen, or the window stays open after it. */
  const asked = (isAsked: boolean) => {
    rpc.notify(HostMethods.docAskedToSave, { asked: isAsked });
    return settled();
  };
  /** The window is closed: over once its host has nothing left to write. */
  const closed = () => host.documents.finish();
  const byItself = (doc: TextDocumentImpl) =>
    rpc.request<boolean>(HostMethods.docSaveByItself, { uri: uriToDto(doc.uri) });
  const save = (doc: TextDocumentImpl) =>
    rpc.request<boolean>(HostMethods.docSave, { uri: uriToDto(doc.uri) });
  /** What is to be saved by itself after a click, or after the set minutes, once the test says so. */
  function clock() {
    const due = new Set<() => void>();
    host.savingByItself.later = (_ms, act) => {
      due.add(act);
      return () => due.delete(act);
    };
    return async () => {
      const now = [...due];
      due.clear();
      for (const act of now) act();
      await settled();
    };
  }

  for (const [what, names] of [
    ['one file', ['main.tex']],
    ['several files', ['main.tex', 'method.tex', 'refs.bib']],
  ] as const) {
    it(`original: a save by itself of ${what} that waited in line as the question came up`, async () => {
      for (const name of names) fs.writeFileSync(path.join(folder, name), SAVED);
      const files = await Promise.all(names.map((name) => opened(path.join(folder, name))));
      /** Another thing is done with each file until the test says so. */
      let goOn = () => {};
      const before = new Promise<void>((resolve) => (goOn = resolve));
      const saves: Promise<boolean>[] = [];
      for (const { doc, type } of files) {
        await type('Given up. ');
        void host.documents['inTurn'](doc.uri.toString(), () => before);
        saves.push(byItself(doc));
      }
      await settled();
      expect(files.map(({ doc }) => doc.saving)).toEqual(names.map(() => 1));
      await asked(true);
      // Don’t Save.
      const ended = closed();
      goOn();
      await ended;
      expect(await Promise.all(saves)).toEqual(names.map(() => false));
      for (const name of names)
        expect(fs.readFileSync(path.join(folder, name), 'utf8')).toBe(SAVED);
    });
  }

  it('v1: a click, the set minutes, a suggestion stored, a view closing, while it is on screen and before the window is gone', async () => {
    const pass = clock();
    const { doc, type } = await opened();
    await type('Given up. ');
    // Clicked just before, and the window loses the keys to the question.
    rpc.notify(HostMethods.movedOn);
    await asked(true);
    // On screen; then answered, with the window still there while another one’s question is up.
    for (let times = 0; times < 2; times++) {
      rpc.notify(HostMethods.movedOn);
      await settled();
      await pass();
      host.savingByItself.whileStoring(Promise.resolve());
      expect(await byItself(doc)).toBe(false);
      await type('And this. ');
      await pass();
      expect([onDisk(), doc.isDirty, doc.saving]).toEqual([SAVED, true, 0]);
    }
    await closed();
    expect(onDisk()).toBe(SAVED);
  });

  it('v2: one that is being written is written whole, and nothing typed after it', async () => {
    const { doc, type } = await opened();
    const writes = slowWrites();
    await type('One. ');
    const saving = byItself(doc);
    const write = await writes.one();
    await type('Two. ');
    await asked(true);
    const after = host.documents.save(doc, { unasked: true });
    const ended = closed();
    expect(onDisk()).toBe(SAVED);
    await write.done();
    expect([onDisk(), await writes.underWay()]).toEqual([`One. ${SAVED}`, []]);
    await ended;
    expect([await saving, await after]).toEqual([true, false]);
  });

  it('v3: ⌘S under way, and one more in line behind it, are not lost', async () => {
    const { doc, type } = await opened();
    const writes = slowWrites();
    await type('One. ');
    const first = save(doc);
    const write = await writes.one();
    await type('Two. ');
    const second = save(doc);
    await settled();
    await asked(true);
    const ended = closed();
    await write.done();
    expect(onDisk()).toBe(`One. ${SAVED}`);
    await (await writes.one()).done();
    await ended;
    expect([await first, await second]).toEqual([true, true]);
    expect(onDisk()).toBe(`Two. One. ${SAVED}`);
  });

  it('v4: Cancel leaves all as it was; what is typed then is saved by ⌘S, and by itself', async () => {
    const pass = clock();
    const { doc, type } = await opened();
    await type('One. ');
    await asked(true);
    await pass();
    expect(await byItself(doc)).toBe(false);
    await asked(false);
    expect([onDisk(), doc.getText(), doc.isDirty]).toEqual([SAVED, `One. ${SAVED}`, true]);
    await type('Two. ');
    expect(await save(doc)).toBe(true);
    expect([onDisk(), doc.isDirty]).toEqual([`Two. One. ${SAVED}`, false]);
    await type('Three. ');
    await pass(); // the minutes went on
    await vi.waitFor(() => expect(onDisk()).toBe(`Three. Two. One. ${SAVED}`));
    await type('Four. ');
    expect(await byItself(doc)).toBe(true);
    expect([onDisk(), doc.isDirty]).toEqual([`Four. Three. Two. One. ${SAVED}`, false]);
  });

  it('v5: Save All, chosen after what waited in line was left, saves it all', async () => {
    const { doc, type } = await opened();
    let goOn = () => {};
    void host.documents['inTurn'](
      doc.uri.toString(),
      () => new Promise<void>((resolve) => (goOn = resolve)),
    );
    await type('One. ');
    const left = byItself(doc);
    await asked(true);
    await type('Two. ');
    await asked(false);
    const saving = save(doc);
    goOn();
    expect(await saving).toBe(true);
    await left;
    expect([onDisk(), doc.isDirty]).toEqual([`Two. One. ${SAVED}`, false]);
  });

  it('v6: the paper opened again shows what the file has, also before the closed window’s host ended', async () => {
    const { doc, type } = await opened();
    let goOn = () => {};
    void host.documents['inTurn'](
      doc.uri.toString(),
      () => new Promise<void>((resolve) => (goOn = resolve)),
    );
    await type('Given up. ');
    const left = byItself(doc);
    await asked(true);
    const ended = closed();
    const again = windowHost(folder, memoryTransportPair()[0]);
    try {
      const shown = await again.documents.open(Uri.file(file));
      goOn();
      await ended;
      await again.documents.reloadIfChanged(shown);
      expect([shown.getText(), shown.isDirty, await left]).toEqual([SAVED, false, false]);
      expect(onDisk()).toBe(SAVED);
    } finally {
      again.dispose();
    }
  });
});

describe('text changed while its file is being saved: the page', () => {
  /** The middle of the window with main.tex shown in Document, connected as main.ts does. */
  async function shown(
    ...answers: (
      | Awaited<ReturnType<EditorAreaDeps['confirmClose']>>
      | ReturnType<EditorAreaDeps['confirmClose']>
    )[]
  ) {
    const { EditorArea } = await import('../src/workbench/editors.js');
    const document = await opened();
    const asked: string[] = [];
    const notSaved: string[] = [];
    const nothing = () => {};
    /** Whether files are saved by themselves, and how often the page said the person moved on. */
    const byItself = { on: false, moves: 0 };
    const page = windowOn();
    const changed = () =>
      page.update(editors.active, {
        unsaved: editors.dirtyUris(),
        isSaving: editors.beingSaved.takesLong,
      });
    const editors = new EditorArea(
      new FakeElement('div') as unknown as HTMLElement,
      {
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
        savedAsAsked: () => page.savedAsAsked(),
        picture: async () => undefined,
        focusState: () => 'editor',
        changed,
        movedOn: () => byItself.moves++,
        saveByItself: async (uri) =>
          byItself.on && (await rpc.request<boolean>(HostMethods.docSaveByItself, { uri })),
      },
      new FilesBeingSaved(undefined, changed),
    );
    connectLeftSide({
      rpc,
      layout: { onDidChangeVisibility: () => nothing },
      panel: { edited: nothing, saved: nothing, reveal: nothing } as unknown as PaperPanel,
      editors,
      relPathOf: () => 'main.tex',
      readPaper: nothing,
    });
    rpc.on(WorkbenchMethods.docSaving, (p: { uri: UriDto; saving: boolean }) =>
      editors.beingSaved.mark(`file://${p.uri.path}`, p.saving),
    );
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
    await settled();
    return { ...document, ...page, editors, view, asked, notSaved, unsaved, byItself };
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

  it('undone while it is written: a view closed then waits for the write, and asks', async () => {
    const { insert, remove, editors, view, asked, unsaved } = await shown('cancel');
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const saving = editors.save();
    const write = await writes.one();
    await remove('One. '.length);
    await settled();
    // As far as the page can tell there is nothing to ask about yet.
    expect(unsaved()).toEqual([]);
    const closing = editors.close(view);
    let windowMayClose = false;
    void editors.beingSaved.done().then(() => (windowMayClose = true));
    await settled();
    expect([editors.view(view.id), windowMayClose]).toEqual([view, false]);
    await write.done();
    await saving;
    expect(await closing).toBe(false);
    expect(windowMayClose).toBe(true);
    expect(asked).toEqual(['main.tex']);
    expect(unsaved()).toEqual(['main.tex']);
  });

  it('a second save of saved text: a window closed then waits, and nothing is asked', async () => {
    const { insert, editors, view, asked } = await shown();
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const first = editors.save();
    const write = await writes.one();
    const second = editors.save();
    const closing = editors.close(view);
    await write.done();
    expect(await Promise.all([first, second, closing])).toEqual([true, true, true]);
    expect(editors.beingSaved.has()).toBe(false);
    expect(asked).toEqual([]);
    expect(onDisk()).toBe(`One. ${SAVED}`);
  });

  it('left as it is by the person: the view and the window stay, and no save is said to have failed', async () => {
    const { insert, editors, view, asked, notSaved, unsaved } = await shown('save');
    const questions = answering('later', 'later', 'theirs');
    await insert('Mine. ');
    await settled();
    fs.writeFileSync(file, 'Theirs.\n');
    expect(await editors.close(view)).toBe(false);
    await editors.saveAll();
    expect(unsaved()).toEqual(['main.tex']);
    expect([asked, notSaved]).toEqual([['main.tex'], []]);
    expect(questions).toHaveLength(2);
    expect(await editors.save()).toBe(true);
    expect(unsaved()).toEqual([]);
    expect(await editors.close(view)).toBe(true);
    expect(onDisk()).toBe('Theirs.\n');
  });

  it('asks in plain words which text the file gets, and Return or Esc change nothing', async () => {
    const shownBoxes: MessageBoxParams[] = [];
    const press = (button: number) =>
      askWhoseText('main.tex', true, async (params) => {
        shownBoxes.push(params);
        return button;
      });
    expect([await press(0), await press(1), await press(2)]).toEqual(['mine', 'theirs', 'later']);
    const [box] = shownBoxes;
    expect(box!.message).toContain('main.tex');
    expect([box!.buttons[box!.defaultId!], box!.buttons[box!.cancelId]]).toEqual([
      'Decide Later',
      'Decide Later',
    ]);
    // Each choice is told, and what becomes of the other text.
    for (const button of box!.buttons) expect(box!.detail).toContain(button);
    expect(box!.detail).toContain(
      'The text you don’t choose is kept as an earlier version of the paper, listed under Compare with. It goes to co-authors with the paper.',
    );
    await askWhoseText('main.tex', false, async ({ detail }) => {
      expect(detail).toContain('is not kept.');
      return 2;
    });
  });

  it('saved by itself: a view closes with its text in the file, and nothing is asked', async () => {
    const { insert, editors, view, asked, byItself } = await shown();
    byItself.on = true;
    const writes = slowWrites();
    await insert('One. ');
    await settled();
    const closing = editors.close(view);
    const write = await writes.one();
    // Typed while it is saved: that is saved too before it closes.
    await insert('Two. ');
    await write.done();
    expect(editors.view(view.id)).toBe(view);
    await (await writes.one()).done();
    expect(await closing).toBe(true);
    expect([onDisk(), asked]).toEqual([`Two. One. ${SAVED}`, []]);
  });

  it('saved by itself, but for a change of another program: closing asks as before, and only Save asks whose text', async () => {
    const { insert, editors, view, asked, unsaved, byItself } = await shown('cancel', 'save');
    const questions = answering('mine');
    byItself.on = true;
    await insert('Mine. ');
    await settled();
    fs.writeFileSync(file, 'Theirs.\n');
    expect(await editors.close(view)).toBe(false);
    expect([onDisk(), unsaved(), asked, questions]).toEqual([
      'Theirs.\n',
      ['main.tex'],
      ['main.tex'],
      [],
    ]);
    expect(await editors.close(view)).toBe(true);
    expect([onDisk(), questions]).toEqual([`Mine. ${SAVED}`, ['main.tex']]);
  });

  it('another view shown is going somewhere else; the same one again is not', async () => {
    const { editors, view, byItself } = await shown();
    expect(byItself.moves).toBe(1);
    editors.activate(view, true);
    expect(byItself.moves).toBe(1);
    const pdf = editors.openWebview({
      id: 'pdf',
      viewType: 'palimtex.pdfPanel',
      title: 'PDF',
      placement: { kind: 'editor', group: 'active', preserveFocus: false },
    } as WebviewCreateParams)!;
    expect(byItself.moves).toBe(2);
    await editors.close(pdf);
    expect([editors.active, byItself.moves]).toEqual([view, 3]);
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

  describe('KF-D203 a view closes while its file is unsaved, and the question is on screen', () => {
    type Choice = Awaited<ReturnType<EditorAreaDeps['confirmClose']>>;
    /** main.tex with words typed that could not be saved by itself, its view closing. */
    async function askedAbout() {
      let answer: (choice: Choice) => void = () => {};
      const page = await shown(new Promise<Choice>((resolve) => (answer = resolve)));
      await page.type('Given up. ');
      await settled();
      const closing = page.editors.close(page.view);
      await settled();
      expect(page.asked).toEqual(['main.tex']);
      const byItself = (doc = page.doc) =>
        rpc.request<boolean>(HostMethods.docSaveByItself, { uri: uriToDto(doc.uri) });
      return { ...page, closing, answer: (choice: Choice) => answer(choice), byItself };
    }

    it('v7: Don’t Save: it is not saved by itself meanwhile, another file is, and opened again it shows what the file has', async () => {
      const method = path.join(folder, 'method.tex');
      fs.writeFileSync(method, SAVED);
      const { doc, closing, answer, byItself } = await askedAbout();
      const other = await opened(method);
      await other.type('Kept. ');
      expect([await byItself(), await byItself(other.doc)]).toEqual([false, true]);
      expect(onDisk()).toBe(SAVED);
      expect(fs.readFileSync(method, 'utf8')).toBe(`Kept. ${SAVED}`);
      answer('discard');
      expect(await closing).toBe(true);
      expect(onDisk()).toBe(SAVED);
      const again = await opened();
      expect([again.doc.getText(), again.doc.isDirty]).toEqual([SAVED, false]);
      // It is another time now.
      await again.type('New. ');
      expect(await byItself(again.doc)).toBe(true);
      expect([onDisk(), doc.saving]).toEqual([`New. ${SAVED}`, 0]);
    });

    it('v8: Cancel leaves it as it was, with the dot, and saving by itself goes on; Save saves it', async () => {
      const { doc, closing, answer, byItself, editors, view, seen } = await askedAbout();
      expect(await byItself()).toBe(false);
      answer('cancel');
      expect(await closing).toBe(false);
      await settled();
      expect([editors.view(view.id), onDisk(), doc.isDirty, seen()]).toEqual([
        view,
        SAVED,
        true,
        '●',
      ]);
      expect(await byItself()).toBe(true);
      await settled();
      expect([onDisk(), seen()]).toEqual([`Given up. ${SAVED}`, '✓']);
    });

    it('v9: what waits in line when Don’t Save is pressed is not written either; Save writes it', async () => {
      for (const choice of ['discard', 'save'] as const) {
        const { doc, closing, answer, byItself } = await askedAbout();
        let goOn = () => {};
        void host.documents['inTurn'](
          doc.uri.toString(),
          () => new Promise<void>((resolve) => (goOn = resolve)),
        );
        const waits = byItself();
        await settled();
        answer(choice);
        await settled();
        goOn();
        expect([await closing, await waits]).toEqual([true, false]);
        expect(onDisk()).toBe(choice === 'save' ? `Given up. ${SAVED}` : SAVED);
      }
    });

    it('v10: typed while the closing window saves by itself: the question is about that, and Don’t Save keeps it out of the file', async () => {
      const { type, editors, unsaved, seen } = await shown();
      const writes = slowWrites();
      const saveByItself = (uri: UriDto) =>
        rpc.request<boolean>(HostMethods.docSaveByItself, { uri });
      let closes = 0;
      const held = new HeldWindow(
        editors.beingSaved,
        async () => false,
        () => closes++,
        () => Promise.all(editors.dirtyUris().map(saveByItself)),
        (asked) => rpc.notify(HostMethods.docAskedToSave, { asked }),
      );
      const close = () => held.closing(editors.dirtyUris().map((uri) => `file://${uri.path}`));
      await type('One. ');
      await settled();
      expect(close()).toBe('waits');
      const write = await writes.one();
      await type('Two. ');
      await settled();
      expect(close()).toBe('waits');
      await write.done();
      await vi.waitFor(() => expect(closes).toBe(1));
      expect([onDisk(), unsaved(), seen()]).toEqual([`One. ${SAVED}`, ['main.tex'], '●']);
      expect(close()).toBe('asks');
      // The window has lost the keys to the question.
      host.savingByItself.later = (_ms, act) => (setImmediate(act), () => {});
      rpc.notify(HostMethods.movedOn);
      await settled();
      expect([await writes.underWay(), seen()]).toEqual([[], '●']);
      await host.documents.finish();
      expect(onDisk()).toBe(`One. ${SAVED}`);
    });
  });

  describe('KF-D199 "if I hit Command S … nothing indicates that save was successful"', () => {
    const NOT_SAVED = 'This paper has unsaved changes: ⌘S saves them';

    it('original: ⌘S after typing, the dot gives way to the check, which answers', async () => {
      const { type, editors, seen, pointedAt, drawn, readOut, inHeader } = await shown();
      expect([seen(), pointedAt()]).toEqual(['✓', 'Every file of this paper is saved']);
      expect(drawn()).toBeNull();
      expect([inHeader.seen(), inHeader.pointedAt()]).toEqual(['', '']);
      await type('One. ');
      await settled();
      expect([seen(), pointedAt()]).toEqual(['●', NOT_SAVED]);
      expect([inHeader.seen(), inHeader.pointedAt()]).toEqual([
        '●',
        'Unsaved changes: ⌘S saves them',
      ]);
      expect(readOut()).toBe('');
      await editors.save();
      expect(onDisk()).toBe(`One. ${SAVED}`);
      expect([seen(), readOut()]).toEqual(['✓', 'Saved']);
      expect(drawn()).not.toBeNull();
      // One check in the window, one answer.
      expect([inHeader.seen(), inHeader.drawn()]).toEqual(['', null]);
    });

    it('v1: ⌘S and Save All answer with nothing to save too, each time anew', async () => {
      const { editors, seen, drawn } = await shown();
      const checks = [drawn()];
      for (const press of [() => editors.save(), () => editors.save(), () => editors.saveAll()]) {
        await press();
        expect(seen()).toBe('✓');
        checks.push(drawn());
      }
      expect(checks[0]).toBeNull();
      expect(checks.slice(1)).not.toContain(null);
      expect(new Set(checks).size).toBe(4);
    });

    it('v2: saved by itself, or for another part of the window: the check, without the answer to a key', async () => {
      const { type, editors, view, seen, drawn } = await shown();
      const saves = [
        () => rpc.request(HostMethods.docSaveByItself, { uri: view.uri }),
        () => editors.save(view.uri),
      ];
      // Also right after a ⌘S that was answered.
      await editors.save();
      for (const save of saves) {
        await type('One. ');
        await settled();
        expect([seen(), drawn()]).toEqual(['●', null]);
        await save();
        await settled();
        expect([seen(), drawn()]).toEqual(['✓', null]);
      }
    });

    it('v3: a save that fails brings no check, and the next one that does not does', async () => {
      const { type, editors, notSaved, seen, drawn, readOut } = await shown();
      const writes = slowWrites();
      await type('One. ');
      const failing = editors.save();
      (await writes.one()).fail();
      expect(await failing).toBe(false);
      await settled();
      expect([seen(), drawn(), readOut(), notSaved]).toEqual(['●', null, '', ['main.tex']]);
      const saving = editors.save();
      await (await writes.one()).done();
      expect(await saving).toBe(true);
      expect(seen()).toBe('✓');
      expect(drawn()).not.toBeNull();
    });

    it('v4: typed on while it is saved, or left as it is by the person: the dot, no answer', async () => {
      const { type, insert, editors, seen, drawn } = await shown();
      const writes = slowWrites();
      await type('One. ');
      const saving = editors.save();
      const write = await writes.one();
      await type('Two. ');
      await write.done();
      await saving;
      await settled();
      expect([seen(), drawn()]).toEqual(['●', null]);
      answering('later');
      await insert('Mine. ');
      fs.writeFileSync(file, 'Theirs.\n');
      expect(await editors.save()).toBe(false);
      await settled();
      expect([seen(), drawn()]).toEqual(['●', null]);
    });

    it('v5: with the PDF, Settings or a picture shown it is the paper’s, and what is not saved is named', async () => {
      const { type, editors, seen, pointedAt, behind, drawn, inHeader } = await shown();
      const over = (viewType: string) =>
        editors.openWebview({
          id: viewType,
          viewType,
          title: viewType,
          placement: { kind: 'editor', group: 'active', preserveFocus: false },
        } as WebviewCreateParams);
      const shows = [
        () => over('palimtex.pdfPanel'),
        () => over('palimtex.settings'),
        () => editors.openPicture(uriToDto(Uri.file(path.join(folder, 'one.png'))), 'one.png'),
      ];
      for (const show of shows) {
        const before = drawn();
        show();
        await settled();
        expect([seen(), behind()]).toEqual(['✓', '']);
        expect(drawn()).toBe(before); // another view shown is no answer
        await editors.save(); // nothing to save
        expect([null, before]).not.toContain(drawn());
        await type('One. ');
        await settled();
        expect([seen(), pointedAt()]).toEqual(['●', NOT_SAVED]);
        expect([inHeader.seen(), behind()]).toEqual(['', 'main.tex not saved']);
        await editors.save();
        expect([seen(), behind()]).toEqual(['✓', '']);
        expect(drawn()).not.toBeNull();
        await type('Two. ');
        await settled();
        await editors.saveAll();
        expect(onDisk().startsWith('Two. One. ')).toBe(true);
      }
    });

    it('v6: what each sign says of the window’s files, and none without a paper', () => {
      const [main, intro] = ['/paper/main.tex', '/paper/intro.tex'].map((file) =>
        uriToDto(Uri.file(file)),
      );
      /** Beside the title, and beside the name in the header. */
      const signs = (
        isTitleShown: boolean,
        shownFile: UriDto | undefined,
        unsaved: UriDto[],
        hasPaper = true,
      ) => {
        const files = { hasPaper, unsaved, isTitleShown };
        return [titleSavedState(files), savedState({ ...files, shown: shownFile })];
      };
      const none = undefined;
      expect(signs(true, main, [])).toEqual(['saved', none]);
      expect(signs(true, undefined, [])).toEqual(['saved', none]);
      expect(signs(true, main, [main!])).toEqual(['unsaved', 'unsaved']);
      expect(signs(true, main, [intro!, main!])).toEqual(['unsaved', 'unsaved']);
      // Named in words in the header.
      expect(signs(true, main, [intro!])).toEqual(['unsaved', none]);
      expect(signs(true, undefined, [main!])).toEqual(['unsaved', none]);
      // The left side hidden: all of it in the header.
      expect(signs(false, main, [])).toEqual([none, 'saved']);
      expect(signs(false, undefined, [])).toEqual([none, 'saved']);
      expect(signs(false, main, [intro!, main!])).toEqual([none, 'unsaved']);
      expect(signs(false, main, [intro!])).toEqual([none, none]);
      for (const isTitleShown of [true, false]) {
        expect(signs(isTitleShown, undefined, [], false)).toEqual([none, none]);
        // A window without a paper, also after ⌘S.
        const { update, showLeftSide, savedAsAsked, seen, readOut, inHeader } = windowOn();
        update(undefined, { unsaved: [], isSaving: false }, false);
        showLeftSide(isTitleShown);
        savedAsAsked();
        expect([seen(), inHeader.seen(), readOut()]).toEqual(['', undefined, '']);
      }
    });

    it('v11: with the left side hidden the check and its answer are in the header, and go back with it', async () => {
      const { type, editors, seen, drawn, readOut, inHeader, showLeftSide } = await shown();
      await editors.save();
      expect([drawn() === null, inHeader.drawn()]).toEqual([false, null]);
      showLeftSide(false);
      // It only moved: nothing is answered.
      expect([seen(), inHeader.seen(), inHeader.drawn()]).toEqual(['', '✓', null]);
      expect(inHeader.pointedAt()).toBe('Every file of this paper is saved');
      await type('One. ');
      await settled();
      expect([seen(), inHeader.seen()]).toEqual(['', '●']);
      await editors.save();
      expect([seen(), drawn(), inHeader.seen(), readOut()]).toEqual(['', null, '✓', 'Saved']);
      expect(inHeader.drawn()).not.toBeNull();
      showLeftSide(true);
      expect([seen(), drawn(), inHeader.seen()]).toEqual(['✓', null, '']);
    });

    describe('on a slow drive', () => {
      const MAIN = 'file:///paper/main.tex';
      beforeEach(() => void vi.useFakeTimers());
      afterEach(() => void vi.useRealTimers());
      const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

      /** main.tex shown, unsaved as `edited` says. */
      function saving(edited = true) {
        const page = windowOn();
        const uri = uriToDto(Uri.file('/paper/main.tex'));
        const window = { edited };
        const changed = () =>
          page.update({ kind: 'text', label: 'main.tex', uri, dirty: window.edited } as OpenView, {
            unsaved: window.edited ? [uri] : [],
            isSaving: files.takesLong,
          });
        const files = new FilesBeingSaved(undefined, changed);
        const edit = (now: boolean) => {
          window.edited = now;
          changed();
        };
        changed();
        return { ...page, files, edit };
      }

      it('v7: the dot until it has succeeded, said to be saving once it takes long, then the check', async () => {
        const { savedAsAsked, files, edit, seen, drawn, pointedAt, inHeader } = saving();
        files.mark(MAIN, true);
        await pass(250);
        expect([seen(), pointedAt()]).toEqual(['●', NOT_SAVED]);
        await pass(100);
        expect([seen(), pointedAt()]).toEqual(['●', 'Saving…']);
        expect([inHeader.seen(), inHeader.pointedAt()]).toEqual(['●', 'Saving…']);
        await pass(5000);
        expect([seen(), pointedAt()]).toEqual(['●', 'Saving…']);
        edit(false);
        files.mark(MAIN, false);
        expect([seen(), pointedAt()]).toEqual(['✓', 'Every file of this paper is saved']);
        savedAsAsked();
        expect(drawn()).not.toBeNull();
        // A fast one after it does not flicker.
        edit(true);
        files.mark(MAIN, true);
        await pass(250);
        edit(false);
        files.mark(MAIN, false);
        await pass(5000);
        expect([seen(), pointedAt()]).toEqual(['✓', 'Every file of this paper is saved']);
      });

      it('v8: one that fails, or whose host is gone, is not said to be saving any more', async () => {
        const { files, seen, pointedAt, drawn } = saving();
        for (const over of [() => files.mark(MAIN, false), () => files.clear()]) {
          files.mark(MAIN, true);
          await pass(350);
          expect(pointedAt()).toBe('Saving…');
          over();
          expect([seen(), drawn()]).toEqual(['●', null]);
          expect(pointedAt()).toBe(NOT_SAVED);
        }
      });

      it('v9: while the person is asked which text the file gets, nothing is being saved', async () => {
        const { files, pointedAt } = saving();
        files.mark(MAIN, true);
        await pass(350);
        let answered = () => {};
        const asking = files.whileAsked(MAIN, () => new Promise<void>((done) => (answered = done)));
        await pass(5000);
        expect(pointedAt()).toBe(NOT_SAVED);
        answered();
        await asking;
        await pass(350);
        expect(pointedAt()).toBe('Saving…');
      });

      it('v10: with nothing unsaved the check stays meanwhile, and the answer is read out once for each ⌘S', async () => {
        const { savedAsAsked, files, edit, seen, pointedAt, readOut } = saving(false);
        files.mark(MAIN, true);
        await pass(350);
        expect([seen(), pointedAt(), readOut()]).toEqual(['✓', 'Saving…', '']);
        files.mark(MAIN, false);
        for (let press = 0; press < 2; press++) {
          savedAsAsked();
          expect(readOut()).toBe('Saved');
          // Typing says nothing, and neither does what is saved by itself.
          for (const now of [true, true, false]) edit(now);
          await pass(2000);
          expect([seen(), readOut()]).toEqual(['✓', '']);
        }
      });
    });
  });
});

describe('a window closed while a file is being saved: the page', () => {
  const MAIN = 'file:///paper/main.tex';
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** The window as main.ts has it; the person's answers come when `answer` is called. */
  function closing(saveFirst?: ConstructorParameters<typeof HeldWindow>[3]) {
    const shown: string[] = [];
    const files = new FilesBeingSaved((name) => {
      shown.push(name);
      return () => shown.splice(shown.indexOf(name), 1);
    });
    const asked: string[][] = [];
    let closed = 0;
    let answer: (anyway: boolean) => void = () => {};
    const held = new HeldWindow(
      files,
      (names) => {
        asked.push(names);
        return new Promise((resolve) => (answer = resolve));
      },
      () => closed++,
      saveFirst,
    );
    return {
      files,
      held,
      shown,
      asked,
      closed: () => closed,
      answer: (yes: boolean) => answer(yes),
    };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('says so once it takes long, and closes by itself, once for however many tries', async () => {
    const { files, held, shown, asked, closed } = closing();
    files.mark(MAIN, true);
    for (let i = 0; i < 3; i++) expect(held.holds()).toBe(true);
    await pass(1000);
    expect(shown).toEqual([]);
    await pass(1000);
    expect(shown).toEqual(['main.tex']);
    files.mark(MAIN, false);
    await pass(0);
    expect([shown, asked, closed()]).toEqual([[], [], 1]);
    expect(held.holds()).toBe(false);
  });

  it('asks after a while, also when the host hangs, and closes when the person says so', async () => {
    const { files, held, asked, closed, answer } = closing();
    files.mark(MAIN, true);
    for (let i = 0; i < 3; i++) held.holds();
    await pass(60_000);
    for (let i = 0; i < 3; i++) expect(held.holds()).toBe(true);
    expect([asked, closed()]).toEqual([[['main.tex']], 0]);
    // Kept waiting, they are asked again only when they try again.
    answer(false);
    await pass(60_000);
    expect(asked).toHaveLength(1);
    expect(held.holds()).toBe(true);
    expect(asked).toHaveLength(2);
    expect(held.isGivenUp(MAIN)).toBe(false);
    answer(true);
    await pass(0);
    expect([closed(), held.holds(), held.isGivenUp(MAIN)]).toEqual([1, false, true]);
    // They may have stayed after all: the end of the save does not close it unasked.
    files.mark(MAIN, false);
    await pass(0);
    expect([closed(), held.isGivenUp(MAIN)]).toEqual([1, false]);
  });

  it('given up and then kept open, asks again: what was typed since is not dropped', async () => {
    const [A, B] = ['file:///paper/a.tex', 'file:///paper/b.tex'];
    const { files, held, asked, closed, answer } = closing();
    files.mark(A, true); // hangs
    expect(held.closing([A, B])).toBe('waits');
    await pass(5000);
    answer(true);
    await pass(0);
    expect(closed()).toBe(1);
    // The window asks about b.tex, and the person cancels, types on in a.tex and saves b.tex.
    expect(held.closing([A, B])).toBe('asks');
    expect(held.closing([A])).toBe('waits');
    await pass(5000);
    expect(asked).toEqual([['a.tex'], ['a.tex']]);
    // Given up with nothing else to ask about, it closes.
    answer(true);
    await pass(0);
    expect([closed(), held.closing([A])]).toEqual([2, 'closes']);
  });

  it('kept waiting for a second file, no longer gives up the first: what was typed in it since is asked about', async () => {
    const [A, B] = ['file:///paper/a.tex', 'file:///paper/b.tex'];
    const { files, held, asked, closed, answer } = closing();
    files.mark(A, true); // hangs
    held.closing([A]);
    await pass(5000);
    answer(true);
    await pass(0);
    // b.tex is being saved by then, and hangs too.
    files.mark(B, true);
    expect(held.closing([A, B])).toBe('waits');
    await pass(5000);
    answer(false);
    await pass(0);
    // The person types on in a.tex; b.tex is saved.
    files.mark(B, false);
    await pass(0);
    expect(closed()).toBe(1);
    expect(held.closing([A])).toBe('waits');
    await pass(5000);
    expect(asked).toEqual([['a.tex'], ['b.tex'], ['a.tex']]);
  });

  it('waits only for the other file beside one given up, and asks about none without a name', async () => {
    const [A, B] = ['file:///paper/a.tex', 'file:///paper/b.tex'];
    const { files, held, asked, closed, answer } = closing();
    files.mark(A, true); // hangs
    held.closing([A]);
    await pass(5000);
    answer(true);
    await pass(0);
    files.mark(B, true);
    expect(held.closing([A, B])).toBe('waits');
    files.mark(B, false);
    await pass(0);
    expect(closed()).toBe(2);
    await pass(60_000);
    expect(asked).toEqual([['a.tex']]);
    // Saved again later, it is waited for again.
    files.mark(A, false);
    files.mark(A, true);
    expect(held.closing([A])).toBe('waits');
  });

  it('is not asked about a file whose question is open: it is not being saved until that is answered', async () => {
    const { files, held, asked, closed } = closing();
    files.mark(MAIN, true);
    let answered = () => {};
    void files.whileAsked(MAIN, () => new Promise<void>((done) => (answered = done)));
    for (let i = 0; i < 3; i++) expect(held.closing([MAIN])).toBe('waits');
    await pass(60_000);
    expect(asked).toEqual([]);
    answered();
    await pass(10_000);
    expect(asked).toEqual([['main.tex']]);
    files.mark(MAIN, false);
    await pass(0);
    expect(closed()).toBe(1);
  });

  it('closes once when the save is over while the person is still asked', async () => {
    const { files, held, closed, answer } = closing();
    files.mark(MAIN, true);
    held.holds();
    await pass(6000);
    files.mark(MAIN, false);
    await pass(0);
    expect(closed()).toBe(1);
    answer(true);
    await pass(0);
    expect(closed()).toBe(1);
    // Another save later is waited for again.
    files.mark(MAIN, true);
    expect([held.holds(), held.isGivenUp(MAIN)]).toEqual([true, false]);
  });

  it('while the person is asked which text a file gets, nothing says that it is being saved', async () => {
    const { files, shown } = closing();
    files.mark(MAIN, true);
    let answered: (text: string) => void = () => {};
    const asking = files.whileAsked(MAIN, () => new Promise<string>((done) => (answered = done)));
    await pass(10_000);
    expect(shown).toEqual([]);
    answered('mine');
    expect(await asking).toBe('mine');
    await pass(2000);
    expect(shown).toEqual(['main.tex']);
    files.clear();
    expect([shown, files.has()]).toEqual([[], false]);
  });

  /** Files saved by themselves as the window closes; the test says when each save is over. */
  function savingFirst() {
    const tried: string[][] = [];
    let over = () => {};
    const window = closing((unsaved) => {
      tried.push(unsaved);
      return new Promise<void>((resolve) => (over = resolve));
    });
    return { ...window, tried, over: () => over() };
  }

  it('saved by itself: its files are saved first, and it closes without a question', async () => {
    const { files, held, asked, closed, tried, over } = savingFirst();
    expect(held.closing([MAIN])).toBe('waits');
    expect(held.closing([MAIN])).toBe('waits');
    expect(tried).toEqual([[MAIN]]);
    // The host says so itself, and then answers.
    files.mark(MAIN, true);
    files.mark(MAIN, false);
    over();
    await pass(0);
    expect([closed(), held.closing([]), asked]).toEqual([1, 'closes', []]);
  });

  it('saved by itself, but for a file that cannot be: the person is asked about it, and it is tried again the next time', async () => {
    const { held, closed, tried, over } = savingFirst();
    for (let times = 1; times <= 2; times++) {
      expect(held.closing([MAIN])).toBe('waits');
      over(); // it was not saved, and the host never began to
      await pass(0);
      expect([closed(), tried.length]).toEqual([times, times]);
      expect(held.closing([MAIN])).toBe('asks');
    }
  });

  it('saved by itself on a host that hangs: asked after a while, and closed when the person says so', async () => {
    const { held, asked, closed, answer } = savingFirst();
    expect(held.closing([MAIN])).toBe('waits');
    await pass(5000);
    expect(asked).toEqual([['main.tex']]);
    answer(true);
    await pass(0);
    expect([closed(), held.closing([MAIN])]).toEqual([1, 'closes']);
  });

  it('is asked about in plain words, and Return and Esc keep waiting', async () => {
    let box: MessageBoxParams | undefined;
    const press = (button: number) => async (params: MessageBoxParams) => {
      box = params;
      return button;
    };
    expect(await askCloseAnyway(['main.tex', 'refs.bib'], press(0))).toBe(false);
    expect(box!.message).toBe('main.tex and refs.bib are still being saved. Close anyway?');
    expect(await askCloseAnyway(['main.tex'], press(1))).toBe(true);
    expect(box!.message).toBe('main.tex is still being saved. Close anyway?');
    expect([box!.buttons[box!.defaultId ?? 0], box!.buttons[box!.cancelId]]).toEqual([
      'Keep Waiting',
      'Keep Waiting',
    ]);
  });
});

describe('saving, typing, reloading and giving up, in any order on a slow drive', () => {
  /** What the person does, the app by itself, and others do to the file (`another program: …`). */
  const STEPS = [
    'type',
    'type',
    'type a line',
    'write',
    'erase',
    'save',
    'save',
    'saved by itself',
    'saved by itself',
    'give up',
    'close and open',
    'let go and open',
    'types, saves, undoes it and lets go',
    'another program: writes',
    'another program: writes',
    'another program: writes as the app replaces the file',
    'another program: writes Latin-1',
    'another program: deletes',
    'another window: types and saves',
    'the next write fails',
    'the next read fails',
    'the drive falls silent',
    'the drive answers again',
  ] as const;
  interface Step {
    step: (typeof STEPS)[number];
    where: number;
    /** Another program: into the file as it is, or a new one in its place. */
    inPlace: boolean;
    /** It stops for long in the middle, so its half is the file's text for a while. */
    slowly: boolean;
    /** What it writes is shorter than what was there. */
    shorter: boolean;
    /** Its line endings, and whether it begins with a byte-order mark. */
    eol: '\n' | '\r\n';
    marked: boolean;
  }
  interface Start {
    eol: Step['eol'];
    marked: boolean;
    /** The folder takes no new file, so the app writes in place. */
    locked: boolean;
    /** The window is closed when all this was asked for, and the host ends. */
    ends: boolean;
  }

  /** The drive of the file under test: each step of a read or a write comes when `s` lets it. */
  interface Drive {
    folder: string;
    s: fc.Scheduler;
    locked: boolean;
    /** Every text somebody meant the file to have. */
    meant: Set<string>;
    failing: { write: boolean; read: boolean };
    /** Reads that began while it is silent; they go on once it answers. */
    hung: (() => void)[] | undefined;
    /** Another program is halfway through writing the file; over with its next step. */
    halfway: Promise<void> | undefined;
    /** It has the file open. */
    isWritten: boolean;
    /** The app is writing into the file as it is. */
    inPlace: boolean;
    /** What another program does between the app's last look and the move. */
    sneaks: ((moved: string) => void)[];
  }
  let drive: Drive | undefined;
  /** Limits of time that are running: they are over only when nothing else can happen. */
  const limits = new Map<object, () => void>();

  /** Each state of the file has its own time, later than any clock here says it is. */
  let clock = Date.now() / 1000 + 1_000_000;
  const dated = (target: string) => fs.utimesSync(target, ++clock, clock + 0.0005);

  function slowDrive() {
    const real = { ...fs.promises };
    const { renameSync, linkSync } = fsModule;
    const realTimers = { set: setTimeout, clear: clearTimeout };
    // Time passes as this test says, however busy the computer is.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    vi.stubGlobal('setTimeout', (act: () => void, ms = 0) => {
      if (ms < 1000) return realTimers.set(act, ms);
      const limit = {};
      // Nobody waits longer than a minute.
      if (ms <= 60_000) limits.set(limit, act);
      return limit;
    });
    vi.stubGlobal('clearTimeout', (timer: NodeJS.Timeout) => {
      if (!limits.delete(timer)) realTimers.clear(timer);
    });
    const step = (name: string) => drive!.s.schedule(Promise.resolve(), name);
    const isOurs = (target: unknown) =>
      drive !== undefined && [path.dirname(String(target)), String(target)].includes(drive.folder);
    type Look = 'stat' | 'realpath' | 'readlink' | 'access' | 'rm';
    const slow = (name: Look, act: (target: string) => unknown) =>
      vi.spyOn(fs.promises, name).mockImplementation((async (target: string, more: never) => {
        if (!isOurs(target)) return (real[name] as (...args: unknown[]) => unknown)(target, more);
        await step(name);
        return act(target);
      }) as never);
    slow('stat', (target) => fs.statSync(target));
    slow('realpath', (target) => fs.realpathSync(target));
    slow('readlink', (target) => fs.readlinkSync(target));
    slow('access', (target) => fs.accessSync(target, fs.constants.W_OK));
    slow('rm', (target) => fs.rmSync(target, { force: true }));
    vi.spyOn(fs.promises, 'open').mockImplementation((async (target: string, flags: string) => {
      if (!isOurs(target)) return real.open(target, flags);
      const now = drive!;
      await step(flags === 'wx' ? 'a new file is made' : 'the file is opened to be written');
      if (flags === 'wx') {
        if (now.locked) throw Object.assign(new Error('No new file here'), { code: 'EACCES' });
        fs.closeSync(fs.openSync(target, flags));
        return { close: async () => {} };
      }
      const file = fs.openSync(target, flags);
      return {
        readFile: async () => fs.readFileSync(target),
        async write(data: Buffer, from: number, length: number, at: number) {
          now.inPlace = true;
          now.meant.add(data.toString());
          await step('the app writes in place');
          const some = Math.ceil(length / 2);
          fs.writeSync(file, data, from, some, at);
          return { bytesWritten: some };
        },
        async read(into: Buffer, from: number, length: number, at: number) {
          await step('the app looks before it cuts');
          return { bytesRead: fs.readSync(file, into, from, length, at) };
        },
        async truncate(length: number) {
          await step('the app cuts what is left over');
          fs.ftruncateSync(file, length);
        },
        async sync() {
          fs.futimesSync(file, ++clock, clock + 0.0005);
          now.inPlace = false;
        },
        stat: async () => fs.fstatSync(file),
        close: async () => fs.closeSync(file),
      };
    }) as never);
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async (target: string) => {
      if (!isOurs(target)) return real.readFile(target);
      const now = drive!;
      await step('a read begins');
      if (now.failing.read) {
        now.failing.read = false;
        throw new Error('The drive cannot be read');
      }
      if (now.hung) await new Promise<void>((resolve) => now.hung!.push(resolve));
      const text = fs.readFileSync(target);
      await step('a read ends');
      return text;
    }) as never);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation((async (target: string, data: Buffer) => {
      if (!isOurs(target)) return real.writeFile(target, data);
      drive!.meant.add(data.toString());
      for (const length of [0, Math.ceil(data.length / 2), data.length]) {
        await step(`a write of ${data.length} is at ${length}`);
        if (drive!.failing.write && length > 0) {
          drive!.failing.write = false;
          throw new Error('The drive is full');
        }
        fs.writeFileSync(target, data.subarray(0, length));
        dated(target);
      }
    }) as never);
    vi.spyOn(fsModule, 'renameSync').mockImplementation((from, to) => {
      const isMove = path.basename(String(from)).startsWith(SAVE_DRAFT_PREFIX) && isOurs(to);
      if (isMove) drive!.sneaks.shift()?.(fs.readFileSync(from, 'utf8'));
      renameSync(from, to);
    });
    vi.spyOn(fsModule, 'linkSync').mockImplementation((from, to) => {
      if (isOurs(to)) drive!.sneaks.shift()?.(fs.readFileSync(from, 'utf8'));
      linkSync(from, to);
    });
    syncBuiltinESMExports();
    copying.whole = async (from, to) => {
      await step('the file is copied');
      fs.copyFileSync(from, to);
    };
  }
  afterEach(() => {
    drive = undefined;
    limits.clear();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  /** A window on the folder, without a folder watcher: each run says when a change is noticed. */
  function openWindow() {
    const [hostEnd, pageEnd] = memoryTransportPair();
    // Its settings are watched too, which a window of a moment does not need.
    vi.spyOn(fsModule, 'watch').mockReturnValue({ on: () => {}, close: () => {} } as never);
    syncBuiltinESMExports();
    const { documents, savingByItself, dispose } = windowHost(folder, hostEnd);
    const page = new RpcEndpoint(pageEnd);
    vi.spyOn(documents as unknown as { watch(): void }, 'watch').mockReturnValue();
    documents.pause = async () => {
      if (!drive) return;
      await drive.s.schedule(Promise.resolve(), 'a while passes');
      // No program stops for that long in the middle of writing, but one that is said to.
      await drive.halfway;
    };
    return { documents, savingByItself, page, dispose };
  }

  const windows: { mine?: ReturnType<typeof openWindow>; other?: ReturnType<typeof openWindow> } =
    {};
  afterEach(() => {
    for (const window of [windows.mine, windows.other]) window?.dispose();
    windows.mine = windows.other = undefined;
  });

  /** Source: an editor that follows the host's document, sending what is typed as the page does. */
  function editor(page: RpcEndpoint, doc: TextDocumentImpl, s: fc.Scheduler) {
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
      await page.request(HostMethods.docPush, {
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
    const off = page.on(WorkbenchMethods.docUpdates, (p: DocUpdatesParams) => {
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

  const FILLER = 'Many invented words that are not needed. ';
  const START = `${FILLER}${FILLER}${FILLER}Invented words.\nAnother line.\n`;
  const ORDER_MARK = '\uFEFF';
  /** What the person wrote (some with a line of its own), and the marks of the others. */
  const WORD = /<\d+>|<\d+\/>\n/g;
  const MARK = /\[\d+\]/g;
  const wordsOf = (text: string): string[] => text.match(WORD) ?? [];
  const marksOf = (text: string): string[] => text.match(MARK) ?? [];
  /** What was there before anybody wrote. */
  const frameOf = (text: string) => text.replace(WORD, '').replace(MARK, '');
  const inLf = (text: string) => text.replace(ORDER_MARK, '').replaceAll('\r\n', '\n');
  const without = (words: Iterable<string>, text: string) => {
    let left = text;
    for (let before = ''; before !== left;)
      left = [...words].reduce((rest, word) => rest.replace(word, ''), (before = left));
    return left;
  };

  let runs = 0;
  /** One order of things, to its end, as said in the test; all is checked on the way or here. */
  async function live(
    s: fc.Scheduler,
    steps: readonly Step[],
    answers: WhoseText[],
    begins: Start,
  ) {
    const run = path.join(fs.realpathSync(folder), `run-${++runs}`);
    const target = path.join(run, 'main.tex');
    fs.mkdirSync(run);
    const start = (begins.marked ? ORDER_MARK : '') + START.replaceAll('\n', begins.eol);
    fs.writeFileSync(target, start);
    dated(target);
    const bytes = () => (fs.existsSync(target) ? fs.readFileSync(target) : undefined);
    const inFile = () => bytes()?.toString();
    const now: Drive = {
      folder: run,
      s,
      locked: begins.locked,
      meant: new Set([start]),
      failing: { write: false, read: false },
      hung: undefined,
      halfway: undefined,
      isWritten: false,
      inPlace: false,
      sneaks: [],
    };
    drive = undefined;
    // A window for all orders, but a new one after its host has ended.
    windows.mine ??= openWindow();
    windows.other ??= openWindow();
    const { documents, savingByItself, page } = windows.mine;
    const { other } = windows;
    let doc = await documents.open(Uri.file(target));
    documents.retain(doc);
    const theirDoc = await other.documents.open(Uri.file(target));
    other.documents.retain(theirDoc);
    drive = now;
    const uri = uriToDto(doc.uri);
    const isIt = (p: { uri: { path: string } }) => p.uri.path === uri.path;
    let source: ReturnType<typeof editor> | undefined = editor(page, doc, s);
    let marked = false;
    let isReadOnly = false;
    const saving = new FilesBeingSaved();
    /** What could not be put back in the file is told, in whichever window. */
    const told = ({ message }: MessageParams) => {
      if (!message.includes('at the very moment')) return;
      for (const mark of [...sneaked, ...toBeTold]) writtenOver.add(mark);
      sneaked.clear();
      toBeTold.clear();
    };
    page.handle(WorkbenchMethods.showMessage, told);
    other.page.handle(WorkbenchMethods.showMessage, told);
    /** Erased in Source, and the host has not heard of it. */
    const erasing = new Set<string>();
    const heard = [
      page.on(WorkbenchMethods.docDirty, (p: { uri: UriDto; dirty: boolean }) => {
        if (isIt(p)) marked = p.dirty;
      }),
      page.on(WorkbenchMethods.docReadOnly, (p: { uri: UriDto; why?: string }) => {
        if (isIt(p)) isReadOnly = p.why !== undefined;
      }),
      page.on(WorkbenchMethods.docSaving, (p: { uri: UriDto; saving: boolean }) => {
        if (isIt(p)) saving.mark('it', p.saving);
      }),
      // The other program's text comes in that very moment: the word may be back with it.
      page.on(WorkbenchMethods.docUpdates, (p: DocUpdatesParams) => {
        if (!isIt(p) || !p.updates.some(({ clientID }) => clientID === 'disk')) return;
        for (const word of erasing) either.add(word);
      }),
    ];

    const kept = new Set<string>();
    /** Written, erased or taken out while the file's text was taken: there or not, both are right. */
    const either = new Set<string>();
    /** In no text any more by the doing of others: there or not from then on. */
    const dropped = new Set<string>();
    /** Erased here, and in a text of another program that is still to come in: once it is back with
     * that text, it is the person's again and has to stay. */
    const returning = new Set<string>();
    let givingUp = 0;
    let written = 0;
    /** The text is the file's again, but for what is still on its way from Source. */
    const isTheirs = () => {
      const there = wordsOf(inLf(inFile() ?? doc.file.raw));
      const here = wordsOf(source?.text() ?? '');
      kept.clear();
      either.clear();
      for (const word of [...there, ...here])
        (there.includes(word) && here.includes(word) ? kept : either).add(word);
    };
    const newWord = (line = false) => {
      const word = line ? `<${++written}/>\n` : `<${++written}>`;
      (givingUp > 0 ? either : kept).add(word);
      return word;
    };

    /** The changes of others that were in the file; and those somebody said to write over. */
    const theirs = new Set<string>();
    const writtenOver = new Set<string>();
    /** Written as the app moved its text in place: they are the file's again soon. */
    const sneaked = new Set<string>();
    const toBeTold = new Set<string>();
    const frames = new Set([START]);
    /** How the file is to end up; not known of one that was deleted, seen last at any time. */
    let ending: { eol: string; marked: boolean } | undefined = {
      eol: begins.eol,
      marked: begins.marked,
    };
    let changes = 0;
    /** Another one gives the file a text, or a half of one. */
    let wroteLast: Buffer | undefined;
    const theyWrote = (before: string, text: string) => {
      wroteLast = bytes();
      now.meant.add(text);
      frames.add(frameOf(inLf(text)));
      for (const word of wordsOf(before)) if (!inLf(text).includes(word)) dropped.add(word);
      // Erased here and not in the file yet, a word can come back with the text they made of it.
      for (const word of wordsOf(inLf(text))) if (!kept.has(word)) dropped.add(word);
      for (const mark of marksOf(before)) if (!text.includes(mark)) writtenOver.add(mark);
    };
    /** The text another program makes of the file as it is, or was when it was deleted. */
    let deleted = START;
    const theirText = (how: Step): { before: string; whole: string; mark: string } => {
      const before = inLf(inFile() ?? deleted).replaceAll('\uFFFD', '');
      const mark = `[${++changes}]`;
      const left = before.includes(FILLER) ? FILLER : (wordsOf(before)[0] ?? '');
      const text = mark + (how.shorter ? before.replace(left, '') : before);
      const whole = (how.marked ? ORDER_MARK : '') + text.replaceAll('\n', how.eol);
      return { before, whole, mark };
    };

    let question: Promise<unknown> | undefined;
    let taken = 0;
    let unanswered = 0;
    /** Saves the person asked for, and not over yet. */
    let own = 0;
    page.handle(WorkbenchMethods.docWhoseText, async () => {
      const asked = marksOf(doc.file.raw);
      expect(doc.hasOwnChanges).toBe(true);
      expect(own).toBeGreaterThan(0);
      question = s.schedule(Promise.resolve(), 'the person answers');
      await question;
      question = undefined;
      const answer = answers.shift() ?? 'later';
      if (answer === 'mine') for (const mark of asked) writtenOver.add(mark);
      if (answer === 'theirs') {
        taken++;
        givingUp++;
      }
      return answer;
    });
    // In the other window it is the other way round.
    other.page.handle(WorkbenchMethods.docWhoseText, async () => {
      await s.schedule(Promise.resolve(), 'the person at the other window answers');
      const answer = answers.shift() ?? 'later';
      if (answer !== 'mine') return answer;
      for (const mark of marksOf(theirDoc.file.raw)) writtenOver.add(mark);
      for (const word of wordsOf(inLf(theirDoc.file.raw)))
        if (!inLf(theirDoc.getText()).includes(word)) dropped.add(word);
      // Erased here since that window read it, a word is in the text that is chosen there.
      for (const word of wordsOf(inLf(theirDoc.getText()))) if (!kept.has(word)) dropped.add(word);
      return answer;
    });
    const REFUSED =
      /^The drive (is full|cannot be read)$|was not saved: (the drive it is on does not answer|another program (keeps changing|has saved it with letters))/;
    /** Every save is answered, whatever the drive does. */
    const ask = async (asked: Promise<unknown>) => {
      unanswered++;
      await asked.catch((error: Error) => expect(error.message).toMatch(REFUSED));
      unanswered--;
      for (; taken > 0; taken--) {
        isTheirs();
        givingUp--;
      }
    };
    const save = () => {
      own++;
      return ask(page.request(HostMethods.docSave, { uri }).finally(() => own--));
    };

    const type = (where: number, line = false) => {
      if (!source || isReadOnly) return;
      const text = source.text();
      const at = [0, Math.max(0, text.indexOf('words.')), text.length][where]!;
      source.change(at, at, newWord(line));
    };
    const reopen = async () => {
      source!.off();
      source = undefined;
      documents.release(doc);
      await s.schedule(Promise.resolve(), 'the file is opened again');
      // A drive that fails or is silent now does not open it; the person tries again.
      const again = () => documents.open(Uri.file(target)).catch(() => undefined);
      let opened = await again();
      for (; !opened; opened = await again()) {
        await s.schedule(Promise.resolve(), 'the person opens it once more');
        if (!fs.existsSync(target)) fs.writeFileSync(target, deleted); // put back for that
        now.meant.add(deleted);
        frames.add(frameOf(deleted));
      }
      doc = opened;
      documents.retain(doc);
      source = editor(page, doc, s);
      marked = doc.isDirty;
      isReadOnly = doc.whyReadOnly !== undefined;
    };
    /** Nothing to ask about, and its file is there. */
    const mayClose = () => !marked && !source!.unsent() && fs.existsSync(target);
    const act: Record<Step['step'], (step: Step) => unknown> = {
      type: ({ where }) => type(where),
      'type a line': ({ where }) => type(where, true),
      /** In Document: the extension's edit of the host's text. */
      async write() {
        if (doc.whyReadOnly !== undefined) return;
        const edit = new WorkspaceEdit();
        edit.insert(doc.uri, new Position(0, 0), newWord());
        expect(await documents.applyEdit(edit)).toBe(true);
      },
      erase() {
        const text = source?.text() ?? '';
        const word = [...kept].filter((known) => text.includes(known)).at(-1);
        if (word === undefined || isReadOnly) return;
        const at = text.indexOf(word);
        source!.change(at, at + word.length, '');
        kept.delete(word);
        erasing.add(word);
        // Another program made its text of the one saved here a moment ago, and it is not taken
        // yet: the word may come back with it, as when it is erased first (`theyWrote`).
        const there = inFile() ?? '';
        const isTheirText = marksOf(there).some((mark) => !doc.savedContent.includes(mark));
        if (isTheirText && inLf(there).includes(word)) returning.add(word);
        if (givingUp > 0) either.add(word);
      },
      save: () => void save(),
      'saved by itself': () => void ask(savingByItself.save(doc)),
      'give up'() {
        givingUp++;
        void ask(page.request(HostMethods.docRevert, { uri })).then(() => {
          isTheirs();
          givingUp--;
        });
      },
      /** As the page does: not while it is saved, and not with unsaved text (the person cancels). */
      async 'close and open'() {
        await saving.done();
        if (mayClose()) await reopen();
      },
      /** The host is told that no view shows the file, also while it is saved. */
      async 'let go and open'() {
        if (mayClose()) await reopen();
      },
      async 'types, saves, undoes it and lets go'({ where }) {
        const isSent = async () => {
          while (source!.unsent()) await s.schedule(Promise.resolve(), 'the person looks at it');
        };
        type(where);
        await isSent();
        void save();
        act.erase(undefined as never);
        await isSent();
        if (mayClose()) await reopen();
      },
      'another program: writes': (how) =>
        void (async () => {
          await s.schedule(Promise.resolve(), 'another program begins to write');
          if (now.isWritten || now.inPlace) return;
          const { before, whole } = theirText(how);
          const finished = () => {
            theyWrote(before, whole);
            ending = { eol: how.eol, marked: how.marked };
          };
          if (!begins.locked && (!how.inPlace || !fs.existsSync(target))) {
            fs.writeFileSync(`${target}.new`, whole);
            dated(`${target}.new`);
            fs.renameSync(`${target}.new`, target);
            finished();
            return;
          }
          now.isWritten = true;
          // It keeps the file it has opened, wherever that is by the time it writes on.
          const all = Buffer.from(whole);
          const file = fs.openSync(target, 'w');
          const isThere = () => fs.fstatSync(file).nlink > 0;
          const half = Math.ceil(whole.indexOf('words') / 2);
          for (const [from, to] of [
            [0, 0],
            [0, half],
            [half, all.length],
          ] as const) {
            fs.writeSync(file, all, from, to - from);
            fs.futimesSync(file, ++clock, clock + 0.0005);
            if (isThere()) wroteLast = bytes();
            if (to === all.length) break;
            const next = s.schedule(Promise.resolve(), 'another program writes on');
            if (!how.slowly || begins.locked) now.halfway = next;
            else if (isThere()) theyWrote(before, all.subarray(0, to).toString());
            await next;
          }
          now.halfway = undefined;
          now.isWritten = false;
          if (isThere()) finished();
          fs.closeSync(file);
        })(),
      'another program: writes as the app replaces the file': (how) =>
        now.sneaks.push((moved) => {
          if (now.isWritten || bytes()?.includes(0xe9)) return;
          const { before, whole, mark } = theirText(how);
          fs.writeFileSync(target, whole);
          dated(target);
          theyWrote(before, whole);
          sneaked.add(mark);
          // What is moved there goes again. Typed in the other window, it is not saved, and is
          // asked about; brought back from an earlier such moment, it is told to be lost.
          for (const gone of marksOf(moved)) {
            if (marksOf(before).includes(gone)) continue;
            (sneaked.has(gone) ? toBeTold : writtenOver).add(gone);
          }
          ending = undefined; // its text may be the file's again, or told to be lost
        }),
      'another program: writes Latin-1': (how) =>
        void (async () => {
          await s.schedule(Promise.resolve(), 'another program writes Latin-1');
          if (now.isWritten || now.inPlace || !fs.existsSync(target)) return;
          const { before, whole } = theirText({ ...how, marked: false });
          fs.writeFileSync(target, Buffer.from(`${whole}\u00e9`, 'latin1'));
          dated(target);
          theyWrote(before, inFile()!);
          ending = { eol: how.eol, marked: false };
        })(),
      'another program: deletes': () =>
        void (async () => {
          await s.schedule(Promise.resolve(), 'another program deletes the file');
          if (begins.locked || now.isWritten || now.inPlace || !fs.existsSync(target)) return;
          deleted = inLf(inFile()!).replaceAll('\uFFFD', '');
          for (const mark of marksOf(deleted)) writtenOver.add(mark);
          // Made again by somebody who never saw them, the file is without them.
          for (const word of wordsOf(deleted)) dropped.add(word);
          fs.rmSync(target);
          wroteLast = ending = undefined;
        })(),
      'another window: types and saves': () =>
        void (async () => {
          await s.schedule(Promise.resolve(), 'the person types in the other window');
          // Two that write into the file as it is mix their texts; nothing here prevents that.
          if (begins.locked || theirDoc.whyReadOnly !== undefined) return;
          const edit = new WorkspaceEdit();
          edit.insert(theirDoc.uri, new Position(0, 0), `[${++changes}]`);
          await other.documents.applyEdit(edit);
          // Erased here since that window read it, a word comes back with its text where nobody is
          // asked about that: the file is gone, and this save makes it again.
          for (const word of wordsOf(inLf(theirDoc.getText())))
            if (!kept.has(word)) returning.add(word);
          await ask(other.documents.save(theirDoc));
        })(),
      'the next write fails': () => (now.failing.write = true),
      'the next read fails': () => (now.failing.read = true),
      'the drive falls silent': () => (now.hung ??= []),
      'the drive answers again': () => answer(),
    };
    const answer = () => {
      const hung = now.hung;
      now.hung = undefined;
      for (const go of hung ?? []) go();
    };
    let finishing: Promise<void> | undefined;
    void (async () => {
      for (const step of steps) {
        await s.schedule(Promise.resolve(), `the person: ${step.step}`);
        // The question is in front of the window.
        await question;
        await act[step.step](step);
      }
      if (begins.ends) finishing = documents.finish();
    })();

    /** What any other program finds, after every single step; and the folder is watched. */
    let seen = bytes();
    const look = () => {
      const found = bytes();
      const text = found?.toString();
      if (text !== undefined && !now.halfway) {
        if (now.inPlace) expect(text.length).toBeGreaterThan(0);
        else expect([...now.meant]).toContain(text);
        const marks = marksOf(text);
        for (const mark of marks) {
          theirs.add(mark);
          sneaked.delete(mark);
        }
        if (!now.inPlace)
          for (const mark of theirs)
            if (!writtenOver.has(mark) && !sneaked.has(mark) && !toBeTold.has(mark))
              expect(marks).toContain(mark);
      }
      if (found && seen ? found.equals(seen) : found === seen) return;
      // Letters that are not UTF-8 are left alone by everybody but other programs.
      if (seen?.includes(0xe9)) expect(found).toEqual(wroteLast);
      seen = found;
      void s.schedule(Promise.resolve(), 'the change is noticed').then(() => {
        void documents.reloadIfChanged(doc);
        void other.documents.reloadIfChanged(theirDoc);
      });
    };
    /** Until nothing is left to do. */
    const settle = async () => {
      const quiet = () => new Promise((resolve) => setImmediate(resolve));
      await quiet();
      for (let waited = 0; ;) {
        while (s.count() > 0) {
          await s.waitOne();
          await quiet();
          look();
          if (!source?.unsent()) erasing.clear();
          for (const word of returning) {
            if (erasing.has(word) || !source?.text().includes(word)) continue;
            returning.delete(word);
            kept.add(word);
          }
        }
        // Nothing else happens, so time passes.
        const [limit] = limits;
        // A person who opens the file again and again would wait for ever.
        const isEnough = now.hung && ++waited > 30;
        if (limit && !isEnough) {
          limits.delete(limit[0]);
          limit[1]();
        } else {
          if (!limit) expect(unanswered).toBe(0);
          if (!now.hung) break;
          answer();
        }
        await quiet();
      }
      const file = inFile();
      return {
        editor: source!.text(),
        host: inLf(doc.getText()),
        file: file === undefined ? undefined : inLf(file),
        marked,
      };
    };
    const before = await settle();
    expect([...sneaked, ...toBeTold]).toEqual([]);
    // Another program's text is kept out only by something the person changed.
    expect(doc.changedElsewhere && !doc.hasOwnChanges && !doc.isMissing).toBe(false);
    const files = () => fs.readdirSync(run);
    if (begins.ends) {
      await finishing;
      expect(files().filter((name) => name !== 'main.tex')).toEqual([]);
    }
    const isLatin1 = bytes()?.includes(0xe9) ?? false;
    let after = before;
    if (!begins.ends && doc.isLossy && doc.hasOwnChanges) {
      // Typed as Latin-1 came in: never written, whatever the file has by now, and never dropped.
      const there = bytes();
      now.failing = { write: false, read: false };
      now.sneaks.length = 0;
      void save();
      after = await settle();
      if (there) expect(bytes()).toEqual(there);
      expect(after).toEqual({ ...before, file: after.file, marked: true });
    } else if (!begins.ends && !isLatin1) {
      now.failing = { write: false, read: false };
      now.sneaks.length = 0;
      answers.splice(0, Infinity, ...Array<WhoseText>(9).fill('mine'));
      void save();
      after = await settle();
      const eols = [...new Set(inFile()!.match(/\r?\n/g))];
      if (ending) expect(inFile()!.startsWith(ORDER_MARK)).toBe(ending.marked);
      // Of a half that was empty for long, the person may have chosen a text without any line.
      if (eols.length > 0) expect(eols).toEqual([ending?.eol ?? eols[0]]);
      expect(files()).toEqual(['main.tex']);
      expect(after).toEqual({
        editor: before.editor,
        host: before.editor,
        file: before.editor,
        marked: false,
      });
    }
    for (const stop of heard) stop();
    source!.off();
    documents['close'](doc);
    other.documents['close'](theirDoc);
    if (begins.ends) {
      windows.mine.dispose();
      windows.mine = undefined;
    }
    // So that nothing is left to clear up after many orders, which would take long.
    fs.rmSync(run, { recursive: true, force: true });
    return { before, kept, either: new Set([...either, ...dropped]), frames };
  }

  it('keeps the person’s words and every other program’s change, and the file whole at any moment', async () => {
    slowDrive();
    const eol = fc.constantFrom('\n' as const, '\r\n' as const);
    const step: fc.Arbitrary<Step> = fc.record({
      step: fc.constantFrom(...STEPS),
      where: fc.nat(2),
      inPlace: fc.boolean(),
      slowly: fc.boolean(),
      shorter: fc.boolean(),
      eol,
      marked: fc.boolean(),
    });
    const begins: fc.Arbitrary<Start> = fc.record({
      eol,
      marked: fc.boolean(),
      locked: fc.nat(3).map((n) => n === 0),
      ends: fc.nat(5).map((n) => n === 0),
    });
    const answer = fc.constantFrom<WhoseText[]>('mine', 'theirs', 'later');
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(step, { minLength: 1, maxLength: 12 }),
        fc.array(answer, { minLength: 3, maxLength: 6 }),
        begins,
        async (s, steps, answers, start) => {
          const { before, kept, either, frames } = await live(s, steps, answers, start);
          const text = before.editor;
          // Every word the person has, once, and nothing of the rest lost. What may be there or
          // not is taken out first.
          const sure = without(either, text);
          expect(wordsOf(sure).sort()).toEqual(
            [...kept].filter((word) => !either.has(word)).sort(),
          );
          expect([...frames]).toContain(frameOf(sure));
          // The host has that text too, marked as unsaved exactly when the file has another.
          expect(before).toEqual({ ...before, host: text, marked: before.file !== text });
        },
      ),
      // Told at once: looking for a shorter order can take longer than the test may.
      { numRuns: 300, endOnFailure: true, timeout: 10_000 },
    );
  });
});
