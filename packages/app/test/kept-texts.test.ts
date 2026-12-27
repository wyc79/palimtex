/**
 * A text kept of a file (0.2): opened from Compare with, read beside the file as it is now with
 * what differs marked, and put back into it as one change ⌘Z takes back, saved as any other. The
 * host as a window has it, on a paper in a folder others write to; Source by its own state.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import { ChangeSet, EditorState, Text, type Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  addCheckpoint,
  changeDisplayName,
  createComment,
  initProject,
  keepFileText,
  keptTextName,
  listKeptTexts,
  nameHere,
  readKeptText,
  type KeptTextFrom,
} from '@palimtex/core';
import { Uri, uriToDto } from '../src/host/vscode/types.js';
import {
  HostMethods,
  WorkbenchMethods,
  type DocAttachResult,
  type DocUpdatesParams,
  type KeptBeforePutBack,
  type KeptTextDto,
  type PaperDto,
  type PaperVersionDto,
  type WhoseText,
} from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import { editorKeys } from '../src/workbench/editor-keys.js';
import {
  keptMarks,
  markedText,
  putBack,
  putBackChange,
  saysMarks,
} from '../src/workbench/kept-text-rules.js';
import { PaperPanel, type PaperPanelDeps } from '../src/workbench/paper-panel.js';
import { sourceHistory } from '../src/workbench/source-history.js';
import { paperViewOf } from '../src/workbench/views.js';
import { type FakeElement, fakeGlobals } from './support/fake-page.js';
import { windowHost } from './support/window-host.js';

const CHAPTER = 'chapters/kettle.tex';
const MAIN = [
  '\\documentclass{article}',
  '\\usepackage{biblatex}',
  '\\addbibresource{refs.bib}',
  '\\begin{document}',
  '\\input{chapters/kettle}',
  '\\printbibliography',
  '\\end{document}',
  '',
].join('\n');
const NOW = 'The kettle boiled at noon.\n\nThe last cup was cold.\n';
const KEPT = 'The slow kettle boiled at noon.\n\nThe last cup was warm.\n';
const SYSTEM = { kind: 'system', name: 'palimtex' } as const;

let folder: string;
let host: ReturnType<typeof windowHost>;
let rpc: RpcEndpoint;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kept-'));
  fs.mkdirSync(path.join(folder, 'chapters'));
  fs.writeFileSync(path.join(folder, 'main.tex'), MAIN);
  fs.writeFileSync(path.join(folder, CHAPTER), NOW);
  fs.writeFileSync(path.join(folder, 'refs.bib'), '@misc{tea,\n  title = {On tea}\n}\n');
  initProject(folder, { rootTex: 'main.tex' });
  const [hostEnd, pageEnd] = memoryTransportPair();
  host = windowHost(folder, hostEnd);
  rpc = new RpcEndpoint(pageEnd);
});
afterEach(() => {
  host.dispose();
  vi.unstubAllGlobals();
  fs.rmSync(folder, { recursive: true, force: true });
});

const at = (file: string) => path.join(folder, ...file.split('/'));
const onDisk = (file = CHAPTER) => fs.readFileSync(at(file), 'utf8');

async function keep(
  text: string | Buffer,
  file = CHAPTER,
  from: KeptTextFrom = 'other-program',
): Promise<string> {
  const now = new Date(2026, 10, 20, 9, 5);
  const kept = await keepFileText(folder, SYSTEM, {
    file: at(file),
    data: Buffer.from(text as string),
    name: keptTextName(file, from, now),
    now,
  });
  return kept!.checkpointId;
}

const read = (id: string, document = 'main.tex') =>
  rpc.request<KeptTextDto>(HostMethods.keptText, { document, id });
const makeRoom = (id: string) =>
  rpc.request<KeptBeforePutBack>(HostMethods.keptTextMakeRoom, { document: 'main.tex', id });

/** Source on a file, by its state and keys, as text-editor.ts has it. */
async function source(file: string) {
  const uri = uriToDto(Uri.file(at(file)));
  const doc = await rpc.request<DocAttachResult>(HostMethods.docAttach, { uri });
  host.documents.retain(host.documents.get(Uri.file(at(file)))!);
  let state = EditorState.create({
    doc: Text.of(doc.lines),
    extensions: [collab({ startVersion: doc.version }), sourceHistory],
  });
  const push = () =>
    rpc.request(HostMethods.docPush, {
      uri,
      version: getSyncedVersion(state),
      updates: sendableUpdates(state).map(({ clientID, changes }) => ({
        clientID,
        changes: changes.toJSON() as unknown,
      })),
    });
  rpc.on(WorkbenchMethods.docUpdates, ({ uri: of, version, updates }: DocUpdatesParams) => {
    if (of.path !== uri.path) return;
    const fresh = updates
      .slice(getSyncedVersion(state) - version)
      .map(({ clientID, changes }) => ({ clientID, changes: ChangeSet.fromJSON(changes) }));
    if (fresh.length > 0) state = receiveUpdates(state, fresh).state;
  });
  const dispatch = (tr: Transaction) => {
    state = tr.state;
    void push();
  };
  return {
    uri,
    text: () => state.doc.toString(),
    type: (words: string) =>
      dispatch(state.update({ changes: { from: 0, insert: words }, userEvent: 'input.type' })),
    replaceText(before: readonly string[], after: readonly string[]) {
      const change = putBackChange(state, before, after);
      if (change) dispatch(change);
      return change !== undefined;
    },
    async undo() {
      const bound = editorKeys(() => undefined).filter(({ key }) => key === 'Mod-z');
      const view = {
        get state() {
          return state;
        },
        dispatch,
      };
      expect(bound.some(({ run }) => run?.(view as never))).toBe(true);
      await push();
    },
  };
}

/** Press Put This Text Back, with Source as the window opens it. */
async function pressPutBack(
  id: string,
  file = CHAPTER,
  opened?: Awaited<ReturnType<typeof source>>,
) {
  const inSource = opened ?? (await source(file));
  const done = await putBack({
    file,
    makeRoom: () => makeRoom(id),
    openSource: () => Promise.resolve(inSource),
    save: async (uri) => (await rpc.request<boolean>(HostMethods.docSave, { uri })) === true,
  });
  return { done, inSource };
}

describe('a kept text is read beside its file', () => {
  it('said to be a kept text of that file, whose and from when, and only to be read', async () => {
    const said: Record<KeptTextFrom, string> = {
      'other-program': 'what another program wrote in it,',
      typed: 'what was typed here and not saved,',
      replaced: 'what it had before a kept text was put back,',
      'before-accept':
        'what it had before an accept that PalimTeX could not tell whether to undo, kept',
      'with-accept':
        'what it had when PalimTeX could not tell whether to undo an accept in it, kept',
      'replaced-file': 'what it was before another file took its place, kept',
    };
    for (const from of Object.keys(said) as KeptTextFrom[]) {
      const kept = await read(await keep(KEPT, CHAPTER, from));
      expect(kept).toMatchObject({ file: CHAPTER, now: NOW.split('\n') });
      expect(kept.name).toMatch(/^kettle\.tex as .*, 2026-11-20 09:05/);
      expect(kept.whyNot).toBeUndefined();
      expect(kept.text).toMatchObject({
        lines: KEPT.split('\n'),
        languageId: 'latex',
        whyReadOnly: `This is a kept text of kettle.tex: ${said[from]} on 2026-11-20 at 09:05. It is not the file itself and can only be read and copied.`,
      });
    }
  });

  it('kept on another computer it says whose, above it and on the left', async () => {
    const here = process.env[MACHINE_DIR_ENV];
    const id = await keep(KEPT, CHAPTER, 'typed');
    const listed = async () =>
      (await rpc.request<PaperDto>(HostMethods.readPaper, { root: folder })).documents[0]!.versions;
    expect(await listed()).toMatchObject([{ against: id, isKeptText: true }]);
    expect((await listed())[0]).not.toHaveProperty('keptBy');
    try {
      process.env[MACHINE_DIR_ENV] = path.join(folder, '.computers', 'other');
      expect((await read(id)).text.whyReadOnly).toContain(
        ': what was typed on another computer and not saved, on 2026-11-20',
      );
      expect(await listed()).toMatchObject([{ against: id, keptBy: 'another computer' }]);
      process.env[MACHINE_DIR_ENV] = here;
      createComment(
        folder,
        { kind: 'human', name: nameHere(folder) },
        { body: 'Here.', anchor: { relPath: CHAPTER, from: 0, to: 3 } },
      );
      changeDisplayName(folder, 'Ann');
      process.env[MACHINE_DIR_ENV] = path.join(folder, '.computers', 'other');
      expect((await read(id)).text.whyReadOnly).toContain(
        ': what was typed on Ann’s computer and not saved, on 2026-11-20',
      );
      expect(await listed()).toMatchObject([{ against: id, keptBy: 'Ann' }]);
    } finally {
      process.env[MACHINE_DIR_ENV] = here;
      fs.rmSync(path.join(here!, 'display-name'), { force: true });
    }
  });

  it('as the file is here now: with what is typed and not saved, then as another program wrote it', async () => {
    const id = await keep(KEPT);
    const inSource = await source(CHAPTER);
    inSource.type('Not saved. ');
    expect((await read(id)).now!.join('\n')).toBe(`Not saved. ${NOW}`);
    await rpc.request(HostMethods.docRevert, { uri: inSource.uri });
    fs.writeFileSync(at(CHAPTER), 'Theirs.\n');
    await host.documents.reloadIfChanged(host.documents.get(Uri.file(at(CHAPTER)))!);
    expect((await read(id)).now!.join('\n')).toBe('Theirs.\n');
  });

  it('marked where the two differ, a bibliography under biblatex too; a copy has only its own words', () => {
    const marks = keptMarks(NOW, KEPT);
    expect(marks.map(({ from, to, gone }) => [KEPT.slice(from, to), gone])).toEqual([
      ['slow ', ''],
      ['warm', 'cold'],
    ]);
    const bib = '@misc{tea,\n  title = {On tea}\n}\n';
    const [more] = keptMarks(bib, bib.replace('On tea', 'On green tea'));
    expect(more).toMatchObject({ gone: '' });
    const state = EditorState.create({ doc: KEPT, extensions: markedText(marks) });
    const drawn: [number, number, boolean][] = [];
    for (const set of state.facet(EditorView.decorations))
      if (typeof set !== 'function')
        set.between(0, KEPT.length, (from, to, { spec }) => {
          drawn.push([from, to, (spec as { widget?: unknown }).widget !== undefined]);
        });
    expect(drawn).toEqual([
      [4, 9, false],
      [KEPT.indexOf('warm'), KEPT.indexOf('warm'), true],
      [KEPT.indexOf('warm'), KEPT.indexOf('warm') + 4, false],
    ]);
    expect(state.doc.toString()).toBe(KEPT);
    expect([0, 1, 2].map((places) => saysMarks(places, CHAPTER))).toEqual([
      'kettle.tex has this text now.',
      '1 place differs from kettle.tex as it is now:',
      '2 places differ from kettle.tex as it is now:',
    ]);
  });

  it('the marks tell the file’s text from the kept one, whatever the two are', () => {
    const words = fc
      .array(fc.constantFrom('tea', 'cup', ' ', '\n', 'é', '\u{1F375}'), { maxLength: 30 })
      .map((parts) => parts.join(''));
    fc.assert(
      fc.property(words, words, (now, kept) => {
        let file = '';
        let from = 0;
        for (const mark of keptMarks(now, kept)) {
          file += kept.slice(from, mark.from) + mark.gone;
          from = mark.to;
        }
        expect(file + kept.slice(from)).toBe(now);
      }),
    );
  });

  it('not offered to be put back, with the reason, where the file cannot be changed', async () => {
    const id = await keep(KEPT);
    fs.writeFileSync(at(CHAPTER), Buffer.from('Th\xe9.\n', 'latin1'));
    const latin = await read(id);
    expect(latin.whyNot).toMatch(/^kettle\.tex can only be read here\. It is not saved as UTF-8/);
    expect(await makeRoom(id)).toEqual({ whyNot: latin.whyNot });
    fs.rmSync(at(CHAPTER));
    const gone = await read(id);
    expect(gone.now).toBeUndefined();
    expect(gone.whyNot).toMatch(/^There is no kettle\.tex in the paper now/);
    expect(await makeRoom(id)).toEqual({ whyNot: gone.whyNot });
    fs.writeFileSync(at(CHAPTER), NOW);
    const misread = await read(await keep(Buffer.from('Th\xe9.\n', 'latin1')));
    expect(misread.whyNot).toMatch(/^This text cannot be put back: it was not saved as UTF-8/);
    expect(listKeptTexts(folder)).toHaveLength(2);
  });

  it('one that is not here, or is a checkpoint of the whole paper, says so', async () => {
    const id = await keep(KEPT);
    addCheckpoint(folder, { kind: 'human', name: 'mira' }, { name: 'Sent' });
    await expect(read('Sent')).rejects.toThrow('not a kept text of one file');
    fs.rmSync(at('palimtex/snapshots/blobs'), { recursive: true });
    await expect(read(id)).rejects.toThrow('It may still be on its way from another computer');
  });
});

describe('Put This Text Back', () => {
  it('puts it in the file and saves it, the text it had kept first; ⌘Z takes it back whole', async () => {
    const id = await keep(KEPT);
    const { done, inSource } = await pressPutBack(id);
    expect([done, onDisk()]).toEqual([{ saved: true }, KEPT]);
    const [replaced] = listKeptTexts(folder);
    expect(replaced).toMatchObject({ file: CHAPTER, from: 'replaced' });
    expect(readKeptText(folder, replaced!.id).bytes.toString()).toBe(NOW);

    await inSource.undo();
    expect(inSource.text()).toBe(NOW);
    expect(await rpc.request(HostMethods.docSave, { uri: inSource.uri })).toBe(true);
    expect(onDisk()).toBe(NOW);
  });

  it('is undone by putting back the text it replaced, listed under Compare with', async () => {
    const { inSource } = await pressPutBack(await keep(KEPT));
    const { documents } = await rpc.request<PaperDto>(HostMethods.readPaper, { root: folder });
    const [newest] = documents[0]!.versions;
    expect(newest).toMatchObject({ isKeptText: true });
    expect(newest!.name).toMatch(/^kettle\.tex as it was before a kept text was put back, /);
    const { done } = await pressPutBack(newest!.against, CHAPTER, inSource);
    expect([done, onDisk()]).toEqual([{ saved: true }, NOW]);
  });

  it('keeps what was typed and not saved too, and the file’s own form: its mark and line ends', async () => {
    fs.writeFileSync(at(CHAPTER), `\uFEFF${NOW.replaceAll('\n', '\r\n')}`);
    const inSource = await source(CHAPTER);
    inSource.type('Not saved. ');
    const { done } = await pressPutBack(await keep(KEPT), CHAPTER, inSource);
    expect(done).toEqual({ saved: true });
    expect(onDisk()).toBe(`\uFEFF${KEPT.replaceAll('\n', '\r\n')}`);
    const [replaced] = listKeptTexts(folder);
    expect(readKeptText(folder, replaced!.id).bytes.toString()).toBe(
      `\uFEFFNot saved. ${NOW.replaceAll('\n', '\r\n')}`,
    );
  });

  it('a change another program made meanwhile: what it wrote makes room, or the person is asked', async () => {
    const id = await keep(KEPT);
    const inSource = await source(CHAPTER);
    fs.writeFileSync(at(CHAPTER), 'Theirs, before.\n');
    expect((await pressPutBack(id, CHAPTER, inSource)).done).toEqual({ saved: true });
    expect(readKeptText(folder, listKeptTexts(folder)[0]!.id).bytes.toString()).toBe(
      'Theirs, before.\n',
    );

    // Written after the text was put in and before it is saved.
    const asked: string[] = [];
    rpc.handle(WorkbenchMethods.docWhoseText, (): WhoseText => {
      asked.push(onDisk());
      return 'later';
    });
    const other = await keep('Another one.\n');
    const done = await putBack({
      file: CHAPTER,
      makeRoom: () => makeRoom(other),
      openSource: () => Promise.resolve(inSource),
      save: async (uri) => {
        fs.writeFileSync(at(CHAPTER), 'Theirs, after.\n');
        return (await rpc.request<boolean>(HostMethods.docSave, { uri })) === true;
      },
    });
    expect([done, asked]).toEqual([{ saved: false }, ['Theirs, after.\n']]);
    expect([onDisk(), inSource.text()]).toEqual(['Theirs, after.\n', 'Another one.\n']);
  });

  it('one changed between the two steps is kept again as it is then, and is not raced for ever', async () => {
    const id = await keep(KEPT);
    const inSource = await source(CHAPTER);
    let changes = 1;
    const changing = {
      ...inSource,
      replaceText(before: readonly string[], after: readonly string[]) {
        if (changes-- > 0) inSource.type(`Typed ${changes}. `);
        return inSource.replaceText(before, after);
      },
    };
    expect((await pressPutBack(id, CHAPTER, changing)).done).toEqual({ saved: true });
    expect(onDisk()).toBe(KEPT);
    expect(readKeptText(folder, listKeptTexts(folder)[0]!.id).bytes.toString()).toBe(
      `Typed 0. ${NOW}`,
    );
    changes = 100;
    const { done } = await pressPutBack(await keep(NOW), CHAPTER, changing);
    expect(done).toEqual({
      whyNot:
        'kettle.tex was not changed: another program keeps changing it. Try again in a moment.',
    });
  });

  it('changes nothing where the text is there already, or the present one could not be kept', async () => {
    const same = await keep(NOW);
    expect(await makeRoom(same)).toEqual({ whyNot: 'kettle.tex has this text already.' });
    const id = await keep(KEPT);
    fs.writeFileSync(at('main.tex'), MAIN.replace('\\input{chapters/kettle}', 'No chapter.'));
    expect(await makeRoom(id)).toEqual({
      whyNot:
        'kettle.tex was not changed: the text it has now would be lost, as it could not be kept first. No document of the paper reads kettle.tex now. To use the kept text, copy it from here.',
    });
    expect([onDisk(), listKeptTexts(folder).length]).toEqual([NOW, 2]);
  });
});

describe('in the window', () => {
  it('a kept text under Compare with opens as text, its file, whose it is and when all said', () => {
    for (const [name, value] of Object.entries(fakeGlobals())) vi.stubGlobal(name, value);
    const opened: string[][] = [];
    const nothing = () => undefined;
    const panel = new PaperPanel({
      ...{ folder: { name: 'paper', path: '/paper' }, fsPathOf: String, showPlace: nothing },
      ...{ openFile: nothing, saveVersion: nothing, revealInOs: nothing, goToFile: nothing },
      ...{ files: () => Promise.resolve({ files: [], left: {} }), newNote: nothing },
      ...{ newFile: nothing, addNotes: nothing, paperMenu: nothing, shortcut: String },
      compareWith: (...to) => void opened.push(['pdf', ...to.map(String)]),
      openKeptText: (...which) => void opened.push(['text', ...which]),
    } satisfies PaperPanelDeps);
    const name = 'kettle.tex as another program wrote it, 2026-11-20 09:05';
    const versions: PaperVersionDto[] = [
      { kind: 'checkpoint', against: 'CKP-002', name, savedAt: '2026-11-20', isKeptText: true },
      { kind: 'checkpoint', against: 'CKP-001', name: 'Sent', savedAt: '2026-11-19' },
      {
        ...{ kind: 'checkpoint', against: 'CKP-003', name: 'kettle.tex as typed here, not saved' },
        ...{ savedAt: '2026-11-18', isKeptText: true, keptBy: 'Ann' },
      },
    ];
    // A picture is no text to be read: the extension opens it, and puts it back (KF-D158 v14).
    const plot = 'plot.png as it was before another file took its place, 2026-11-21 10:00';
    const picture: PaperVersionDto = {
      kind: 'checkpoint',
      against: 'CKP-004',
      name: plot,
      savedAt: '2026-11-21',
      isKeptFile: true,
    };
    const none = { texFiles: [], unused: [], notes: [], notesFolder: '' };
    const document = { path: 'main.tex', role: 'main', contents: [], files: [], figures: [] };
    const show = (listed: PaperVersionDto[]) =>
      panel.setPaper({
        ...none,
        setUp: true,
        documents: [
          { ...document, bibliographies: [], versions: listed } as PaperDto['documents'][number],
        ],
      });
    show(versions);
    const row = (label: string) =>
      (panel.element as unknown as FakeElement)
        .querySelectorAll('.row')
        .find(({ textContent }) => textContent.startsWith(label))!;
    // Not cut off, and no second day beside its own.
    expect(row('kettle.tex').textContent).toBe(name);
    expect(row('kettle.tex').classList.contains('kept-text')).toBe(true);
    // One of another computer with whose that is.
    const theirs = 'kettle.tex as typed here, not saved · Ann';
    expect(row(theirs).textContent).toBe(theirs);
    row('kettle.tex').click();
    row('Sent').click();
    expect(opened).toEqual([
      ['text', 'main.tex', 'CKP-002'],
      ['pdf', 'main.tex', 'CKP-001'],
    ]);
    show([picture]);
    expect(row('plot.png').textContent).toBe(plot);
    row('plot.png').click();
    expect(opened.at(-1)).toEqual(['pdf', 'main.tex', 'CKP-004']);
  });

  it('is no view of the paper: the switch shows none, and closing it goes back', () => {
    const uri = { scheme: 'palimtex-kept', authority: 'CKP-001', path: '/main.tex/a.tex' };
    expect(paperViewOf({ kind: 'keptText', uri: { ...uri, query: '', fragment: '' } })).toBe(
      undefined,
    );
  });
});
