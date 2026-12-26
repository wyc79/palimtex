/**
 * ⌘Z and ⌘Y in Source and in a note (KF D133): back through saves, and only the person's own
 * changes, around what others wrote. The editor's own state and keys, a collab client of a
 * window's host as in the app, on files in a folder others write to.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import { replaceAll, replaceNext, setSearchQuery } from '@codemirror/search';
import {
  ChangeSet,
  EditorSelection,
  EditorState,
  Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptRevisions, initProject, makeOp, proposeRevisions } from '@palimtex/core';
import { Uri, uriToDto } from '../src/host/vscode/types.js';
import { HostMethods, WorkbenchMethods, type DocUpdatesParams } from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import { editorKeys } from '../src/workbench/editor-keys.js';
import { sourceFind, sourceQuery } from '../src/workbench/find-in-source.js';
import { hasJumped, sourceCursor } from '../src/workbench/source-cursor.js';
import { sourceHistory } from '../src/workbench/source-history.js';
import { windowHost } from './support/window-host.js';

const PAPER = [
  '\\documentclass{article}',
  '\\begin{document}',
  'The slow kettle boiled over at noon.',
  '',
  'Every station was timed twice by the same person.',
  '',
  'The last cup was cold.',
  '\\end{document}',
  '',
].join('\n');

let folder: string;
let host: ReturnType<typeof windowHost>;
let rpc: RpcEndpoint;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-source-undo-'));
  const [hostEnd, pageEnd] = memoryTransportPair();
  host = windowHost(folder, hostEnd);
  rpc = new RpcEndpoint(pageEnd);
});
afterEach(() => {
  host.dispose();
  fs.rmSync(folder, { recursive: true, force: true });
});

/** A file open in Source (a note is the same editor), as the person and the folder have it. */
async function source(name: string, text = PAPER) {
  const file = path.join(folder, name);
  fs.writeFileSync(file, text);
  const uri = Uri.file(file);
  const doc = await host.documents.open(uri);
  host.documents.retain(doc);
  let state = EditorState.create({
    doc: doc.cmText,
    extensions: [
      collab({ startVersion: doc.collabVersion }),
      sourceCursor,
      sourceHistory,
      sourceFind,
      EditorState.allowMultipleSelections.of(true),
    ],
  });
  /** The unsaved mark, each time the window is told. */
  const marks: boolean[] = [];
  rpc.on(WorkbenchMethods.docDirty, ({ dirty }: { dirty: boolean }) => void marks.push(dirty));
  rpc.on(WorkbenchMethods.docUpdates, ({ uri: of, version, updates }: DocUpdatesParams) => {
    if (of.path !== uri.path) return;
    const received = updates
      .slice(getSyncedVersion(state) - version)
      .map(({ clientID, changes }) => ({ clientID, changes: ChangeSet.fromJSON(changes) }));
    if (received.length > 0) state = receiveUpdates(state, received).state;
  });
  const view = {
    get state() {
      return state;
    },
    dispatch: (given: Transaction | TransactionSpec) => {
      const tr = given instanceof Transaction ? given : state.update(given);
      state = tr.state;
      // As the window tells the host (`TextEditorEvents.jumped`).
      if (hasJumped(tr)) rpc.notify(HostMethods.movedOn);
    },
  };
  /** Later than anything typed so far, for words that take a while. */
  let clock = Date.now();
  const places = (words: string) => {
    const from = state.doc.toString().indexOf(words);
    if (from < 0) throw new Error(`not in the text: ${words}`);
    return { from, to: from + words.length };
  };
  const self = {
    marks,
    uri: uriToDto(uri),
    isLatex: name.endsWith('.tex'),
    text: () => state.doc.toString(),
    selected: () => state.sliceDoc(state.selection.main.from, state.selection.main.to),
    onDisk: () => fs.readFileSync(file, 'utf8'),
    isDirty: () => doc.isDirty,
    close: () => host.documents.release(doc),
    /** Words chosen and others typed for them, key by key. */
    type(words: string, typed: string) {
      state = state.update({
        selection: { anchor: places(words).from, head: places(words).to },
      }).state;
      self.goOn(typed);
    },
    /** The cursor put before some words. */
    place(words: string) {
      state = state.update({ selection: { anchor: places(words).from } }).state;
    },
    goOn(typed: string) {
      for (const key of typed) {
        const edit = state.replaceSelection(key);
        view.dispatch(state.update(edit, { userEvent: 'input.type' }));
      }
    },
    /** Replace or Replace all pressed in the find box, with these words in it. */
    replace(words: string, by: string, which: 'one' | 'all', regexp = false) {
      const options = { matchCase: false, regexp, wholeWords: false, replace: by };
      const query = sourceQuery(words, options, self.isLatex);
      view.dispatch({ effects: setSearchQuery.of(query) });
      (which === 'one' ? replaceNext : replaceAll)(view as never);
    },
    /** The next match gone to in the find box. */
    goToMatch(words: string) {
      const { from, to } = places(words);
      view.dispatch({ selection: { anchor: from, head: to }, userEvent: 'select.search' });
    },
    /** The same words chosen in every place given, with a cursor in each. */
    selectAll(...words: string[]) {
      const ranges = words.map((one) => EditorSelection.range(places(one).from, places(one).to));
      state = state.update({ selection: EditorSelection.create(ranges) }).state;
    },
    allSelected: () => state.selection.ranges.map(({ from, to }) => state.sliceDoc(from, to)),
    /**
     * A word from an input method: its letters one by one, then the word chosen for them, as the
     * editor hears of it (`ms` between the letters, and before the choice).
     */
    compose(letters: string, word: string, [ms, choice]: [number, number]) {
      const { from } = state.selection.main;
      const put = (insert: string, to: number, event: string, at: number) =>
        view.dispatch(
          state.update({
            changes: { from, to, insert },
            selection: { anchor: from + insert.length },
            annotations: Transaction.time.of(at),
            userEvent: event,
          }),
        );
      const start = (clock += 10_000);
      [...letters].forEach((_, i) =>
        put(
          letters.slice(0, i + 1),
          from + i,
          i === 0 ? 'input.type.compose.start' : 'input.type.compose',
          start + i * ms,
        ),
      );
      const end = start + letters.length * ms + choice;
      put(word, from + letters.length, 'input.type.compose', end);
    },
    /** Undo and redo are the editor's own always: with nothing to do the key goes no further. */
    press(chord: 'Mod-z' | 'Mod-y' | 'Mod-Shift-z') {
      const bound = editorKeys(() => undefined).filter(({ key, mac }) => (mac ?? key) === chord);
      expect(bound.some(({ run }) => run?.(view as never))).toBe(true);
    },
    async reachHost() {
      for (let left = 5; sendableUpdates(state).length > 0; left--) {
        if (left === 0) throw new Error('What was typed is never confirmed');
        await rpc.request(HostMethods.docPush, {
          uri: uriToDto(uri),
          version: getSyncedVersion(state),
          updates: sendableUpdates(state).map(({ clientID, changes }) => ({
            clientID,
            changes: changes.toJSON() as unknown,
          })),
        });
      }
      expect(doc.getText().replace(/\r\n/g, '\n')).toBe(self.text());
    },
    async save() {
      await self.reachHost();
      await host.documents.save(doc);
      await rpc.request(HostMethods.docAttach, { uri: uriToDto(uri) });
    },
    /** Someone else writes the file: a co-author's pull, or a suggestion accepted. */
    async others(change: () => void) {
      change();
      await host.documents.reloadIfChanged(doc);
      await rpc.request(HostMethods.docAttach, { uri: uriToDto(uri) });
      expect(self.text()).toBe(self.onDisk().replace(/\r\n/g, '\n'));
    },
    rewrite: (...swaps: [string, string][]) =>
      self.others(() => {
        const now = swaps.reduce((all, [words, by]) => {
          expect(all).toContain(words);
          return all.replace(words, by);
        }, self.onDisk());
        fs.writeFileSync(file, now);
      }),
  };
  return self;
}

describe.each(['main.tex', 'notes.md'])('KF-D133 undo in %s', (name) => {
  it('v48: a pull that changes several places leaves one’s own changes to take back, in their places', async () => {
    const paper = await source(name);
    paper.type('slow', 'old');
    await paper.save();
    paper.type('cold', 'still warm');
    await paper.save();
    await paper.rewrite(
      ['The old', 'One old'],
      ['timed twice', 'timed three times'],
      ['cup was', 'cup of all was'],
    );
    const theirs = (text: string) =>
      text
        .replace(/The (slow|old)/, 'One $1')
        .replace('timed twice', 'timed three times')
        .replace('cup was', 'cup of all was');
    paper.press('Mod-z');
    expect(paper.text()).toBe(theirs(PAPER.replace('slow', 'old')));
    paper.press('Mod-z');
    expect(paper.text()).toBe(theirs(PAPER));
    paper.press('Mod-y');
    paper.press('Mod-Shift-z');
    const all = theirs(PAPER.replace('slow', 'old').replace('cold', 'still warm'));
    expect(paper.text()).toBe(all);
  });

  it('v54: words of one’s own that someone else rewrote are left as they wrote them', async () => {
    const paper = await source(name);
    paper.type('slow', 'old');
    await paper.save();
    paper.type('cold', 'still warm');
    await paper.save();
    await paper.rewrite(['still warm', 'lukewarm']);
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER.replace('cold', 'lukewarm'));
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER.replace('cold', 'lukewarm'));
  });

  it('v50: ⌘Z goes back through saves, with the unsaved mark right at each step', async () => {
    const paper = await source(name);
    const first = PAPER.replace('slow', 'old');
    const second = first.replace('cold', 'still warm');
    paper.type('slow', 'old');
    await paper.save();
    paper.type('cold', 'still warm');
    await paper.save();
    const steps: [Parameters<typeof paper.press>[0], string, boolean][] = [
      ['Mod-z', first, true],
      ['Mod-z', PAPER, true],
      ['Mod-y', first, true],
      ['Mod-y', second, false],
      ['Mod-z', first, true],
    ];
    paper.marks.length = 0;
    for (const [chord, text, unsaved] of steps) {
      paper.press(chord);
      await paper.reachHost();
      expect([chord, paper.text(), paper.isDirty()]).toEqual([chord, text, unsaved]);
    }
    // The window hears each change of the mark once.
    expect(paper.marks).toEqual([true, false, true]);
    await paper.save();
    expect([paper.onDisk(), paper.isDirty()]).toEqual([first, false]);
    paper.press('Mod-y');
    expect(paper.text()).toBe(second);
  });

  it('⌘Z takes back what was saved by itself, and that is saved by itself too (0.2, Saving by itself)', async () => {
    const paper = await source(name);
    /** The person clicks somewhere else, and the time for what they typed to arrive has passed. */
    const clickElsewhere = async () => {
      await paper.reachHost();
      const saves: (() => void)[] = [];
      host.savingByItself.later = (ms, act) => (ms < 1000 && saves.push(act), () => undefined);
      rpc.notify(HostMethods.movedOn);
      await rpc.request(HostMethods.docAttach, { uri: paper.uri });
      for (const save of saves) save();
      await vi.waitFor(() => expect(paper.onDisk()).toBe(paper.text()), 10_000);
      expect(paper.isDirty()).toBe(false);
    };
    const first = PAPER.replace('slow', 'old');
    paper.type('slow', 'old');
    await clickElsewhere();
    paper.type('cold', 'still warm');
    await clickElsewhere();
    expect(paper.onDisk()).toBe(first.replace('cold', 'still warm'));
    for (const text of [first, PAPER]) {
      paper.press('Mod-z');
      expect(paper.text()).toBe(text);
      await clickElsewhere();
      expect(paper.onDisk()).toBe(text);
    }
    paper.press('Mod-y');
    expect(paper.text()).toBe(first);
  });

  it('v73: a word typed over another is one step, also when they share a letter', async () => {
    const paper = await source(name);
    for (const [words, by] of [
      ['slow', 'wide'],
      ['kettle', 'eel'],
      ['at noon', 'an'],
    ] as const) {
      paper.type(words, by);
      expect(paper.text()).toBe(PAPER.replace(words, by));
      paper.press('Mod-z');
      expect([paper.text(), paper.selected()]).toEqual([PAPER, words]);
    }
  });

  it('v74: a word from an input method is one step, however long choosing it takes', async () => {
    const paper = await source(name);
    paper.place('kettle');
    paper.compose('nihao', '\u4f60\u597d', [700, 900]);
    paper.compose('shu', '\u4e66', [80, 2000]);
    const first = PAPER.replace('kettle', '\u4f60\u597dkettle');
    expect(paper.text()).toBe(first.replace('\u597d', '\u597d\u4e66'));
    paper.press('Mod-z');
    expect(paper.text()).toBe(first);
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER);
    paper.press('Mod-y');
    expect(paper.text()).toBe(first);
  });

  it('v75: ⌘Z after typing with several cursors gives every one back', async () => {
    const paper = await source(name);
    paper.selectAll('slow', 'cold');
    paper.goOn('new');
    expect(paper.text()).toBe(PAPER.replace('slow', 'new').replace('cold', 'new'));
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER);
    expect(paper.allSelected()).toEqual(['slow', 'cold']);
  });

  it('v83: a line a co-author puts under a paragraph is shown where it is, with nothing unsaved', async () => {
    const lines = ['Both times agreed.', '% check this', '\\item Half a cup.'];
    const papers = lines.flatMap((line) => ['\n', '\r\n'].map((eol) => ({ line, eol })));
    for (const [i, { line, eol }] of papers.entries()) {
      const paper = await source(`${i}-${name}`, PAPER.replace(/\n/g, eol));
      paper.type('kettle', 'pot');
      await paper.save();
      paper.marks.length = 0;
      const { length } = 'the same person.';
      const own = paper.onDisk();
      const at = own.indexOf('the same person.') + length;
      const pulled = `${own.slice(0, at)}${eol}${line}${own.slice(at)}`.replace('cold', 'lukewarm');
      // The page shows the file as it is now (checked by `others`).
      await paper.others(() => fs.writeFileSync(path.join(folder, `${i}-${name}`), pulled));
      expect([paper.isDirty(), paper.marks.includes(true)]).toEqual([false, false]);
      await paper.save();
      expect(paper.onDisk()).toBe(pulled);
      paper.press('Mod-z');
      expect(paper.text()).toBe(pulled.replace(/\r\n/g, '\n').replace('pot', 'kettle'));
    }
  });

  it('v95: ⌘Z after a co-author moved an equation past one’s paragraph takes back one’s own word, not theirs', async () => {
    const equation = '\\begin{equation}\n  y = a x + b\n\\end{equation}';
    const own = 'The slow kettle boiled over at noon, and nobody in the station had seen it do so.';
    const parts = (...middle: string[]) =>
      ['We timed every cup.', ...middle, 'That is all.', ''].join('\n\n');
    for (const [i, next] of ['The first cup was cold.', 'Nobody drank it.'].entries()) {
      const paper = await source(`${i}-${name}`, parts(equation, own, 'Nobody drank it.'));
      paper.type('timed', 'clocked');
      await paper.save();
      paper.type('slow', 'first');
      await paper.save();
      const pulled = (words: string) =>
        parts(own.replace('slow', words), equation, next).replace('timed', 'clocked');
      await paper.others(() =>
        fs.writeFileSync(path.join(folder, `${i}-${name}`), pulled('first')),
      );
      paper.press('Mod-z');
      await paper.save();
      expect(paper.onDisk()).toBe(pulled('slow'));
      paper.press('Mod-z');
      expect(paper.text()).toBe(pulled('slow').replace('clocked', 'timed'));
    }
  });

  it('Replace and Replace all are the person’s typing: unsaved, and one step each for ⌘Z', async () => {
    const paper = await source(name);
    paper.replace('the', 'a $1', 'one'); // goes to the first
    expect(paper.text()).toBe(PAPER);
    expect(paper.selected()).toBe('The');
    paper.replace('the', 'a $1', 'one');
    const one = PAPER.replace('The slow', 'a $1 slow');
    expect(paper.text()).toBe(one);
    expect(paper.selected()).toBe('the');
    await paper.reachHost();
    expect([paper.isDirty(), paper.onDisk()]).toEqual([true, PAPER]);
    paper.replace('the', '\\textbf{b}', 'all');
    const all = one.replace(/the/gi, () => '\\textbf{b}');
    expect(paper.text()).toBe(all);
    await paper.save();
    expect([paper.isDirty(), paper.onDisk()]).toEqual([false, all]);

    paper.press('Mod-z');
    expect(paper.text()).toBe(one);
    await paper.reachHost();
    expect(paper.isDirty()).toBe(true);
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER);
    paper.press('Mod-y');
    paper.press('Mod-y');
    expect(paper.text()).toBe(all);
  });

  it('Replace is saved by itself once one goes on to the next match, and finding is no typing', async () => {
    const paper = await source(name);
    /** Time enough for a save by itself, if the person went somewhere else. */
    const pass = async () => {
      await paper.reachHost();
      await rpc.request(HostMethods.docAttach, { uri: paper.uri });
      const due = saves.splice(0);
      for (const save of due) save();
      return due.length;
    };
    const saves: (() => void)[] = [];
    host.savingByItself.later = (ms, act) => (ms < 1000 && saves.push(act), () => undefined);
    paper.replace('the', 'a', 'one'); // goes to the first
    expect(await pass()).toBe(1);
    expect([paper.marks, paper.onDisk()]).toEqual([[], PAPER]);
    paper.replace('the', 'a', 'one');
    const one = PAPER.replace('The slow', 'a slow');
    // It goes on to the next match itself, and that is still typing.
    expect([paper.text(), paper.selected()]).toEqual([one, 'the']);
    expect(await pass()).toBe(0);
    expect([paper.isDirty(), paper.onDisk()]).toEqual([true, PAPER]);
    paper.goToMatch('The last');
    expect(await pass()).toBe(1);
    await vi.waitFor(() => expect(paper.isDirty()).toBe(false), 10_000);
    expect(paper.onDisk()).toBe(one);
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER);
  });

  it('Replace with a regexp puts in what it found, and LaTeX commands as typed', async () => {
    const paper = await source(name, 'one kettle, two kettles\nthe end\n');
    paper.replace('(\\w+) kettle', '\\textit{$1} pot', 'all', true);
    expect(paper.text()).toBe('\\textit{one} pot, \\textit{two} pots\nthe end\n');
    paper.replace(', ', '\\n\\newline ', 'all', true);
    expect(paper.text()).toBe('\\textit{one} pot\n\\newline \\textit{two} pots\nthe end\n');
  });

  it('Replace with a regexp puts in nothing that was not typed, but for a new line', async () => {
    const paper = await source(name, 'for 7 of them\n');
    paper.replace('(\\d)', '\\N $1 \\T_1 \\t{oo} \\nu \\\\n \\Large', 'all', true);
    expect(paper.text()).toBe('for \\N 7 \\T_1 \\t{oo} \\nu \\\\n \\Large of them\n');
    paper.replace(' of', '\\\\\\n', 'all', true);
    expect(paper.text()).toContain('\\Large\\\\\n them');
  });

  it('Replace leaves the end of a line that ends in a comment, and of any line of a note', async () => {
    const wrapped = '% the quick\nbrown fox stays\n50\\% quick\n  brown and quick brown\n';
    const paper = await source(name, wrapped);
    const { isLatex } = paper;
    paper.replace('quick brown', 'slow red', 'all');
    const inLatex = '% the quick\nbrown fox stays\n50\\% slow red and slow red\n';
    const inNote = wrapped.replace('quick brown', 'slow red');
    expect(paper.text()).toBe(isLatex ? inLatex : inNote);
    // Also with the cursor in the comment, past its sign.
    paper.place('quick\nbrown');
    paper.replace('quick brown', 'slow red', 'one');
    paper.replace('quick brown', 'slow red', 'one');
    expect(paper.text()).toBe(isLatex ? inLatex : inNote);
  });

  it('v51: what is typed after ⌘Z is one change, with nothing to bring back', async () => {
    const paper = await source(name);
    paper.type('slow', 'old');
    paper.type('cold', 'hot');
    paper.press('Mod-z');
    expect([paper.text(), paper.selected()]).toEqual([PAPER.replace('slow', 'old'), 'cold']);
    paper.type('twice', 'once');
    const now = paper.text();
    paper.press('Mod-y');
    expect(paper.text()).toBe(now);
    paper.press('Mod-z');
    paper.press('Mod-z');
    paper.press('Mod-z');
    expect(paper.text()).toBe(PAPER);
  });
});

describe('KF-D133 undo in Source around a review', () => {
  it('v49: an accepted suggestion between two of one’s own changes is never taken back', async () => {
    const paper = await source('main.tex');
    initProject(folder);
    paper.type('timed', 'clocked');
    await paper.save();
    await paper.others(() => {
      const text = paper.onDisk();
      const agent = { kind: 'agent' as const, name: 'helper' };
      const swap = (words: string, by: string) => {
        const from = text.indexOf(words);
        return makeOp(text, 'main.tex', from, from + words.length, by, 'replace');
      };
      const { revisions } = proposeRevisions(folder, agent, {
        batchName: 'Shorter',
        revisions: [
          {
            sourceOps: [swap('boiled over', 'sang'), swap('last cup', 'last of the cups')],
            explanation: 'Clearer',
          },
        ],
      });
      acceptRevisions(folder, { kind: 'human', name: 'Ada' }, [revisions[0]!.revisionId]);
    });
    const accepted = (text: string) =>
      text.replace('boiled over', 'sang').replace('last cup', 'last of the cups');
    paper.type('cold', 'hot');
    await paper.save();
    paper.press('Mod-z');
    expect(paper.text()).toBe(accepted(PAPER.replace('timed', 'clocked')));
    paper.press('Mod-z');
    expect(paper.text()).toBe(accepted(PAPER));
    paper.press('Mod-z');
    expect(paper.text()).toBe(accepted(PAPER));
    paper.press('Mod-y');
    paper.press('Mod-y');
    expect(paper.text()).toBe(accepted(PAPER.replace('timed', 'clocked').replace('cold', 'hot')));
  });

  it('v72: ⌘Z works on after ⌘Z, an accept that shortens the paper, ⌘Y and ⌘Z', async () => {
    const paper = await source('main.tex');
    initProject(folder);
    paper.type('timed', 'clocked');
    paper.type('cold', 'hot');
    await paper.save();
    paper.press('Mod-z');
    await paper.save();
    await paper.others(() => {
      const text = paper.onDisk();
      const words = 'The slow kettle boiled over at noon.';
      const from = text.indexOf(words);
      const op = makeOp(text, 'main.tex', from, from + words.length, 'It sang.', 'replace');
      const { revisions } = proposeRevisions(
        folder,
        { kind: 'agent', name: 'helper' },
        {
          batchName: 'Shorter',
          revisions: [{ sourceOps: [op], explanation: 'Shorter' }],
        },
      );
      acceptRevisions(folder, { kind: 'human', name: 'Ada' }, [revisions[0]!.revisionId]);
    });
    const accepted = PAPER.replace('The slow kettle boiled over at noon.', 'It sang.');
    paper.press('Mod-y');
    paper.press('Mod-z');
    expect([paper.text(), paper.selected()]).toEqual([
      accepted.replace('timed', 'clocked'),
      'cold',
    ]);
    paper.press('Mod-z');
    expect(paper.text()).toBe(accepted);
  });

  it('v53: typing goes on where the cursor is after a pull changed places before and after it', async () => {
    const paper = await source('main.tex');
    paper.type('twice', 'on');
    await paper.save();
    await paper.rewrite(['The slow', 'One slow'], ['cup was', 'cup of all was']);
    paper.goOn('ce');
    expect(paper.text()).toBe(
      PAPER.replace('The slow', 'One slow')
        .replace('twice', 'once')
        .replace('cup was', 'cup of all was'),
    );
  });

  it('v52: whatever order one’s own changes, saves and others’ changes come in', async () => {
    const words = 'the slow kettle boiled over while one tired cook timed every cup twice'.split(
      ' ',
    );
    let runs = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(words, { minLength: 2 }),
        fc.array(fc.constantFrom('type', 'pull', 'pull', 'save', 'undo', 'redo'), {
          minLength: 4,
          maxLength: 14,
        }),
        async (chosen, acts) => {
          const free = [...chosen];
          const paper = await source(`run-${++runs}.tex`, `${words.join(' ')}\n`);
          let theirs = `${words.join(' ')}\n`;
          for (const [i, act] of acts.entries()) {
            if (act === 'undo') paper.press('Mod-z');
            else if (act === 'redo') paper.press('Mod-y');
            else if (act === 'save') await paper.save();
            else {
              const [mine, other, another] = free.splice(0, act === 'type' ? 1 : 3);
              if (act === 'type' && mine) paper.type(mine, `MINE${i}`);
              if (act !== 'pull' || !another) continue;
              // Two or three places at once, as in a pull; the file is saved, as for any reload.
              await paper.save();
              const swaps = [mine!, other!, another].map((word, n): [string, string] => [
                word,
                `their${i}${'abc'[n]!}`,
              ]);
              await paper.rewrite(...swaps);
              for (const [word, by] of swaps) theirs = theirs.replace(word, by);
            }
          }
          acts.forEach(() => paper.press('Mod-z'));
          expect(paper.text()).toBe(theirs);
          await paper.save();
          paper.close();
        },
      ),
      { numRuns: 60 },
    );
  });
});
