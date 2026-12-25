/**
 * Text changed while its file is being written: it is unsaved until a save has it, in the host's
 * documents and in the page (the unsaved mark, what closing a view or the window asks).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ChangeSet } from '@codemirror/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Position, Range, Uri, WorkspaceEdit, uriToDto } from '../src/host/vscode/types.js';
import { HostMethods, type WebviewCreateParams } from '../src/shared/protocol.js';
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

/** Writes of the paper take as long as the test says, as on a slow drive. */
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
      panel: { edited: nothing, reveal: nothing } as unknown as PaperPanel,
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
