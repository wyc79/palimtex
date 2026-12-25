/**
 * ⌘Z and ⌘Y in Source and in a note (KF D133): back through saves, and only the person's own
 * changes, around what others wrote. The editor's own state and keys, a collab client of a
 * window's host as in the app, on files in a folder others write to.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from '@codemirror/collab';
import { ChangeSet, EditorState, type Transaction } from '@codemirror/state';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptRevisions, initProject, makeOp, proposeRevisions } from '@palimtex/core';
import { Uri, uriToDto } from '../src/host/vscode/types.js';
import { HostMethods, WorkbenchMethods, type DocUpdatesParams } from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import { editorKeys } from '../src/workbench/editor-keys.js';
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
    extensions: [collab({ startVersion: doc.collabVersion }), sourceHistory],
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
    dispatch: (tr: Transaction) => void (state = tr.state),
  };
  const places = (words: string) => {
    const from = state.doc.toString().indexOf(words);
    if (from < 0) throw new Error(`not in the text: ${words}`);
    return { from, to: from + words.length };
  };
  const self = {
    marks,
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
    goOn(typed: string) {
      for (const key of typed) {
        const edit = state.replaceSelection(key);
        view.dispatch(state.update(edit, { userEvent: 'input.type' }));
      }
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
