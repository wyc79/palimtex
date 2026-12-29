/** Suggesting at the edges of formatted words, and where no words are (KF D133). */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fc from 'fast-check';
import type { Node as PMNode } from 'prosemirror-model';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Revision,
  acceptRevisions,
  initProject,
  proposeRevisions,
  replacementRangesOverlap,
} from '@palimtex/core';
import { applyOps, isChangingRevision } from '@palimtex/core/browser';
import { palimtexSchema, projectLatexToDoc, serializeBlockNode } from '@palimtex/webview-doc';
import { Suggesting } from './support/suggesting.js';

/** How deep braces are open at the end; -1 once one closes that none opened. */
function openBraces(latex: string): number {
  let open = 0;
  for (const [brace] of latex.matchAll(/\\[\\{}]|[{}]/g)) {
    if (brace === '{') open += 1;
    if (brace === '}') open -= 1;
    if (open < 0) return -1;
  }
  return open;
}

/**
 * Halves of pairs whose other half is not there: a brace, an environment's `\\begin` or `\\end`, and
 * in each paragraph a `$` or a format's brace, which LaTeX does not take over its end.
 */
function halves(latex: string): string[] {
  const found: string[] = [];
  const open: string[] = [];
  const token = /\\[\\{}$%]|\\(?:begin|end)\{\w+\}|\\(?:textbf|emph|underline)\{|[{}$]|\n\n/g;
  for (const [sign] of latex.matchAll(token)) {
    if (/^\\[\\{}$%]/.test(sign)) continue;
    const last = open.at(-1) ?? '';
    if (sign === '\n\n') {
      while (/^(?:\$|\\(?!begin))/.test(open.at(-1) ?? '')) found.push(open.pop()!);
    } else if (sign === '$') {
      if (last === '$') open.pop();
      else open.push(sign);
    } else if (sign.startsWith('\\end')) {
      if (last === sign.replace('end', 'begin')) open.pop();
      else found.push(sign);
    } else if (sign === '}') {
      if (last.endsWith('{')) open.pop();
      else found.push(sign);
    } else open.push(sign);
  }
  return [...found, ...open];
}

/** What a document says, formats told in the order of the schema's marks, without empty lines. */
function read(doc: PMNode): string[] {
  const lines: string[] = [];
  doc.descendants((node) => {
    if (!node.isTextblock) return node.isLeaf ? undefined : true;
    const { paragraph } = palimtexSchema.nodes;
    const words: PMNode[] = [];
    node.forEach((child) => {
      const has = (name: string) => child.marks.some((mark) => mark.type.name === name);
      if (has('pending_delete') && !has('pending_insert')) return;
      const marks = child.marks.filter(({ type }) => !type.name.startsWith('pending_'));
      words.push(child.mark(marks));
    });
    const latex = serializeBlockNode(paragraph.create(null, words)).trim();
    if (latex) lines.push(latex);
    return false;
  });
  return lines;
}

/** The file as it is with every stored suggestion accepted, and after each one alone. */
function check(view: Suggesting): void {
  const ops = view.stored().pending();
  for (const op of ops)
    expect([op.expectedOriginal, op.replacement, openBraces(applyOps(view.source, [op]))]).toEqual([
      op.expectedOriginal,
      op.replacement,
      0,
    ]);
  expect(read(projectLatexToDoc(applyOps(view.source, ops)).doc)).toEqual(read(view.state.doc));
  // Nothing is left to store, and nothing is there twice.
  const before = view.revisions.length;
  expect(view.stored().revisions).toHaveLength(before);
}

const FORMATTED = [
  'The slow \\textbf{kettle} boiled over \\emph{at noon}, \\underline{sang \\textbf{very} loudly}.',
  '',
  'Every station was \\emph{timed twice} by \\textbf{one} person.',
  '',
].join('\n');

describe('KF-D143 a paragraph joined to another shows all that is suggested in it', () => {
  type Act = (view: Suggesting) => Suggesting;
  /** The page shows what is stored, all of it in the text, and nothing drawn over that. */
  const isAsStored = (view: Suggesting) => {
    check(view);
    expect(view.over).toBe('');
  };
  const END = 'Nobody \\textbf{saw} it.\n\nThe end was late.\n';
  const papers: [string, string][] = [
    ['no format', 'The slow kettle boiled over.\n\nEvery station was timed.\n\n'],
    ['one format', 'The slow \\textbf{kettle} boiled over.\n\nEvery station was timed.\n\n'],
    [
      'several formats, one in another',
      'The slow \\textbf{kettle} boiled over, \\underline{sang \\textbf{very} loudly}.\n\nEvery station was \\emph{timed}.\n\n',
    ],
    [
      'formats where they are joined',
      '\\textbf{The} slow kettle boiled \\emph{over.}\n\n\\emph{Every station} was timed.\n\n',
    ],
  ];
  const joins: [string, Act][] = [
    [
      'Backspace at the start of the next',
      (v) => v.at(v.state.doc.child(0).nodeSize + 1).backspace(),
    ],
    ['Delete at its end', (v) => v.at(v.state.doc.child(0).nodeSize - 1).joinNext()],
  ];
  const between: [string, Act][] = [
    ['a save', (v) => v],
    ['a look that brings nothing', (v) => v.reloaded()],
    ['a look that brings a co-author’s words', (v) => v.others(['end was', 'very end was'])],
    ['another mode and back', (v) => v.reopened()],
  ];
  const agents: [string, [string, string]?, number?][] = [
    ['no agent'],
    ['an agent’s words in it', ['boiled', 'sang'], 0],
    ['an agent’s words in the next', ['station', 'stove'], 0],
    ['an agent’s words that come once they are joined', ['station', 'stove'], 2],
  ];

  it('v26 original: ⌘Z of what is typed in it leaves it joined, with the letter typed before', () => {
    const view = new Suggesting(FORMATTED).before('The slow').type('q').stored();
    const [first, second] = view.paragraphs as [string, string];
    view.before('Every').backspace().stored();
    expect(view.paragraphs).toEqual([first + second]);
    view.before('q').type('x y').stored().undo();
    expect([view.paragraphs, view.over]).toEqual([[first + second], '']);
    isAsStored(view);
    expect(view.undo().paragraphs).toEqual([first, second]);
    isAsStored(view);
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.redo().redo().paragraphs).toEqual([first + second]);
    isAsStored(view);
    expect(view.redo().paragraphs).toEqual([`x y${first}${second}`]);
    isAsStored(view);
  });

  const cases = papers.flatMap(([formats, paper]) =>
    joins.map(([key, join]) => [formats, key, paper, join] as const),
  );
  it.each(cases)(
    'v26: with %s, by %s: ⌘Z until nothing is left, and ⌘⇧Z back to the end',
    (_formats, _key, paper, join) => {
      for (const [gap, look] of between)
        for (const [who, words, comesAt] of agents)
          for (const joined of [2, 3]) {
            const view = new Suggesting(paper + END);
            const acts: Act[] = [
              (v) => v.at(1).plain().type('q'),
              ...Array.from({ length: joined - 1 }, () => join),
              (v) => v.at(1).type('x y'),
            ];
            const pages: string[][] = [];
            const [from, by] = words ?? ['', ''];
            /** The paragraphs, but for the last one, which a co-author changes. */
            const isPage = (i: number) => {
              look(view.stored());
              isAsStored(view);
              const page = pages[i]!.map((one) => (words ? one.replace(from, by) : one));
              expect([gap, who, joined, i, ...view.paragraphs.slice(0, -1)]).toEqual([
                ...[gap, who, joined, i],
                ...page,
              ]);
            };
            const done = (i: number) => {
              look(view.stored());
              if (words && comesAt === i) view.arrives(words);
              isAsStored(view);
              pages.push(view.paragraphs.slice(0, -1));
            };
            done(0);
            acts.forEach((act, i) => {
              act(view);
              done(i + 1);
            });
            expect(pages.at(-1)).toHaveLength(4 - joined);
            // Under Proposal C (KF-D192), ⌘Z stops at an outside change (`others` or `arrives`).
            const stopAt =
              gap === 'a look that brings a co-author’s words'
                ? acts.length
                : words && comesAt !== undefined && comesAt > 0
                  ? comesAt
                  : 0;
            for (let i = acts.length - 1; i >= stopAt; i--) {
              view.undo();
              isPage(i);
            }
            if (stopAt > 0) {
              const stopped = view.paragraphs.slice(0, -1);
              view.undo();
              expect(view.paragraphs.slice(0, -1)).toEqual(stopped);
            } else {
              expect(view.open()).toEqual(words ? [`${from} > ${by}`] : []);
              for (let i = 1; i <= acts.length; i++) {
                view.redo();
                isPage(i);
              }
            }
            expect(view.settled.filter((how) => how.startsWith('rejected'))).toEqual([]);
          }
    },
  );

  it('v26: words of the paper in it are not drawn as put in', () => {
    const view = new Suggesting(papers[0]![1] + END).at(1).type('q').stored();
    for (const [, join] of joins) join(view).stored();
    const joined = '{+q+}The slow kettle boiled over.Every station was timed.Nobody ';
    expect(view.text).toContain(joined);
    view.at(1).type('x y').stored().undo();
    expect(view.text).toContain(joined);
    expect(view.redo().text).toContain(joined.replace('q', 'x yq'));
  });

  it('v26: words struck in it, before or after it is joined, stay struck', () => {
    for (const isFirst of [true, false]) {
      const view = new Suggesting(papers[0]![1] + END);
      const strike = () => view.select('slow').cut().stored();
      if (isFirst) strike();
      joins[0]![1](view).stored();
      if (!isFirst) strike();
      const { text } = view;
      expect(text).toContain('The [-slow-] kettle boiled over.Every station');
      view.after('timed').type(' x').stored().undo();
      expect([isFirst, view.text, view.over]).toEqual([isFirst, text, '']);
      isAsStored(view);
      expect(view.undo().undo().stored().open()).toEqual([]);
    }
  });

  it('v26: an item joined after words in another were struck: ⌘Z takes back each, and leaves nothing', () => {
    const list =
      '\\begin{itemize}\n  \\item One small cup\n  \\item Two pans\n  \\item Three lids\n\\end{itemize}\n';
    const view = new Suggesting(`It sang.\n\n${list}`).select('One small').cut();
    view.before('Three').backspace().before('It').type('x y').stored();
    expect(view.undo().text).toContain('[-One small-]');
    expect(view.undo().undo().stored().open()).toEqual([]);
    expect(view.text).toBe('It sang.One small cupTwo pansThree lids');
  });

  it('v26: items of a list joined, with an agent’s words in one of them', () => {
    const list = '\\begin{itemize}\n  \\item One pot\n  \\item Two pans\n\\end{itemize}\n';
    const view = new Suggesting(list).before('One').type('q').stored();
    view.arrives(['pans', 'lids']).before('Two').backspace().stored();
    view.before('q').type('x y').stored().undo();
    expect([view.paragraphs, view.over]).toEqual([['qOne pot Two lids'], '']);
    expect(view.stored().open().sort()).toEqual([' > q', '\n  \\item > ', 'pans > lids'].sort());
  });

  const THREE = 'The slow kettle boiled over.\n\nEvery station was timed.\n\nNobody saw it.\n';
  const join: Act = (v) => v.before('Every').backspace();
  const xy: Act = (v) => v.before('q').type('x y');
  const letter: Act = (v) => v.before('The slow').type('q');
  const drawnAnew: [string, Act][] = [
    ['stored', (v) => v.stored()],
    ['stored, and another mode and back', (v) => v.stored().reopened()],
  ];
  /** The paper with one suggestion of the person's alone accepted, for each of them. */
  const eachAlone = (view: Suggesting) =>
    view.revisions
      .filter((rev) => isChangingRevision(rev) && rev.revisionId.startsWith('REV'))
      .map((rev) => applyOps(view.source, rev.sourceOps));

  it.each<[string, Act[], string]>([
    [
      'over the join, beside an agent’s words',
      [(v) => v.arrives(['timed', 'counted']), join, (v) => v.across('over.', 'Every').bold()],
      'The slow kettle boiled \\textbf{over.Every} station was counted.',
    ],
    [
      'over the join, with a letter typed before',
      [letter, join, (v) => v.across('over.', 'Every').bold()],
      'qThe slow kettle boiled \\textbf{over.Every} station was timed.',
    ],
    [
      'in it, with a letter typed before',
      [letter, join, (v) => v.select('station').bold()],
      'qThe slow kettle boiled over.Every \\textbf{station} was timed.',
    ],
    [
      'in it, and more typed after that',
      [letter, join, (v) => v.select('station').bold(), xy],
      'x yqThe slow kettle boiled over.Every \\textbf{station} was timed.',
    ],
  ])('v28: ⌘B %s: stored, taken back and brought back', (_where, acts, made) => {
    for (const [how, look] of drawnAnew) {
      const view = new Suggesting(THREE);
      const pages = [view.paragraphs];
      const accepted = [THREE];
      const isRight = () => {
        look(view);
        isAsStored(view);
        expect([how, view.shown.isHeld]).toEqual([how, false]);
        expect(view.text).not.toContain('textbf');
        for (const latex of eachAlone(view)) expect(halves(latex)).toEqual([]);
        return applyOps(view.source, view.pending());
      };
      for (const act of acts) {
        act(view);
        accepted.push(isRight());
        pages.push(view.paragraphs);
      }
      expect(accepted.at(-1)).toBe(`${made}\n\nNobody saw it.\n`);
      const mine = view.revisions[0]!.revisionId.startsWith('AGENT') ? 2 : 1;
      for (let i = acts.length; i >= mine; i--) {
        view.undo();
        expect([how, i, isRight(), view.paragraphs]).toEqual([
          ...[how, i, accepted[i - 1], pages[i - 1]],
        ]);
      }
      for (let i = mine; i <= acts.length; i++) {
        view.redo();
        expect([how, i, isRight(), view.paragraphs]).toEqual([how, i, accepted[i], pages[i]]);
      }
    }
  });

  it('v28: a word made bold in it is marked once the page is drawn anew, as it is in any paragraph', () => {
    const inIt = join(new Suggesting(THREE)).stored().select('station').bold().stored();
    const inAny = new Suggesting(THREE).select('station').bold().stored();
    for (const view of [inIt, inAny])
      expect(view.reopened().text).toContain('Every [-station-]{+*station*+} was timed.');
  });

  it.each(['Every', 'station', 'Nobody', 'saw'])(
    'v28: words typed right against “%s” in three paragraphs joined are one suggestion, which loses no word',
    (word) => {
      for (const [how, look] of drawnAnew)
        for (const put of ['x y', 'x', ' and ', 'Then, every day, a'])
          for (const isBeside of [true, false]) {
            const view = isBeside
              ? new Suggesting(THREE).arrives(['boiled', 'sang'])
              : letter(new Suggesting(THREE));
            look(view);
            look(join(view));
            look(view.before('Nobody').backspace());
            view.before(word).type(put);
            look(view);
            isAsStored(view);
            const words = (latex: string) => latex.match(/[A-Za-z]+/g)!.sort();
            for (const latex of eachAlone(view)) {
              // With what was put in taken out again, the paper's words, each once.
              const paper = latex.replace(put + word, word).replace('qThe', 'The');
              expect([how, put, isBeside, words(paper)]).toEqual([
                ...[how, put, isBeside, words(THREE)],
              ]);
            }
          }
    },
  );

  it('v28: a paragraph joined to the list before it shows no LaTeX after ⌘Z and ⌘⇧Z', () => {
    const list = '\\begin{itemize}\n  \\item One pot\n  \\item Two pans\n\\end{itemize}';
    for (const [how, look] of between.slice(0, 2)) {
      const view = new Suggesting(`It sang.\n\n${list}\n\n${THREE}`);
      look(view.before('The slow').backspace().stored());
      look(view.before('boiled').type('x ').stored());
      for (const step of ['undo', 'redo', 'undo', 'undo', 'redo', 'redo'] as const) {
        look(view[step]().stored());
        expect([how, step, view.text]).toEqual([how, step, expect.not.stringMatching(/item|\\/)]);
      }
      expect(view.text).toContain('The slow kettle {+x +}boiled over.');
    }
  });

  it('v28: a paragraph joined to a heading with a struck word stays joined, the word struck', () => {
    for (const [how, look] of drawnAnew) {
      const view = new Suggesting(`\\section{Boiling water}\n\n${THREE}`);
      look(view.select('water').cut());
      look(view.before('The slow').backspace());
      const joined = 'Boiling [-water-]The slow kettle boiled over.Every';
      expect([how, view.text]).toEqual([how, expect.stringContaining(joined)]);
      look(view.before('boiled').type('x '));
      look(view.undo());
      expect([how, view.text, view.over]).toEqual([how, expect.stringContaining(joined), '']);
      isAsStored(view);
      look(view.undo().undo());
      expect([how, ...view.open()]).toEqual([how]);
      look(view.redo().redo());
      expect([how, view.text, view.over]).toEqual([how, expect.stringContaining(joined), '']);
    }
  });

  it('v28: paragraphs joined one after another, and nothing else: one change, each word there once', () => {
    const FOUR = `${THREE}\nTwo pans sang.\n`;
    for (const [how, look] of drawnAnew) {
      const view = new Suggesting(FOUR);
      const isRight = (joined: number) => {
        look(view);
        isAsStored(view);
        expect([how, view.paragraphs.length, view.open().length]).toEqual([
          ...[how, 4 - joined, Math.min(joined, 1)],
        ]);
      };
      for (const [i, word] of ['Every', 'Nobody', 'Two'].entries()) {
        view.before(word).backspace();
        isRight(i + 1);
      }
      look(view.before('The slow').type('x '));
      for (const joined of [3, 2, 1, 0]) {
        view.undo();
        isRight(joined);
      }
      for (const joined of [1, 2, 3, 3]) {
        view.redo();
        isRight(joined);
      }
    }
  });

  it('v28: a word made bold in it, another mode, and one more paragraph joined: each word is there once', () => {
    const view = join(new Suggesting(`${THREE}\nTwo pans sang.\n`))
      .stored()
      .reopened()
      .select('station')
      .bold();
    view.stored().reopened().before('Nobody').backspace().stored().reopened();
    isAsStored(view);
    expect(view.paragraphs).toEqual([
      'The slow kettle boiled over.Every station was timed.Nobody saw it.',
      'Two pans sang.',
    ]);
    expect(view.open()).toHaveLength(1);
  });

  const papersOnDisk = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-joined-'));
  afterAll(() => fs.rmSync(papersOnDisk, { recursive: true, force: true }));
  /** What is stored, accepted in the review list `some` at a time: the paper after each time. */
  const acceptedBy = (view: Suggesting, some: (all: Revision[]) => Revision[][]): string[] => {
    const dir = fs.mkdtempSync(path.join(papersOnDisk, 'paper-'));
    const file = path.join(dir, 'kettle.tex');
    fs.writeFileSync(file, view.source);
    initProject(dir);
    const ids = new Map<Revision, string>();
    const open = view.revisions.filter(isChangingRevision);
    for (const rev of open) {
      const [writer] = rev.writtenBy!.writers;
      const revisions = [{ sourceOps: [...rev.sourceOps], explanation: '' }];
      const made = proposeRevisions(dir, writer!, { batchName: 'Joined', revisions });
      ids.set(rev, made.revisions[0]!.revisionId);
    }
    return some(open).map((revs) => {
      acceptRevisions(
        dir,
        { kind: 'human', name: 'ana' },
        revs.map((rev) => ids.get(rev)!),
      );
      return fs.readFileSync(file, 'utf8');
    });
  };

  /** Two of the person's own of which the review list would refuse one once the other is accepted. */
  const refused = (view: Suggesting): string[][] => {
    const mine = view.revisions.filter(
      (rev) =>
        isChangingRevision(rev) && rev.writtenBy!.writers.every(({ kind }) => kind === 'human'),
    );
    return mine.flatMap((rev, i) =>
      mine.slice(i + 1).flatMap((other) => {
        const isRefused = rev.sourceOps.some((a) =>
          other.sourceOps.some((b) => replacementRangesOverlap(a.from, a.to, b.from, b.to)),
        );
        const edits = [...rev.sourceOps, ...other.sourceOps];
        return isRefused ? [edits.map((op) => `${op.expectedOriginal} > ${op.replacement}`)] : [];
      }),
    );
  };

  const besides: [string, Act][] = [
    ['an agent’s words in the first', (v) => v.arrives(['boiled', 'sang'])],
    ['an agent’s words in the second', (v) => v.arrives(['timed', 'counted'])],
    ['a letter of one’s own in the first', (v) => v.before('boiled').type('r')],
    ['a letter of one’s own in the second', (v) => v.before('was').type('r')],
  ];
  const last: Act = (v) => v.before('Nobody').backspace();
  const ways: [string, Act[], string, string][] = [
    ['a space typed where Backspace joined them', [join], 'Every', ' '],
    ['a letter typed there', [join], 'Every', 'x'],
    ['a word and a space typed there', [join], 'Every', 'then '],
    ['a space typed where Delete joined them', [(v) => v.after('over.').joinNext()], 'Every', ' '],
    ['three joined, a space typed at the first place', [join, last], 'Every', ' '],
    ['three joined, a space typed at the last place', [join, last], 'Nobody', ' '],
  ];
  const typedAtJoin = besides.flatMap(([who, beside]) =>
    ways.map(([how, ...way]) => [who, how, beside, ...way] as const),
  );
  it.each(typedAtJoin)(
    'v30: beside %s, %s: each suggestion can be accepted alone, in any order',
    (_who, _how, beside, acts, word, put) => {
      const whole = `\\documentclass{article}\n\\begin{document}\nIt is made up.\n\n${THREE}\\end{document}\n`;
      const view = beside(new Suggesting(whole)).stored();
      for (const act of acts) act(view).stored();
      view.before(word).type(put).stored();
      isAsStored(view);
      const page = applyOps(view.source, view.pending());
      expect(page).toContain(`.${put}${word}`);
      const open = view.revisions.filter(isChangingRevision);
      for (const order of [open, [...open].reverse()])
        expect(acceptedBy(view, () => order.map((rev) => [rev]))).toEqual(
          order.map((_rev, i) => {
            const so = order.slice(0, i + 1).flatMap((rev) => rev.sourceOps);
            return i === order.length - 1 ? page : applyOps(view.source, so);
          }),
        );
      expect(acceptedBy(view, (all) => [all])).toEqual([page]);
      expect(open).toHaveLength(1 + acts.length);
      // ⌘Z takes back what was typed, then each join.
      for (let i = acts.length; i > 0; i--) {
        view.undo().stored();
        isAsStored(view);
        expect(view.open().filter((edit) => edit === '\n\n > ')).toHaveLength(i);
      }
    },
  );

  it('v28: the page is as stored, whatever is joined, made bold, typed and struck beside an agent’s words, and ⌘Z takes back all of it (property)', () => {
    const acts = fc.record({
      act: fc.constantFrom(
        ...(['type', 'cut', 'bold', 'bold', 'back', 'next'] as const),
        ...(['agent', 'undo', 'undo', 'redo', 'look', 'mode'] as const),
      ),
      at: fc.nat(),
      to: fc.nat(8),
    });
    const words: [string, string][] = [
      ['boiled', 'sang'],
      ['station', 'stove'],
      ['saw', 'heard'],
    ];
    fc.assert(
      fc.property(
        fc.constantFrom(...papers),
        fc.array(acts, { minLength: 2, maxLength: 7 }),
        ([, paper], steps) => {
          const view = new Suggesting(paper + END);
          const agents = [...words];
          let hasBegun = false;
          let isFirst = true;
          for (const { act, at, to } of steps) {
            if (act === 'agent') isFirst &&= !hasBegun;
            else hasBegun = true;
            const count = view.state.doc.childCount;
            let end = 0;
            for (let i = 0; i <= at % Math.max(1, count - 1); i++)
              end += view.state.doc.child(i).nodeSize;
            if (act === 'type') view.anywhere(at, 0).type('x y');
            else if (act === 'cut') view.anywhere(at, to).cut();
            else if (act === 'bold') view.anywhere(at, to + 1).bold();
            else if (act === 'back' && count > 1) view.at(end + 1).backspace();
            else if (act === 'next' && count > 1) view.at(end - 1).joinNext();
            else if (act === 'agent' && agents.length > 0) view.arrives(agents.shift()!);
            else if (act === 'undo') view.undo();
            else if (act === 'redo') view.redo();
            else if (act === 'look') view.reloaded();
            else if (act === 'mode') view.stored().reopened();
            view.stored();
            expect(view.shown.isHeld).toBe(false);
            expect(view.paragraphs.join('')).not.toMatch(/[\\{}]/);
            for (const latex of eachAlone(view)) expect(halves(latex)).toEqual([]);
            // An agent's words that come in on the person's own wait over them.
            if (view.over) return;
            isAsStored(view);
            if (isFirst) expect(refused(view)).toEqual([]);
          }
          // Words an agent changes since are not the person's to take back any more.
          if (!isFirst) return;
          for (let i = 0; i < 2 * steps.length; i++) view.undo().stored();
          expect(view.paragraphs).toHaveLength(4);
          const left = view
            .pending()
            .filter(({ replacement }) => !/sang|stove|heard/.test(replacement));
          expect(left).toEqual([]);
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe('KF-D137 a heading cut in two, its text on the next line', () => {
  it('Enter in the middle of a heading stores the break alone, and it is drawn as that again', () => {
    const view = new Suggesting('\\section{Boiling water}\nIt sang.\n').after('Boil').enter();
    const shown = view.text;
    check(view);
    expect(view.open()).toEqual([' > }\n\n\\section{']);
    expect(view.reopened().text).toBe(shown);
  });
});

describe('KF-D137 v21: a percent sign typed in Suggesting', () => {
  it.each(['Boiling', 'It sang.', 'Cups', 'A kettle.'])(
    'after “%s” is stored as the sign',
    (words) => {
      const source = [
        '\\section{Boiling}',
        '',
        'It sang.',
        '',
        '\\begin{itemize}\n  \\item Cups\n\\end{itemize}',
        '',
        '\\begin{figure}\n\\includegraphics{kettle}\n\\caption{A kettle.}\n\\end{figure}',
        '',
      ].join('\n');
      const view = new Suggesting(source).after(words).type(' 5%').type(' of');
      check(view);
      expect(view.open()).toEqual([' >  5\\% of']);
      const shown = view.text;
      expect(view.reopened().text).toBe(shown);
      expect(view.undo().undo().undo().undo().undo().undo().stored().open()).toEqual([]);
      expect(view.text).not.toContain('5');
    },
  );

  it('one ⌘Z takes it back, and one Backspace takes it out', () => {
    const view = new Suggesting('It sang.\n').after('sang').type('%');
    expect(view.stored().open()).toEqual([' > \\%']);
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.type('%').backspace().stored().open()).toEqual([]);
  });
});

describe('KF-D133 suggestions at the edges of formatted words', () => {
  it.each<[string, (view: Suggesting) => Suggesting, string]>([
    ['Enter after a bold word', (v) => v.after('kettle').enter(), ' > \n\n'],
    ['Enter and words after it', (v) => v.after('kettle').enter().type('Then'), ' > \n\nThen'],
    ['plain words typed after it', (v) => v.after('kettle').plain().type(' pot'), ' >  pot'],
    ['paragraphs pasted after it', (v) => v.after('kettle').paste('One', 'two'), ''],
    ['words struck across its end', (v) => v.selectFrom('tle', 6).cut(), 'tle} bo > }'],
  ])('%s keeps the braces', (_name, act, stored) => {
    const view = act(new Suggesting(FORMATTED));
    check(view);
    if (stored) expect(view.open()).toEqual([stored]);
    const shown = view.text;
    expect(view.undo().undo().stored().open()).toEqual([]);
    expect(view.redo().redo().text).toBe(shown);
    check(view);
  });

  it('a word typed over the first of formatted ones is stored once after ⌘Z and ⌘Y', () => {
    const view = new Suggesting(FORMATTED).select('timed').type('seen').undo().redo();
    expect(view.text).toContain('[-timed-]{+seen+} twice');
    check(view);
    expect(view.open()).toHaveLength(1);
    expect(view.undo().stored().open()).toEqual([]);
  });

  it('nor is it stored twice when a suggestion or a pull comes in before it is stored', () => {
    for (const comes of [
      (view: Suggesting) => view.arrives(['slow', 'old']),
      (view: Suggesting) => view.others(['The slow', 'One very slow']),
    ]) {
      const view = comes(new Suggesting(FORMATTED).select('timed').type('seen'));
      check(view);
      expect(view.text).toContain('[-timed-]{+seen+} twice');
    }
  });

  it('⌘Z of what was typed after a format was changed stores the format once, no command cut in two', () => {
    for (const [words, stored] of [
      ['very', '\\textbf{very} > very'],
      ['timed', '\\emph{timed > \\textbf{\\emph{timed}}\\emph{'],
    ] as const) {
      const view = new Suggesting(FORMATTED).select(words).bold();
      expect(
        view
          .after(words === 'very' ? 'slow' : 'station')
          .type(' x')
          .undo()
          .stored()
          .open(),
      ).toEqual([stored]);
      check(view);
      expect(view.over).toBe('');
    }
  });

  it.each<[string, (view: Suggesting) => Suggesting, string]>([
    ['Enter over some words', (v) => v.selectFrom('imed twice', 6).enter(), 'Every st'],
    [
      'Enter over the last words after pasted paragraphs',
      (v) => v.before('The slow').paste('One', 'two').across('ery', '.').enter(),
      'One',
    ],
    [
      'Enter over the last words and at the start',
      (v) => v.across('oudly', '.').enter().after('T').enter(),
      'T',
    ],
    [
      'two changes of a paragraph with a format in another',
      (v) => v.before('loudly').backspace().before('he slow').backspace().after('very').type('x y'),
      'T',
    ],
    [
      'two paragraphs joined, and cut there again over some words',
      (v) => v.before('Every').backspace().selectFrom('oudly', 6).enter(),
      'The slow',
    ],
    [
      'two paragraphs joined, and Enter before them',
      (v) => v.before('Every').backspace().before('The slow').enter(),
      'The slow',
    ],
  ])('⌘Z of what was typed after %s leaves that in the text', (_name, act, where) => {
    const view = act(new Suggesting(FORMATTED));
    const { paragraphs } = view;
    expect(view.before(where).type('x y').undo().over).toBe('');
    expect(view.paragraphs).toEqual(paragraphs);
    check(view);
  });

  it('a space typed over a letter is stored once, with ⌘Z of what was typed after it', () => {
    const list = '\\begin{itemize}\n  \\item One pot\n  \\item Two\n\\end{itemize}\n';
    const view = new Suggesting(list).selectFrom('One pot', 1).type(' ').after('Two').type(' more');
    expect(view.undo().stored().open()).toEqual(['O >  ']);
    expect(view.over).toBe('');
  });

  it('is stored as the page shows it also where a line of the file ends', () => {
    const view = new Suggesting('The slow kettle\nboiled over.\n').after('kettle').enter();
    expect(view.paragraphs).toEqual(['The slow kettle', ' boiled over.']);
    expect(view.stored().open()).toEqual([' > \n ']);
    expect(applyOps(view.source, view.pending())).toBe('The slow kettle\n\n boiled over.\n');
  });

  it.each<[string, (view: Suggesting) => Suggesting]>([
    ['typed over across its start', (v) => v.across('was', 'tim').type('is')],
    ['struck across its end', (v) => v.across('wice', ' by').cut()],
    ['bold across its start', (v) => v.across('was', 'timed').bold()],
    ['plain words typed in it', (v) => v.after('timed').plain().type(' and')],
  ])(
    '%s drops colliding unstored typing cleanly when others change that paragraph (KF-D192)',
    (_name, act) => {
      const paper = 'The slow kettle boiled.\n\nEvery station was \\emph{timed twice} by one.\n';
      const pulls: Record<string, [string, string]> = {
        gets: ['was', 'gets'],
        once: ['twice', 'once'],
        plain: ['\\emph{timed twice}', 'timed twice'],
      };
      for (const [name, change] of Object.entries(pulls)) {
        const view = act(new Suggesting(paper)).others(change);
        expect([name, view.stored().open()]).toEqual([name, []]);
        expect(view.droppedBanner).toBeTruthy();
        const accepted = applyOps(view.source, view.pending());
        expect([name, openBraces(accepted)]).toEqual([name, 0]);
        check(view);
      }
    },
  );

  it('never leaves a brace open or a word stored that is not shown, whatever is done (property)', () => {
    const acts = fc.oneof(
      fc.record({
        act: fc.constantFrom('type', 'cut', 'back', 'enter'),
        at: fc.nat(),
        to: fc.nat(12),
      }),
      fc.record({
        act: fc.constantFrom('type', 'cut', 'back', 'paste', 'plain'),
        at: fc.nat(),
        to: fc.nat(3),
      }),
      fc.record({ act: fc.constantFrom('undo', 'undo', 'redo', 'store') }),
    );
    fc.assert(
      fc.property(fc.array(acts, { minLength: 1, maxLength: 7 }), (steps) => {
        const view = new Suggesting(FORMATTED);
        for (const step of steps) {
          if (!('at' in step)) {
            if (step.act === 'store') check(view);
            else if (step.act === 'undo') view.undo();
            else view.redo();
            continue;
          }
          view.anywhere(step.at, step.act === 'back' || step.act === 'plain' ? 0 : step.to);
          if (step.act === 'type') view.type('x y');
          else if (step.act === 'cut') view.cut();
          else if (step.act === 'back') view.backspace();
          else if (step.act === 'enter') view.enter();
          else if (step.act === 'paste') view.paste('One', 'two');
          else view.plain().type('q');
        }
        check(view);
      }),
      { numRuns: 400 },
    );
  });

  it('KF-D144 original: Enter over some words, a format there changed by another, drops colliding edit cleanly', () => {
    const view = new Suggesting(FORMATTED)
      .selectFrom('at noon', 8)
      .enter()
      .others(['at noon', 'at dusk']);
    expect(view.paragraphs[0]).toBe('The slow kettle boiled over at dusk, sang very loudly.');
    expect(view.droppedBanner).toBeTruthy();
    expect(view.stored().open()).toEqual([]);
    check(view);
  });

  it.each<[string, string]>([
    ['bold', '\\textbf{boiled over}'],
    ['two formats', '\\emph{\\textbf{boiled over}}'],
    ['a group', '{\\small boiled over}'],
    ['a formula', '$boiled over$'],
  ])(
    'KF-D144 v1: Enter in words another then puts in %s drops colliding unstored Enter cleanly',
    (_name, by) => {
      const view = new Suggesting('It boiled over at noon.\n').after('boiled').enter();
      view.others(['boiled over', by]);
      expect(view.droppedBanner).toBeTruthy();
      expect(view.stored().open()).toEqual([]);
      expect(halves(applyOps(view.source, view.pending()))).toEqual([]);
    },
  );

  it.each<[string, string[]]>([
    ['a formula', ['$', 'x', '$']],
    ['a brace', ['{', 'so', '}']],
    ['a format', ['\\emph{', 'so', '}']],
    ['an environment', ['\\begin{center}', 'so', '\\end{center}']],
  ])('KF-D144 v2: %s typed letter by letter is stored once it is whole', (_name, parts) => {
    const view = new Suggesting('It boiled over.\n\nTwo cups waited.\n').after('over').type(' so');
    expect(view.stored().open()).toEqual([' >  so']);
    let typed = ' so';
    parts.forEach((part, i) => {
      view.after(typed).type(part);
      typed += part;
      const isWhole = i === parts.length - 1;
      // Until then it is on the page, and what was stored before it stays stored.
      expect(view.stored().open()).toEqual([` > ${isWhole ? typed : ' so'}`]);
      expect(view.shown.isHeld).toBe(!isWhole);
      expect(view.paragraphs[0]).toBe(`It boiled over${typed}.`);
      // Drawn anew when an agent suggests in another paragraph: what is half stays as typed.
      view.arrives(['Two', 'Three']);
      if (!isWhole) expect(view.paragraphs[0]).toBe(`It boiled over${typed}.`);
      view.decide('Three', 'rejected');
    });
    expect(view.settled).toEqual([]);
    // Typing in the same paragraph after the last `arrives` (none arrived after `parts.at(-1)`? `arrives` ran on the last iteration too, so ⌘Z stops there).
    const beforeUndo = view.stored().open();
    expect(view.undo().stored().open()).toEqual(beforeUndo);
    expect(view.shown.isHeld).toBe(false);
  });

  it('KF-D144 v2: nor are the names of two environments, both cut short, a pair', () => {
    const view = new Suggesting('It boiled over.\n').after('over').type('\\begin{ce\\end{cen');
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
  });

  it('KF-D144 v3: a sign alone stays on the page through a pull in another paragraph, and ⌘Z stops at the pull', () => {
    const view = new Suggesting('It cost five.\n\nThe timer was red.\n')
      .after('cost')
      .type(' {5 or');
    expect(view.stored().open()).toEqual([]);
    view.others(['red', 'blue']);
    expect(view.paragraphs).toEqual(['It cost {5 or five.', 'The timer was blue.']);
    expect(view.stored().open()).toEqual([]);
    // What else is typed is stored beside it; ⌘Z undoes typing after the pull, then stops at the pull.
    view.after('timer').type(' there');
    expect(view.stored().open()).toEqual([' >  there']);
    expect(view.shown.isHeld).toBe(true);
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
    expect(view.undo().stored().shown.isHeld).toBe(true);
  });

  const PLAIN = 'It boiled over.\n\nThe timer was red.\n';
  /** Whether the text can be typed on as it is shown, and what is shown is what is stored. */
  const isDollar = (view: Suggesting) => {
    const signs: string[] = [];
    view.state.doc.descendants((node) => {
      if (node.type.name === 'escape_char') signs.push(String(node.attrs.raw));
    });
    return signs;
  };

  it('KF-D144 v11: a $ typed alone is a dollar sign once the paragraph is left, and one with a second a formula', () => {
    const view = new Suggesting(PLAIN).after('over.').type(' It cost $5 per unit.');
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.halfAlone).toEqual({
      ...{ half: '$', other: '$', isEnd: false },
      words: '5 per unit.',
    });
    view.after('timer');
    expect(isDollar(view)).toEqual(['\\$']);
    expect(view.stored().open()).toEqual([' >  It cost \\$5 per unit.']);
    expect(view.shown.isHeld).toBe(false);
    // ⌘Z takes back what was typed, not only the backslash.
    expect(view.undo().stored().open()).toEqual([]);
    expect(view.text).toBe('It boiled over.The timer was red.');
    // A formula begun and ended in the paragraph.
    view.after('timer').type(' of $x').stored().type('$ seconds').after('It');
    expect(view.stored().open()).toEqual([' >  of $x$ seconds']);
  });

  it.each<[string, (view: Suggesting) => Suggesting, string]>([
    ['with Enter', (v) => v.enter().type('More.'), ' >  At \\$5.\n\nMore.'],
    ['when the view loses the keys', (v) => v.blur(), ' >  At \\$5.'],
    [
      'pasted, then left',
      (v) => v.paste('', 'Or $6 each.', 'So.'),
      ' >  At \\$5.\n\nOr \\$6 each.\n\nSo.',
    ],
    ['and typed in again', (v) => v.blur().type(' Not $6.').blur(), ' >  At \\$5. Not \\$6.'],
    ['beside a formula', (v) => v.type(' Or $x$.').blur(), ' >  At \\$5. Or $x$.'],
  ])('KF-D144 v11: left %s', (_name, act, stored) => {
    const view = act(new Suggesting(PLAIN).after('over.').type(' At $5.'));
    expect(view.stored().open()).toEqual([stored]);
    expect(view.shown.isHeld).toBe(false);
  });

  it('KF-D144 v11: each ⌘Z takes back what was done, also after Enter, and all signs of a paste at once', () => {
    const view = new Suggesting(PLAIN).after('over.').type(' At $5.').enter().type('More.');
    expect(view.undo().paragraphs.slice(0, 2)).toEqual(['It boiled over. At 5.', '']);
    expect(view.undo().paragraphs.slice(0, 2)).toEqual([
      'It boiled over. At 5.',
      'The timer was red.',
    ]);
    expect(view.undo().stored().open()).toEqual([]);
    view.after('over.').paste(' At $5.', 'Or $6.', 'So $7.').blur();
    expect(view.stored().open()).toEqual([' >  At \\$5.\n\nOr \\$6.\n\nSo \\$7.']);
    expect(view.undo().stored().open()).toEqual([]);
  });

  it('KF-D144 v11: one key takes the dollar sign out, as any letter', () => {
    const view = new Suggesting(PLAIN).after('over.').type(' At $').blur().backspace();
    expect(view.stored().open()).toEqual([' >  At ']);
  });

  it('KF-D144 v11: a $ of the paper, or in what an agent suggests, is left as it is', () => {
    const view = new Suggesting('It costs $5.\n\nThe timer was red.\n').arrives(['red', 'at $6']);
    view.after('costs').type(' now').after('timer').type(' here').blur();
    expect(isDollar(view)).toEqual([]);
    expect(view.stored().open()).toEqual(['red > at $6', ' >  now', ' >  here']);
  });

  const typedAround = (view = new Suggesting(PLAIN)) =>
    view.after('over.').enter().type('One.').enter().type('Cups {hot.').enter().type('Two.');

  it('KF-D144 v12: only the paragraph with half of a pair waits: those before and after it are stored', () => {
    const view = typedAround().stored();
    const page = ['It boiled over.', 'One.', 'Cups {hot.', 'Two.', 'The timer was red.'];
    expect(view.open()).toEqual([' > \n\nOne.\n\nTwo.']);
    expect([view.paragraphs, view.shown.isHeld]).toEqual([page, true]);
    expect(view.shown.halfAlone).toEqual({ half: '{', other: '}', isEnd: false, words: 'hot.' });
    // Nothing new to store, nothing is.
    const { length } = view.revisions;
    expect(view.stored().stored().revisions).toHaveLength(length);
    // Typed on around it.
    view.after('Two.').type(' More.').enter().type('Three.').stored();
    expect(view.open()).toEqual([' > \n\nOne.\n\nTwo. More.\n\nThree.']);
    // The other half: it is stored where it stands.
    view.after('hot').type('}').stored();
    expect(view.open()).toEqual([' > \n\nOne.\n\nCups {hot}.\n\nTwo. More.\n\nThree.']);
    expect(view.shown.isHeld).toBe(false);
    for (let i = 0; i < 12; i++) view.undo();
    expect(view.stored().open()).toEqual([]);
    expect(view.settled.filter((how) => how.startsWith('rejected'))).toEqual([]);
  });

  it.each<[string, (view: Suggesting) => Suggesting, string[]]>([
    [
      'the first of them',
      (v) => v.after('over.').type(' So {hot').enter().type('Two.'),
      [' > \n\nTwo.'],
    ],
    [
      'the last, in front of words that were there',
      (v) => v.before('timer').type('one').enter().type('so {hot '),
      [' > one\n\n'],
    ],
    [
      'the first item of a list',
      (v) => v.after('red.').enter().list().type('a {b').enter().type('c').enter().type('d'),
      [' > \n\n\\begin{itemize}\n  \\item c\n  \\item d\n\\end{itemize}'],
    ],
    ['words typed over others', (v) => v.select('timer').type('cl}ock').enter().type('Two.'), []],
    [
      'the beginning of an environment, until its end is typed',
      (v) => v.after('over.').enter().type('\\begin{quote}').enter().type('So.'),
      [' > \n\nSo.'],
    ],
  ])('KF-D144 v12: only %s waits', (_name, act, stored) => {
    const view = act(new Suggesting(PLAIN));
    const page = view.paragraphs;
    if (stored.length > 0) expect(view.stored().open()).toEqual(stored);
    expect(view.stored().paragraphs).toEqual(page);
    expect(view.shown.isHeld).toBe(true);
    for (const op of view.pending()) expect(halves(applyOps(view.source, [op]))).toEqual([]);
    for (let i = 0; i < 12; i++) view.undo();
    expect([view.stored().open(), view.paragraphs]).toEqual([
      [],
      ['It boiled over.', 'The timer was red.'],
    ]);
  });

  it('KF-D144 v12: LaTeX typed over several paragraphs is stored whole once its end is there', () => {
    const view = new Suggesting(PLAIN).after('over.').enter().type('\\begin{quote}').enter();
    view.type('So.').stored().enter().type('\\end{quote}').stored();
    expect(view.open()).toEqual([' > \n\n\\begin{quote}\n\nSo.\n\n\\end{quote}']);
  });

  const waiting = ['It boiled over.', 'One.', 'Cups {hot.', 'Two.', 'The timer was red.'];
  const whole = ' > \n\nOne.\n\nCups {hot}.\n\nTwo.';

  it('KF-D144 v13: what waits is there again once the paper is opened again, also when others changed it', () => {
    for (const meanwhile of [
      () => {},
      (v: Suggesting) => v.changed(['It boiled', 'The water boiled']),
      (v: Suggesting) => v.changed(['The timer was red.', 'The clock was red.']),
    ]) {
      const view = typedAround().stored();
      view.away(() => void meanwhile(view));
      expect(view.paragraphs.slice(1, 4)).toEqual(waiting.slice(1, 4));
      expect(view.paragraphs).toHaveLength(5);
      expect(view.stored().open()).toEqual([' > \n\nOne.\n\nTwo.']);
      expect(view.shown.isHeld).toBe(true);
      view.after('hot').type('}').stored();
      expect([view.open(), view.shown.isHeld]).toEqual([[whole], false]);
      expect(view.settled).toEqual([]);
    }
  });

  it('KF-D144 v13: also in words that were stored, or that an agent put in', () => {
    const mine = new Suggesting(PLAIN).after('over').type(' so').stored().type(' {hot').stored();
    expect(mine.away().paragraphs[0]).toBe('It boiled over so {hot.');
    expect(mine.stored().open()).toEqual([' >  so']);
    expect(mine.after('hot').type('}').stored().open()).toEqual([' >  so {hot}']);
    const agents = new Suggesting(PLAIN).arrives(['red', 'dark blue']);
    agents.after('dark').type(' {hot').stored();
    expect(agents.away().paragraphs[1]).toBe('The timer was dark {hot blue.');
    agents.after('hot').type('}').stored();
    expect(agents.open()).toEqual(['red > dark {hot} blue']);
    expect(agents.settled).toEqual([]);
  });

  it('KF-D144 v13: of two changes stored together, one typed in while the host answers, the other stays', () => {
    const view = new Suggesting(PLAIN).before('It').type('{').after('over').type('}').stored();
    expect(view.revisions).toHaveLength(1);
    view
      .after('timer')
      .type('s')
      .stored(() => void view.after('{').type('so '));
    expect(view.paragraphs[0]).toBe('{so It boiled over}.');
    view.arrives(['red', 'blue']).stored();
    expect(view.paragraphs[0]).toBe('{so It boiled over}.');
    expect(view.open()).toContain(' > }');
  });

  const decisions: [string, (view: Suggesting) => Suggesting, string[], string[]][] = [
    ['accepted', (v) => v.decide('\n\nOne.\n\nTwo.', 'accepted'), waiting, [' > \n\nCups {hot}.']],
    [
      'rejected',
      (v) => v.decide('\n\nOne.\n\nTwo.', 'rejected'),
      ['It boiled over.', 'Cups {hot.', 'The timer was red.'],
      [' > \n\nCups {hot}.'],
    ],
    ['given a note', (v) => v.noted('\n\nOne.\n\nTwo.'), waiting, [whole]],
  ];
  it.each(decisions.flatMap((one) => [false, true].map((isAway) => [...one, isAway] as const)))(
    'KF-D144 v14: what was stored around it is %s: what waits stays (%#)',
    (_name, decide, page, stored, isAway) => {
      const view = typedAround().stored();
      if (isAway) view.away(() => void decide(view));
      else decide(view);
      expect(view.paragraphs).toEqual(page);
      expect(view.stored().paragraphs).toEqual(page);
      expect(view.shown.isHeld).toBe(true);
      view.after('hot').type('}').stored();
      const open = view.pending().map((op) => op.replacement.trim());
      expect(open).toEqual(stored.map((one) => one.replace(' > ', '').trim()));
      expect(view.paragraphs).toEqual(page.map((words) => words.replace('hot', 'hot}')));
    },
  );

  it('KF-D144 v13: nothing typed is lost, nor there twice, whatever waits and is decided meanwhile (property)', () => {
    const paper = 'It boiled over.\n\nThe timer was red.\n\nNobody saw it.\n';
    const signs = ['$', '{', '}', '\\begin{center}', '\\end{center}'];
    const pulls: [string, string][] = [
      ['boiled', 'ran'],
      ['timer', 'big clock'],
      ['Nobody', 'No one'],
    ];
    const acts = fc.record({
      act: fc.constantFrom(
        ...['letter', 'letter', 'sign', 'enter', 'blur', 'store', 'store', 'away'],
        ...['accept', 'reject', 'pull'],
      ),
      at: fc.nat(),
    });
    /** All of the page, also what is LaTeX there or drawn over it, but for what is struck. */
    const page = (view: Suggesting) => {
      const all: string[] = [];
      view.state.doc.descendants(({ text, attrs, marks }) => {
        if (marks.some(({ type }) => type.name === 'pending_delete')) return;
        all.push(text ?? String(attrs.raw ?? attrs.rawLatex ?? ''));
      });
      const over = [...view.over.matchAll(/\{\+(.*?)\+\}/gs)].map(([, words]) => words);
      return [...all, ' / ', ...over].join('');
    };
    fc.assert(
      fc.property(fc.array(acts, { minLength: 3, maxLength: 12 }), (steps) => {
        const view = new Suggesting(paper);
        // One letter each: typing beside it, or Enter, cannot cut it.
        const typed: string[] = [];
        const rejected: string[] = [];
        let isPulled = false;
        for (const { act, at } of steps) {
          // What the person does themselves, an accept too, takes nothing off the page (KF-D195).
          if (!isPulled) expect(view.banners).toEqual([]);
          // One in conflict is not accepted.
          const open = view.revisions.filter(({ status }) => status === 'pending');
          const words = open[at % Math.max(1, open.length)]?.sourceOps[0]!.replacement;
          if (act === 'letter') {
            typed.push(String.fromCharCode(0x3b1 + typed.length));
            view.anywhere(at, 0).type(typed.at(-1)!);
          } else if (act === 'sign') view.anywhere(at, 0).type(signs[at % signs.length]!);
          else if (act === 'enter') view.anywhere(at, 0).enter();
          else if (act === 'blur') view.blur();
          else if (act === 'store') view.stored();
          else if (act === 'away') view.stored().away();
          else if (act === 'pull') {
            const [was, by] = pulls[at % pulls.length]!;
            if (!view.saved.includes(was)) continue;
            view.others([was, by]);
            isPulled = true;
          } else if (words) {
            const isIt = (rev: Revision) =>
              isChangingRevision(rev) && rev.sourceOps[0]!.replacement === words;
            const [rev, ...same] = view.stored().revisions.filter(isIt);
            if (rev?.status !== 'pending' || same.length > 0) continue;
            view.decide(words, act === 'accept' ? 'accepted' : 'rejected');
            if (act === 'reject')
              rejected.push(...rev.sourceOps.flatMap((op) => [...op.replacement]));
          }
        }
        view.stored().away().stored();
        if (!isPulled) expect(view.banners).toEqual([]);
        const shown = page(view);
        for (const letter of typed) {
          const count = shown.split(letter).length - 1;
          // On the page once; one a pull met before it was stored is in the banner's words instead.
          const isTold = view.banners.some((words) => words.includes(letter));
          const isRight = rejected.includes(letter)
            ? count === 0
            : count === 1 || (isTold && count === 0);
          expect([letter, isRight, count, shown]).toEqual([letter, true, count, shown]);
        }
      }),
      { numRuns: 400 },
    );
  });

  it('KF-D144 v4: two halves over each other are no pair: both wait', () => {
    const view = new Suggesting('One \\textbf{cup} here.\n\nThe timer was red.\n');
    view.across('One', 'cup').type('}').others(['red', 'blue']);
    view.before('p').type('{');
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
  });

  it('KF-D144 v4: one end of a format over paragraphs is struck only with the other', () => {
    const paper = 'One line.\n\n{\\small\n\nTwo lines.\n\n}\n\nThe last.\n';
    const view = new Suggesting(paper).choose('{\\small').cut();
    expect(view.stored().open()).toEqual([]);
    expect(view.shown.isHeld).toBe(true);
    view.choose('}').cut();
    expect(view.stored().shown.isHeld).toBe(false);
    const [together, ...others] = view.revisions.filter((rev) => rev.status === 'pending');
    expect(others).toEqual([]);
    expect(together!.sourceOps).toHaveLength(2);
    expect(halves(applyOps(view.source, together!.sourceOps))).toEqual([]);
  });

  it('stores no half of a format either when others change words and formats meanwhile (property)', () => {
    const pulls: [string, string][] = [
      ['was', 'gets'],
      ['twice', 'once'],
      ['\\emph{timed', 'timed \\emph{all'],
      ['\\textbf{kettle}', 'kettle'],
      ['at noon', 'at dusk'],
      ['\\textbf{very} loudly', 'loudly'],
    ];
    const acts = fc.record({
      act: fc.constantFrom(
        'type',
        'cut',
        'bold',
        'plain',
        'enter',
        'undo',
        'store',
        'pull',
        'pull',
      ),
      at: fc.nat(),
      to: fc.nat(12),
    });
    fc.assert(
      fc.property(fc.array(acts, { minLength: 2, maxLength: 7 }), (steps) => {
        const view = new Suggesting(FORMATTED);
        for (const { act, at, to } of steps) {
          const [words, by] = pulls[at % pulls.length]!;
          if (act === 'undo') view.undo();
          else if (act === 'store') view.stored();
          else if (act === 'pull') {
            if (view.saved.includes(words)) view.others([words, by]);
          } else {
            view.anywhere(at, act === 'plain' ? 0 : to);
            if (act === 'type') view.type('x y');
            else if (act === 'cut') view.cut();
            else if (act === 'bold') view.bold();
            else if (act === 'enter') view.enter();
            else view.plain().type('q');
          }
        }
        view.stored();
        for (const { status, sourceOps } of view.revisions)
          if (status === 'pending')
            expect([sourceOps, openBraces(applyOps(view.source, sourceOps))]).toEqual([
              sourceOps,
              0,
            ]);
      }),
      { numRuns: 400 },
    );
  });

  it('KF-D144 stores no half of a pair, whatever is typed and struck and others change (property)', () => {
    const paper = [
      'The \\textbf{slow} kettle cost $x + 1$ pounds \\emph{at noon}.',
      '',
      '{\\small',
      '',
      'Two \\underline{lines \\emph{here}} at once.',
      '',
      '}',
      '',
      '\\begin{itemize}\n  \\item One \\textbf{cup}\n  \\item Two $y$ cups\n\\end{itemize}',
      '',
    ].join('\n');
    const pulls: [string, string][] = [
      ['kettle', '\\emph{kettle}'],
      ['$x + 1$', 'five'],
      ['at noon', 'at dusk'],
      ['\\underline{lines', 'lines \\underline{all'],
      ['lines \\emph{here}', 'words'],
      ['pounds', '$p$ or $q$'],
      ['\\textbf{cup}', 'cup'],
      ['{\\small\n\n', ''],
    ];
    const acts = fc.record({
      act: fc.constantFrom(
        'type',
        'sign',
        'cut',
        'bold',
        'plain',
        'enter',
        'undo',
        'store',
        'pull',
      ),
      at: fc.nat(),
      to: fc.nat(12),
    });
    const signs = ['$', '{', '}', '\\emph{', '\\begin{center}', '\\end{center}'];
    fc.assert(
      fc.property(fc.array(acts, { minLength: 2, maxLength: 7 }), (steps) => {
        const view = new Suggesting(paper);
        const isWhole = () => {
          const lacks = halves(view.source);
          for (const { status, sourceOps } of view.revisions) {
            if (status !== 'pending') continue;
            const left = halves(applyOps(view.source, sourceOps));
            for (const half of lacks) if (left.includes(half)) left.splice(left.indexOf(half), 1);
            expect([sourceOps, left]).toEqual([sourceOps, []]);
          }
        };
        for (const { act, at, to } of steps) {
          const [words, by] = pulls[at % pulls.length]!;
          if (act === 'undo') view.undo();
          else if (act === 'store') {
            view.stored();
            isWhole();
          } else if (act === 'pull') {
            if (view.saved.includes(words)) view.others([words, by]);
          } else {
            view.anywhere(at, act === 'plain' ? 0 : to);
            if (act === 'type') view.type('x y');
            else if (act === 'sign') view.type(signs[at % signs.length]!);
            else if (act === 'cut') view.cut();
            else if (act === 'bold') view.bold();
            else if (act === 'enter') view.enter();
            else view.plain().type('q');
          }
        }
        view.stored();
        isWhole();
      }),
      { numRuns: 400 },
    );
  });
});

describe('KF-D133 suggestions where the file has no words', () => {
  it('a list begun after the last paragraph is stored, and Suggesting goes on', () => {
    const view = new Suggesting('One line.\n').after('line.').enter().list().type('an item');
    check(view);
    expect(view.open()).toHaveLength(1);
    expect(view.open()[0]).toContain('\\item an item');
    view.after('One').type(' more');
    check(view);
    expect(view.undo().undo().undo().undo().stored().open()).toEqual([]);
  });

  it('all of the text deleted, or typed over, is one suggestion', () => {
    for (const act of [
      (view: Suggesting) => view.all().cut(),
      (view: Suggesting) => view.all().type('New.'),
      (view: Suggesting) => view.all().cut().type('New.'),
    ]) {
      const view = act(new Suggesting('One line.\n\nAnother line.\n'));
      check(view);
      expect(view.open()).toHaveLength(1);
      expect(view.undo().undo().stored().open()).toEqual([]);
      expect(view.text).toBe('One line.Another line.');
    }
  });
});

describe('KF-D187 unstored Suggesting edits across close and reopen', () => {
  const PLAIN = 'It boiled over.\n\nThe timer was red.\n';

  it('restores and syncs words typed within the coalescing window before closing', () => {
    const view = new Suggesting(PLAIN).after('over').type(' fast').away();
    expect(view.paragraphs[0]).toBe('It boiled over fast.');
    expect(view.shown.isHeld).toBe(false);
    expect(view.stored().open()).toEqual([' >  fast']);
    expect(view.shown.heldIn(view.state.doc)).toBeUndefined();
  });

  it('restores and syncs edits when closing while suggest.sync is in flight and dropped', () => {
    const view = new Suggesting(PLAIN).after('over').type(' fast');
    view.beginSync();
    view.after('fast').type(' now').away();
    expect(view.paragraphs[0]).toBe('It boiled over fast now.');
    expect(view.stored().open()).toEqual([' >  fast now']);
  });

  it('does not duplicate an edit when in-flight suggest.sync actually succeeded before close', () => {
    const view = new Suggesting(PLAIN).after('over').type(' fast');
    const ops = view.beginSync();
    view.away(() => {
      view.commitSync(ops);
    });
    expect(view.paragraphs[0]).toBe('It boiled over fast.');
    expect(view.open()).toEqual([' >  fast']);
    expect(view.revisions).toHaveLength(1);
    expect(view.stored().revisions).toHaveLength(1);
    expect(view.shown.heldIn(view.state.doc)).toBeUndefined();
  });

  it('supersedes cleanly without duplicating when in-flight sync succeeded and more was typed meanwhile', () => {
    const view = new Suggesting(PLAIN).after('over').type(' fast');
    const ops = view.beginSync();
    view.after('fast').type(' now');
    view.away(() => {
      view.commitSync(ops);
    });
    expect(view.paragraphs[0]).toBe('It boiled over fast now.');
    expect(view.stored().open()).toEqual([' >  fast now']);
    expect(view.revisions.filter((r) => r.status === 'pending')).toHaveLength(1);
  });

  it('does not duplicate when in-flight supersede succeeded right before close', () => {
    const view = new Suggesting(PLAIN).after('over').type(' fast').stored();
    view.after('fast').type(' now');
    const ops = view.beginSync();
    view.away(() => {
      view.commitSync(ops);
    });
    expect(view.paragraphs[0]).toBe('It boiled over fast now.');
    expect(view.open()).toEqual([' >  fast now']);
    expect(view.stored().open()).toEqual([' >  fast now']);
    expect(view.revisions.filter((r) => r.status === 'pending')).toHaveLength(1);
  });

  it('preserves ⌘Z undo of a stored or in-flight edit across close and reopen', () => {
    const debounced = new Suggesting(PLAIN).after('over').type(' fast').stored().undo().away();
    expect(debounced.paragraphs[0]).toBe('It boiled over.');
    expect(debounced.stored().open()).toEqual([]);
    expect(debounced.settled).toEqual(['taken back:  fast']);

    const view = new Suggesting(PLAIN).after('over').type(' fast');
    const ops = view.beginSync();
    view.undo().away(() => {
      view.commitSync(ops);
    });
    expect(view.paragraphs[0]).toBe('It boiled over.');
    expect(view.stored().open()).toEqual([]);
    expect(view.settled).toEqual(['taken back:  fast']);
  });

  it('keeps D144 half-pair held while storing complete paragraphs typed in the same window', () => {
    const view = new Suggesting(PLAIN)
      .after('over.')
      .enter()
      .type('One.')
      .enter()
      .type('Cups {hot.')
      .enter()
      .type('Two.')
      .away();
    expect(view.paragraphs).toEqual([
      'It boiled over.',
      'One.',
      'Cups {hot.',
      'Two.',
      'The timer was red.',
    ]);
    expect(view.stored().open()).toEqual([' > \n\nOne.\n\nTwo.']);
    expect(view.shown.isHeld).toBe(true);
    expect(view.shown.halfAlone).toEqual({ half: '{', other: '}', isEnd: false, words: 'hot.' });
  });
});
