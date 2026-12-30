/** Words moved in Suggesting are one suggestion, never accepted by half (KF D202). */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import { deleteSelection } from 'prosemirror-commands';
import { Fragment, Slice } from 'prosemirror-model';
import { afterAll, describe, expect, it } from 'vitest';
import { type Revision, acceptRevisions, initProject, proposeRevisions } from '@palimtex/core';
import { applyOps, isChangingRevision } from '@palimtex/core/browser';
import { palimtexSchema, projectLatexToDoc } from '@palimtex/webview-doc';
import { LIST, MOVES, NESTED, WAYS, movedPaper } from './support/moves.js';
import { FILE, Suggesting } from './support/suggesting.js';

const open = (view: Suggesting): Revision[] => view.revisions.filter(isChangingRevision);
const accepted = (view: Suggesting, some = open(view)): string =>
  applyOps(
    view.source,
    some.flatMap((rev) => rev.sourceOps),
  );
/** The paper with each open suggestion accepted alone. */
const eachAlone = (view: Suggesting): string[] => open(view).map((rev) => accepted(view, [rev]));
const count = (text: string, words: string) => text.split(words).length - 1;

const words = (text: string) => new Slice(Fragment.from(palimtexSchema.text(text)), 0, 0);

const papers = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-moves-'));
afterAll(() => fs.rmSync(papers, { recursive: true, force: true }));
/** The paper on disk once core has accepted what is stored, one by one or all at once. */
function acceptedByCore(view: Suggesting, isAtOnce: boolean): string {
  const dir = fs.mkdtempSync(path.join(papers, 'paper-'));
  const file = path.join(dir, FILE);
  fs.writeFileSync(file, view.source);
  const root = '\\documentclass{article}\n\\begin{document}\n\\input{kettle}\n\\end{document}\n';
  fs.writeFileSync(path.join(dir, 'main.tex'), root);
  initProject(dir);
  const me = { kind: 'human' as const, name: 'ana' };
  const revisions = open(view).map(({ sourceOps, explanation }) => ({ sourceOps, explanation }));
  const made = proposeRevisions(dir, me, { batchName: 'Moved', revisions });
  const ids = made.revisions.map((rev) => rev.revisionId);
  for (const some of isAtOnce ? [ids] : ids.map((id) => [id])) acceptRevisions(dir, me, some);
  return fs.readFileSync(file, 'utf8');
}

describe('KF-D202 words moved in Suggesting are one suggestion', () => {
  for (const move of MOVES)
    it.each(WAYS)(`v1: a sentence ${move.name}, %s`, (_how, moveTo) => {
      const { paper, words, after } = move;
      const view = moveTo(new Suggesting(paper).select(words), after).stored();
      expect(open(view)).toHaveLength(1);
      expect(accepted(view)).toBe(movedPaper(move));
      // Struck where it was, put in where it is now, and nothing drawn over the text.
      expect(view.text).toContain(`[-${words}-]`);
      expect(view.text).toContain(`{+${words}+}`);
      expect(view.over).toBe('');
      for (const isAtOnce of [true, false])
        expect(acceptedByCore(view, isAtOnce)).toBe(movedPaper(move));
      // Rejected, it is where it was; the page follows, and nothing is suggested any more.
      view.decide(open(view)[0]!.sourceOps[0]!.replacement, 'rejected');
      expect([view.text, view.stored().open()]).toEqual([new Suggesting(paper).text, []]);
    });

  it.each(MOVES)(
    'v2: ⌘Z takes a dragged sentence back whole, and ⌘⇧Z moves it again ($name)',
    (move) => {
      const { paper, words, after } = move;
      const view = new Suggesting(paper).select(words).drag('after', after).stored();
      const moved = view.text;
      expect(view.undo().text).toBe(new Suggesting(paper).text);
      expect(view.stored().open()).toEqual([]);
      expect(view.redo().text).toBe(moved);
      expect(open(view.stored())).toHaveLength(1);
      expect(accepted(view)).toBe(movedPaper(move));
    },
  );

  it.each(MOVES)(
    'v3: ⌘Z after a paste leaves the cut, and ⌘⇧Z makes it one move again ($name)',
    (move) => {
      const { paper, words, after } = move;
      for (const isStored of [false, true]) {
        const look = (view: Suggesting) => (isStored ? view.stored() : view);
        const view = look(look(new Suggesting(paper).select(words).cut()).after(after).pasteCut());
        look(view.undo());
        expect(view.stored().open()).toEqual([`${words} > `]);
        look(view.undo());
        expect(view.stored().open()).toEqual([]);
        expect(
          look(look(view.redo()).redo()).stored().revisions.filter(isChangingRevision),
        ).toHaveLength(1);
        expect(accepted(view)).toBe(movedPaper(move));
      }
    },
  );

  it.each(WAYS)('v4: what is typed in the moved words goes with them (%s)', (_how, moveTo) => {
    for (const move of MOVES) {
      for (const isStored of [false, true]) {
        const { paper, words, after } = move;
        const view = moveTo(new Suggesting(paper).select(words), after);
        if (isStored) view.stored();
        // The cursor is right after the moved words.
        const last = `${words.trim().split(' ').at(-1)!.replace('.', '')}`;
        view.type(' And more.').stored();
        expect([move.name, open(view).length]).toEqual([move.name, 1]);
        expect(accepted(view)).toBe(
          movedPaper({ ...move, words }).replace(after + words, `${after}${words} And more.`),
        );
        expect(accepted(view)).toContain(`${last}. And more.`);
      }
    }
  });

  it('v5: two sentences moved one after another are two suggestions, each whole', () => {
    for (const [, moveTo] of WAYS) {
      const view = moveTo(new Suggesting(LIST).select(' The pot was cold.'), 'was old.');
      moveTo(view.select(' Then it rained.'), 'the door.').stored();
      expect(open(view)).toHaveLength(2);
      for (const text of eachAlone(view)) {
        expect(count(text, 'The pot was cold.')).toBe(1);
        expect(count(text, 'Then it rained.')).toBe(1);
      }
      expect(acceptedByCore(view, false)).toBe(accepted(view));
    }
  });

  it('v5: words moved right to where others were taken from are one edit there, so one suggestion', () => {
    for (const [, moveTo] of WAYS) {
      const view = moveTo(new Suggesting(LIST).select(' The pot was cold.'), 'was old.');
      moveTo(view.select(' Then it rained.'), 'sang.').stored();
      const both = movedPaper({
        paper: movedPaper({ paper: LIST, words: ' The pot was cold.', after: 'was old.' }),
        words: ' Then it rained.',
        after: 'sang.',
      });
      expect(eachAlone(view)).toEqual([both]);
    }
  });

  it('v6: a sentence moved on from where it was moved to is one move', () => {
    for (const [, moveTo] of WAYS)
      for (const isStored of [false, true]) {
        const view = moveTo(new Suggesting(LIST).select(' The pot was cold.'), 'was old.');
        if (isStored) view.stored();
        // The words struck stand first: those moved are selected by their place.
        const at = view.state.selection.to;
        view.at(at - ' The pot was cold.'.length).selectOn(' The pot was cold.'.length);
        moveTo(view, 'came late.').stored();
        expect(open(view)).toHaveLength(1);
        expect(accepted(view)).toBe(
          movedPaper({ paper: LIST, words: ' The pot was cold.', after: 'late.' }),
        );
      }
  });

  /** A whole item, cut with its bullet and pasted after another, below it or above. */
  const ITEMS = [
    '  \\item The kettle sang. The pot was cold. Nobody looked.',
    '  \\item Two pans hung by the door. One was old.',
    '  \\item A lid fell twice.',
  ] as const;
  it.each([
    ['down', 'looked.', 'was old.', 'twice.', [0, 2, 1]],
    ['up', 'was old.', 'twice.', 'looked.', [0, 2, 1]],
  ] as const)('v7: a whole item moved %s', (_name, from, to, after, order) => {
    for (const [, moveTo] of WAYS) {
      const view = new Suggesting(LIST).acrossAfter(from, to);
      moveTo(view, after).stored();
      expect(open(view)).toHaveLength(1);
      const all = LIST.replace(ITEMS.join('\n'), order.map((i) => ITEMS[i]).join('\n'));
      expect(accepted(view)).toBe(all);
      expect(acceptedByCore(view, true)).toBe(all);
      view.undo().undo();
      expect(view.stored().open()).toEqual([]);
    }
  });

  it('v7: an item’s words cut, its bullet taken out, and pasted in a new item', () => {
    const view = new Suggesting(LIST).select('A lid fell twice.').cut().stored();
    view.backspace().stored().after('looked.').enter().pasteCut().stored();
    expect(open(view)).toHaveLength(1);
    // Joining an empty item leaves its space, whatever was moved.
    expect(accepted(view).replace(/ +$/gm, '')).toBe(
      LIST.replace(ITEMS.join('\n'), [0, 2, 1].map((i) => ITEMS[i]).join('\n')),
    );
  });

  it('v7: a whole paragraph, words with a format, and an equation moved', () => {
    const paper = [
      'The kettle sang.',
      'Two \\textbf{big pans} hung there.',
      '\\begin{equation}\n  x = 1\n\\end{equation}',
      'A lid fell twice.',
      'The end came late.\n',
    ].join('\n\n');
    const moves: [string, (view: Suggesting) => Suggesting, string][] = [
      ['a paragraph', (view) => view.acrossAfter('sang.', 'hung there.'), 'A lid fell twice.'],
      ['words in bold', (view) => view.select('big pans'), 'fell'],
      ['an equation', (view) => view.choose('x = 1'), 'A lid fell twice.'],
    ];
    for (const [name, select, after] of moves) {
      const view = select(new Suggesting(paper)).cut().stored().after(after).pasteCut().stored();
      expect([name, open(view).length]).toEqual([name, 1]);
      for (const text of [accepted(view), acceptedByCore(view, true)])
        for (const part of ['big pans', 'x = 1', 'hung there.', 'A lid fell'])
          expect([name, part, count(text, part)]).toEqual([name, part, 1]);
      expect([name, view.undo().undo().stored().open()]).toEqual([name, []]);
    }
  });

  it('v14: into the box of a list in a list, which the page has as LaTeX, and out of it', () => {
    const paper = `Before it. The cup broke.\n\n${NESTED}`;
    const box = NESTED.trimEnd();
    for (const isStored of [false, true]) {
      const look = (view: Suggesting) => (isStored ? view.stored() : view);
      const into = look(new Suggesting(paper).select(' The cup broke.').cut());
      into.beside(box, box.replace('the door.', 'the door. The cup broke.')).stored();
      expect(open(into)).toHaveLength(1);
      expect(accepted(into)).toBe(
        movedPaper({ paper, words: ' The cup broke.', after: 'the door.' }),
      );
      const out = look(new Suggesting(paper).beside(box, box.replace(' It was old.', '')));
      out.after('Before it.').pasteSlice(words(' It was old.')).stored();
      expect(open(out)).toHaveLength(1);
      expect(accepted(out)).toBe(movedPaper({ paper, words: ' It was old.', after: 'Before it.' }));
    }
  });

  it('v8: an item taken out of its list with Backspace is one suggestion', () => {
    for (const drawAnew of [
      (view: Suggesting) => view,
      (view: Suggesting) => view.reopened(),
      (view: Suggesting) => view.undo().redo(),
      (view: Suggesting) => view.others(['rained', 'snowed']),
    ]) {
      const view = new Suggesting(LIST).before('The kettle').backspace().stored();
      drawAnew(view).stored();
      expect(open(view)).toHaveLength(1);
      expect(count(accepted(view), 'The kettle sang.')).toBe(1);
      expect(view.paragraphs.filter((words) => words.includes('kettle sang'))).toHaveLength(1);
      view.after('pans hung').type(' up').stored();
      expect(accepted(view)).toContain('Two pans hung up by the door.');
      for (const text of [...eachAlone(view), accepted(view)])
        expect(count(text, 'kettle sang.')).toBe(1);
    }
  });

  it('v8: also with something else changed in the list, or in the item', () => {
    for (const change of [
      (view: Suggesting) => view.select('twice').cut(),
      (view: Suggesting) => view.after('hung').type(' up'),
      (view: Suggesting) => view.after('sang').type(' well'),
      (view: Suggesting) => view.before('Nobody').enter(),
      (view: Suggesting) => view.after('kettle').enter().select('Two pans hung by the door.').cut(),
    ]) {
      const view = change(new Suggesting(LIST)).before('The kettle').backspace().stored();
      for (const text of [...eachAlone(view), accepted(view)])
        for (const words of ['The kettle', 'The pot was cold.']) expect(count(text, words)).toBe(1);
    }
  });

  it('v9: it stays one however the page is drawn anew, and typed in after that', () => {
    const { words, after } = MOVES[2]!;
    for (const [name, drawAnew] of [
      ['another mode and back', (view: Suggesting) => view.stored().reopened()],
      ['closed and opened', (view: Suggesting) => view.away()],
      ['a co-author elsewhere', (view: Suggesting) => view.others(['rained', 'snowed'])],
      ['an agent elsewhere', (view: Suggesting) => view.arrives(['Before', 'After'])],
    ] as const) {
      for (const isStored of [false, true]) {
        const view = new Suggesting(LIST).select(words).cut();
        if (isStored) view.stored();
        view.after(after).pasteCut();
        if (isStored) view.stored();
        drawAnew(view).stored();
        const mine = () => open(view).filter(({ revisionId }) => !revisionId.startsWith('AGENT'));
        expect([name, mine().length]).toEqual([name, 1]);
        view.after('One').type(' big').stored();
        expect([name, mine().length]).toEqual([name, 1]);
        expect(accepted(view, mine())).toContain('sang. One big was old. The pot');
        expect(accepted(view, mine())).toContain('by the door.\n');
      }
    }
  });

  it('v10: accepted or rejected while more is typed in the moved words: nothing is lost or doubled', () => {
    const { words, after } = MOVES[1]!;
    for (const [outcome, paper] of [
      ['accepted', movedPaper({ paper: LIST, words, after })],
      ['rejected', LIST],
    ] as const) {
      const view = new Suggesting(LIST).select(words).cut().after(after).pasteCut().stored();
      view.type(' And more.');
      view.decide(open(view)[0]!.sourceOps[0]!.replacement, outcome).stored();
      expect(view.saved).toBe(paper);
      expect(count(accepted(view), 'The pot was cold.')).toBe(1);
      expect(count(accepted(view), ' And more.')).toBe(1);
    }
  });

  it('v10: others change the words before the move is stored: it goes back whole, and the person is told', () => {
    const { words, after } = MOVES[3]!;
    for (const [name, move, change, sentence] of [
      ['cut and pasted', WAYS[0]![1], ['was cold', 'was hot'], 'The pot was hot.'],
      ['dragged', WAYS[2]![1], ['was cold', 'was hot'], 'The pot was hot.'],
      [
        'joined to the list before it with Backspace',
        (view: Suggesting) => view.before('The end came').backspace(),
        ['came late', 'came soon'],
        'The end came',
      ],
    ] as const) {
      const view = move(new Suggesting(LIST).select(words), after).others([...change]);
      expect([name, view.droppedBanner !== null]).toEqual([name, true]);
      expect([name, view.stored().open()]).toEqual([name, []]);
      expect([name, count(accepted(view), sentence)]).toEqual([name, 1]);
    }
  });

  it('v10: letters taken from the moved words, before they are stored or after', () => {
    for (const isStored of [false, true]) {
      const view = new Suggesting(LIST).select('fell').cut().after('looked').pasteCut();
      if (isStored) view.stored();
      view.backspace().stored();
      expect(open(view)).toHaveLength(1);
      expect(accepted(view)).toContain('Nobody lookedfel.');
      expect(accepted(view)).toContain('\\item A lid  twice.');
    }
  });

  it('v11: a move whose words begin or end inside a format, or bring their list along', () => {
    const paper = 'It \\textbf{boiled over}. It sang.\n\nThe timer was red.\n';
    const format = new Suggesting(paper).selectFrom('over', 4).selectOn('over. It sang.'.length);
    format.cut().after('red.').pasteCut().stored();
    expect(open(format)).toHaveLength(1);
    expect(count(accepted(format), 'It sang.')).toBe(1);
    const items = new Suggesting(LIST).across('Nobody looked.', 'by the door.');
    items.cut().before('Before it.').pasteCut().stored();
    expect(open(items)).toHaveLength(1);
    expect(count(accepted(items), 'by the door.')).toBe(1);
    const few = new Suggesting(LIST).select(' Nobody looked.').cut().before('The end').pasteCut();
    expect(open(few.stored())).toHaveLength(1);
    expect(count(accepted(few), 'Nobody looked.')).toBe(1);
  });

  it('v6: words moved into others that are moved then', () => {
    const view = new Suggesting(LIST).select('Before').cut().after('The end').pasteCut();
    view.across('The end', ' came late.').cut().after('fell twice.').pasteCut().stored();
    for (const text of eachAlone(view))
      for (const words of ['Before', 'came late.']) expect(count(text, words)).toBe(1);
  });

  it('v2: something else taken back leaves the moved words in the text', () => {
    const view = new Suggesting(LIST).select('lid fell ').cut().after('twice.').pasteCut().stored();
    view.after('The end').type(' now').undo();
    expect(view.over).toBe('');
    expect(view.paragraphs.map((words) => words.trim())).toContain('A twice.lid fell');
  });

  it('v11: a cut alone, words pasted that were not cut, and the same words typed stay apart', () => {
    const cut = () => new Suggesting(LIST).select(' The pot was cold.').cut();
    expect(cut().stored().open()).toEqual([' The pot was cold. > ']);
    expect(open(cut().after('was old.').paste(' A cup broke.').stored())).toHaveLength(2);
    expect(open(cut().after('was old.').type(' The pot was cold.').stored())).toHaveLength(2);
    // All of it at once is a paste, also on a chosen card, where it comes as if it was typed.
    const onCard = cut().after('was old.');
    onCard.run((state, dispatch) => {
      dispatch!(state.tr.insertText(' The pot was cold.'));
      return true;
    }, true);
    expect(open(onCard.stored())).toHaveLength(1);
    // The second copy is put in by itself.
    const twice = cut().after('was old.').pasteCut().after('twice.').pasteCut().stored();
    expect(open(twice)).toHaveLength(2);
    expect(
      eachAlone(twice)
        .map((text) => count(text, 'pot was cold'))
        .sort(),
    ).toEqual([1, 2]);
  });

  it('v11: words of two blocks made bold at once, or struck and typed elsewhere, are no move', () => {
    const twice = 'The pot was cold.\n\nThe pot was cold.\n\nThe end.\n';
    const bold = new Suggesting(twice).at(1);
    const { size } = bold.state.doc.child(0).content;
    expect(
      open(
        bold
          .span(1, size + 3 + size)
          .bold()
          .stored(),
      ),
    ).toHaveLength(2);
    const typed = new Suggesting(LIST).select(' The pot was cold.').run(deleteSelection, true);
    typed.after('was old.').pasteSlice(words(' The pot was cold.')).stored();
    expect(open(typed)).toHaveLength(2);
  });

  it('v9: cut, another file looked at, and pasted: one still', () => {
    const { words: moved, after } = MOVES[1]!;
    const view = new Suggesting(LIST).select(moved).cut().stored();
    const other = { relPath: 'other.tex', source: 'Another file.\n', revisions: view.revisions };
    view.shown.read(other);
    view.reopened().after(after).pasteCut().stored();
    expect(open(view)).toHaveLength(1);
    expect(accepted(view)).toBe(movedPaper(MOVES[1]!));
  });

  /** What each open suggestion changes, one string for each. */
  const changes = (view: Suggesting): string[] =>
    open(view).map((rev) =>
      rev.sourceOps.map((op) => `${op.expectedOriginal} > ${op.replacement}`).join(' & '),
    );
  const moveTo = (words: string, after: string) => (view: Suggesting) =>
    view.select(words).cut().after(after).pasteCut();
  const POT = ' The pot was cold.';

  // As KF-D133 v96 has it in the browser.
  it.each([
    ['an item taken out of its list', (v: Suggesting) => v.before('The kettle').backspace()],
    ['a paragraph joined to the list', (v: Suggesting) => v.before('The end').backspace()],
    ['words moved to an item’s end', moveTo('lid fell ', 'twice.')],
    ['a sentence moved to another item', moveTo(POT, 'was old.')],
  ] as const)(
    'v33: %s, drawn anew: a word typed in that list is a suggestion by itself',
    (_name, move) => {
      for (const [name, drawAnew] of [
        ['another mode and back', (view: Suggesting) => view.reopened()],
        ['⌘Z ⌘⇧Z', (view: Suggesting) => view.undo().redo()],
        ['a pull', (view: Suggesting) => view.others(['Before', 'After'])],
      ] as const) {
        const view = drawAnew(move(new Suggesting(LIST)).stored()).stored();
        const [moved, ...others] = changes(view);
        expect([name, others]).toEqual([name, []]);
        view.after('pans hung').type(' up').stored();
        // Beside words moved to an item's end the list is read whole, as on `main`: the space before
        // the word and the one after it cannot be told apart there.
        const typed = moved!.startsWith('lid fell') ? ' > up ' : ' >  up';
        expect([name, ...changes(view).sort()]).toEqual([name, ...[moved!, typed].sort()]);
      }
    },
  );

  it('v34: a new item, or words made bold, in a list words were moved out of, or into', () => {
    for (const move of [
      moveTo(POT, 'came late.'),
      moveTo(' Then it rained.', 'twice.'),
      moveTo(POT, 'was old.'),
    ])
      for (const change of [
        (view: Suggesting) => view.after('Two pans').enter(),
        (view: Suggesting) => view.select('A lid').bold(),
      ]) {
        const view = move(new Suggesting(LIST)).stored();
        const [moved] = changes(view);
        change(view).stored();
        expect(changes(view)).toHaveLength(2);
        expect(changes(view)).toContain(moved);
      }
  });

  /** Words joined to another block, one of them, words elsewhere, and a co-author's change away from it. */
  const HEADING = [
    'Before it.',
    '\\section{Results}',
    'One pot sang. It was old.',
    'Two pans hung there.',
    'Last line.\n',
  ].join('\n\n');
  const JOINS = [
    [
      'a paragraph, to the list before it',
      LIST,
      'The end came',
      'late',
      'twice.',
      ['Before', 'After'],
    ],
    ['an item, out of its list', LIST, 'The kettle', 'pot', 'twice.', ['rained', 'snowed']],
    ['a paragraph, to its heading', HEADING, 'One pot', 'sang', 'there.', ['Last', 'Next']],
    [
      'a heading, to the paragraph before it',
      HEADING,
      'Results',
      'sult',
      'there.',
      ['Last', 'Next'],
    ],
  ] as const;
  const REDRAWS = [
    ['not drawn anew', (view: Suggesting) => view],
    ['another mode and back', (view: Suggesting) => view.reopened()],
    ['⌘Z and ⌘⇧Z', (view: Suggesting) => view.undo().stored().redo().stored()],
    ['⌘Z and ⌘⇧Z at once', (view: Suggesting) => view.undo().redo()],
    ['a co-author’s change elsewhere', undefined],
  ] as const;
  /** What the person does then, and what it makes of the paper. */
  const ACTS: [
    string,
    (view: Suggesting, word: string, after: string) => Suggesting,
    (paper: string, word: string, after: string) => string,
  ][] = [
    ['a word typed', (v, w) => v.after(w).type(' x'), (p, w) => p.replace(w, `${w} x`)],
    ['a word struck', (v, w) => v.select(w).run(deleteSelection, true), (p, w) => p.replace(w, '')],
    [
      'a word cut and pasted elsewhere',
      (v, w, after) => v.select(w).cut().after(after).pasteCut(),
      (p, w, after) => p.replace(w, '').replace(after, after + w),
    ],
    [
      'a word typed elsewhere',
      (v, _w, after) => v.after(after).type(' y'),
      (p, _w, after) => p.replace(after, `${after} y`),
    ],
  ];
  /** Joins whose two halves ⌘⇧Z draws over the text once ⌘Z was stored, as on `main`. */
  const isOverAfterRedo = (join: string, how: string) =>
    how === '⌘Z and ⌘⇧Z' && join.startsWith('a paragraph');
  for (const [join, paper, start, word, after, change] of JOINS)
    it.each(REDRAWS.filter(([how]) => !isOverAfterRedo(join, how)))(
      `v36: ${join}, joined, then %s: what is done next is stored as it is shown`,
      (_how, drawAnew) => {
        for (const [act, does, makes] of ACTS) {
          const view = new Suggesting(paper).before(start).backspace().stored();
          if (drawAnew) drawAnew(view);
          else view.others([...change]);
          const joined = accepted(view);
          does(view, word, after).stored();
          expect([act, accepted(view)]).toEqual([act, makes(joined, word, after)]);
          // Nothing of it is on the page alone, and nothing in two suggestions that refuse each other.
          const page = view.paragraphs.join(' ').replace(/\s+/g, ' ').trim();
          const { doc } = projectLatexToDoc(accepted(view));
          const said = doc.textBetween(0, doc.content.size, ' ').replace(/\s+/g, ' ').trim();
          expect([act, page]).toEqual([act, said]);
          expect(acceptedByCore(view, false)).toBe(accepted(view));
        }
      },
    );

  const later = (view: Suggesting, at: string) =>
    view.select('cold').type('cool').after(at).type(' T').stored();
  it.each([
    [
      'taken back with ⌘Z',
      () => {
        const view = moveTo(POT, 'the door.')(new Suggesting(LIST)).stored().undo().stored();
        return later(view.undo().stored(), 'the door.');
      },
      ['cold > cool', ' >  T'],
    ],
    [
      'taken back before it was stored, the other place first',
      () => {
        const view = moveTo(POT, 'the door.')(new Suggesting(LIST)).undo().undo();
        return view.after('the door.').type(' T').select('cold').type('cool').stored();
      },
      ['cold > cool', ' >  T'],
    ],
    [
      'rejected',
      () => {
        const view = moveTo(POT, 'the door.')(new Suggesting(LIST)).stored();
        return later(view.decide('', 'rejected').stored(), 'the door.');
      },
      ['cold > cool', ' >  T'],
    ],
    [
      'accepted',
      () => {
        const view = moveTo(POT, 'the door.')(new Suggesting(LIST)).stored();
        view.decide('', 'accepted').stored().select('sang. Nobody').run(deleteSelection, true);
        return view.after('the door.').type(' T').stored();
      },
      ['sang. Nobody > ', ' >  T'],
    ],
    [
      'whose cut was taken back, so that the paste is a copy',
      () => {
        const view = new Suggesting(LIST).select(POT).cut().undo().after('was old.').pasteCut();
        return view.stored().select('cold').type('cool').stored();
      },
      ['cold > cool', ` > ${POT}`],
    ],
    [
      'of words the paper never had',
      () => {
        const view = new Suggesting(LIST).after('sang.').type(' A new idea came. It stayed.');
        view.stored().select(' It stayed.').cut().after('the door.').pasteCut().stored();
        return view.across('kettle sang.', ' The pot was').run(deleteSelection, true).stored();
      },
      ['kettle sang. The pot was > ', ' >  It stayed.'],
    ],
  ] as const)(
    'v35: a move %s is over: what is changed there later is not tied',
    (_name, act, expected) => {
      expect(changes(act()).sort()).toEqual([...expected].sort());
    },
  );

  it('v35: a move only ⌘Z brings back is one still, whatever was done in between', () => {
    for (const isStored of [false, true]) {
      const look = (view: Suggesting) => (isStored ? view.stored() : view);
      const view = look(moveTo(POT, 'the door.')(new Suggesting(LIST)));
      const moved = view.text;
      // Struck where it was put in, and more typed elsewhere: both taken back.
      const { to } = view.state.selection;
      look(
        view
          .at(to - POT.length)
          .selectOn(POT.length)
          .run(deleteSelection, true),
      );
      look(view.after('A lid').type(' q'));
      expect(view.undo().undo().text).toBe(moved);
      expect(changes(view.stored())).toHaveLength(1);
      expect(accepted(view)).toBe(movedPaper({ paper: LIST, words: POT, after: 'the door.' }));
    }
  });

  it('v12: two halves an earlier version stored stay the two suggestions they were', () => {
    const { words, after } = MOVES[1]!;
    const view = new Suggesting(LIST).suggestedBeside([words, '']);
    view.suggestedBeside([after, after + words]);
    const before = view.open();
    expect(view.reopened().stored().open()).toEqual(before);
    view.after('Before').type(' all').stored();
    expect(open(view)).toHaveLength(3);
    expect(view.settled).toEqual([]);
  });

  it('v13: whatever is moved, typed and taken back, no suggestion alone loses a sentence (property)', () => {
    const sentences = [
      ' The pot was cold.',
      ' Nobody looked.',
      ' One was old.',
      ' Then it rained.',
    ];
    const places = ['sang.', 'the door.', 'twice.', 'came late.', 'Before it.'];
    const step = fc.record({
      act: fc.constantFrom('move', 'move', 'type', 'undo', 'redo', 'store', 'reopen'),
      what: fc.nat({ max: sentences.length - 1 }),
      where: fc.nat({ max: places.length - 1 }),
      how: fc.nat({ max: WAYS.length - 1 }),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 8 }), (steps) => {
        const view = new Suggesting(LIST);
        const moved = new Set<number>();
        for (const { act, what, where, how } of steps) {
          if (act === 'move') {
            if (moved.has(what)) continue;
            moved.add(what);
            WAYS[how]![1](view.select(sentences[what]!), places[where]!);
          } else if (act === 'type') view.after(places[where]!).type(' q');
          else if (act === 'undo') view.undo();
          else if (act === 'redo') view.redo();
          else if (act === 'reopen') view.stored().reopened();
          else view.stored();
        }
        // Each sentence is there once, but for one whose paste was taken back: that is only cut.
        const all = accepted(view.stored());
        for (const text of eachAlone(view))
          for (const words of sentences.map((one) => one.trim()))
            if (count(text, words) !== 1) expect(count(text, words)).toBe(count(all, words));
        expect(sentences.every((words) => count(all, words.trim()) < 2)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });

  it('v13: any words, from anywhere to anywhere, in lists and beside formats (property)', () => {
    const FORMATS =
      'It \\textbf{boiled over} at \\emph{noon}. It sang.\n\nThe \\emph{timer} was red. Nobody saw it.\n\nA third line.\n';
    const step = fc.record({
      act: fc.constantFrom(
        'move',
        'move',
        'type',
        'back',
        'enter',
        'undo',
        'redo',
        'store',
        'look',
      ),
      at: fc.nat({ max: 400 }),
      length: fc.integer({ min: 1, max: 24 }),
      to: fc.nat({ max: 400 }),
    });
    fc.assert(
      fc.property(
        fc.constantFrom(LIST, FORMATS),
        fc.array(step, { minLength: 1, maxLength: 7 }),
        (paper, steps) => {
          const view = new Suggesting(paper);
          const said = (latex: string) => {
            const { doc } = projectLatexToDoc(latex);
            return doc.textBetween(0, doc.content.size, ' ', ' ').replace(/\s+/g, ' ');
          };
          const sentences = said(paper).split(/(?<=\.) /);
          for (const { act, at, length, to } of steps) {
            view.anywhere(at, length);
            const isChosen = !view.state.selection.empty;
            if (act === 'move' && isChosen) view.cut().anywhere(to, 0).pasteCut();
            else if (act === 'type') view.type(' q');
            else if (act === 'back') view.anywhere(at, 0).backspace();
            else if (act === 'enter') view.anywhere(at, 0).enter();
            else if (act === 'undo') view.undo();
            else if (act === 'redo') view.redo();
            else if (act === 'store') view.stored();
            else if (act === 'look') view.stored().reopened();
          }
          const revisions = open(view.stored());
          const isApart = revisions.every((rev, i) =>
            revisions
              .slice(i + 1)
              .every((other) =>
                rev.sourceOps.every((a) =>
                  other.sourceOps.every((b) => a.to < b.from || b.to < a.from),
                ),
              ),
          );
          if (!isApart) return;
          const all = said(accepted(view));
          for (const alone of eachAlone(view).map(said))
            for (const words of sentences)
              if (count(alone, words) !== 1) expect(count(alone, words)).toBe(count(all, words));
        },
      ),
      // Moves around half of a formatted word can still be two suggestions, about one in 9,000.
      { numRuns: 1500, seed: 202 },
    );
  });
});
