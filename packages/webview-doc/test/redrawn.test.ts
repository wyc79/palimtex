import * as fc from 'fast-check';
import { AllSelection, type Command, EditorState, TextSelection } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { EditHistory, applyTextChanges, partition, textChanges } from '@palimtex/core/browser';
import {
  type ProjectionResult,
  palimtexSchema,
  projectLatexToDoc,
  safeBackspace,
  safeEnterCommand,
} from '@palimtex/webview-doc';
import {
  changesMade,
  drawnAnew,
  hadLoneDollar,
  othersText,
  placesAfter,
  textOfPage,
} from '../src/redrawn.js';

/** Document View in Editing without a browser: keys, and the text drawn anew when it comes back. */
class Page {
  proj: ProjectionResult;
  state: EditorState;

  constructor(source: string) {
    this.proj = projectLatexToDoc(source);
    this.state = EditorState.create({ schema: palimtexSchema, doc: this.proj.doc });
  }
  get text(): string {
    return textOfPage(this.proj, this.state.doc);
  }
  get blocks(): string[] {
    return this.state.doc.children.map((node) => node.textContent);
  }
  /** The cursor at the start of `words`, or their end. */
  at(words: string, end = true): this {
    let at = -1;
    this.state.doc.descendants((node, pos) => {
      const index = node.isText ? node.text!.indexOf(words) : -1;
      if (at < 0 && index >= 0) at = pos + index + (end ? words.length : 0);
    });
    if (at < 0) throw new Error(`not on the page: ${words}`);
    return this.cursor(at);
  }
  cursor(at: number): this {
    const selection = TextSelection.create(this.state.doc, at);
    this.state = this.state.apply(this.state.tr.setSelection(selection));
    return this;
  }
  private run(command: Command): boolean {
    return command(this.state, (tr) => (this.state = this.state.apply(tr)));
  }
  type(words: string): this {
    this.state = this.state.apply(this.state.tr.insertText(words));
    return this;
  }
  enter(): this {
    this.run(safeEnterCommand);
    return this;
  }
  backspace(): this {
    const { $from, from, empty } = this.state.selection;
    if (empty && $from.parentOffset > 0 && $from.nodeBefore?.isText)
      this.state = this.state.apply(this.state.tr.delete(from - 1, from));
    else this.run(safeBackspace);
    return this;
  }
  /** The text is back from the host, or is `text`, changed by others or by `made` here. */
  drawn(text = this.text, made?: Parameters<typeof drawnAnew>[2]): this {
    const { doc, selection } = this.state;
    const next = drawnAnew({ proj: this.proj, doc, cursor: selection.head }, text, made);
    this.proj = next.proj;
    const placeOf = placesAfter(doc, next.proj.doc);
    const [anchor, head] = [selection.anchor, selection.head].map((at) =>
      next.proj.doc.resolve(next.cursor ?? placeOf(at)),
    );
    this.state = EditorState.create({ schema: palimtexSchema, doc: next.proj.doc });
    const now = TextSelection.between(anchor!, head!);
    this.state = this.state.apply(this.state.tr.setSelection(now));
    return this;
  }
}

const TEXT = 'One kettle sang.\n\nTwo cups stood by.\n';

describe('KF-D137: what a person writes stays where it is when the text is drawn anew', () => {
  it('a blank paragraph has a place in the file, and nothing of it is written twice', () => {
    const page = new Page(TEXT).at('sang.').enter().drawn();
    expect(page.blocks).toEqual(['One kettle sang.', '', 'Two cups stood by.']);
    expect(page.text).toBe('One kettle sang.\n\n\n\nTwo cups stood by.\n');
    expect(page.drawn().drawn().text).toBe('One kettle sang.\n\n\n\nTwo cups stood by.\n');
    expect(page.type(' ').drawn().type('It').drawn().text).toBe(
      'One kettle sang.\n\n It\n\nTwo cups stood by.\n',
    );
  });

  it('keeps the source of every block as it is', () => {
    const page = new Page(TEXT).at('sang.').enter().drawn();
    expect(page.proj.blocks.map((block) => block.raw).join('')).toBe(page.text);
    expect(page.proj.blocks).toEqual(partition(page.text));
  });

  it('is written apart from its neighbours where others took its line out of the file', () => {
    for (const between of ['\n\n', '\n\n\n\n', '\n\n% a note\n']) {
      const now = TEXT.replace('\n\n', between);
      const page = new Page(TEXT).at('sang.').enter().drawn().drawn(now);
      expect([between, page.blocks.length]).toEqual([between, between.includes('%') ? 4 : 3]);
      expect(page.type('It cooled.').drawn().blocks.slice(0, 2)).toEqual([
        'One kettle sang.',
        'It cooled.',
      ]);
      expect(page.text.replace('It cooled.', '').replace(/\n+/g, '\n')).toBe(
        now.replace(/\n+/g, '\n'),
      );
    }
  });

  it('goes with the cursor when the file has no line for it, and leaves nothing behind', () => {
    const page = new Page(TEXT).at('sang.').enter().drawn().drawn(TEXT);
    expect(page.blocks.length).toBe(3);
    expect(page.text).toBe(TEXT);
    expect(page.backspace().text).toBe(TEXT);
    const left = new Page(TEXT).at('sang.').enter().drawn().drawn(TEXT).at('cups').drawn();
    expect(left.blocks.length).toBe(2);
    expect(left.text).toBe(TEXT);
  });

  it('Backspace and Enter in and after a blank paragraph', () => {
    const page = () => new Page(TEXT).at('sang.').enter().drawn();
    expect(page().backspace().text).toBe(TEXT);
    expect(page().at('Two', false).backspace().drawn().type('Now ').text).toBe(
      TEXT.replace('Two', 'Now Two'),
    );
    expect(
      page()
        .enter()
        .drawn()
        .type('Then.')
        .text.replace(/\n{3,}/g, '\n\n'),
    ).toBe(TEXT.replace('sang.', 'sang.\n\nThen.'));
  });

  it('all the words of a paragraph struck out: what is typed next is there', () => {
    const page = new Page('One.\n\nTwo.\n\nThree.\n').at('Two.');
    for (let i = 0; i < 4; i++) page.backspace().drawn();
    expect(page.blocks).toEqual(['One.', '', 'Three.']);
    expect(page.type('New.').drawn().text).toBe('One.\n\nNew.\n\nThree.\n');
  });

  it('LaTeX half written stays text while the cursor is in it, and is code once it is not', () => {
    for (const typed of [' 5% of', ' {a', ' a}', ' \\begin{center}'])
      for (const text of [TEXT, '\\begin{itemize}\n  \\item One sang.\n\\end{itemize}\n\nTwo.\n']) {
        const page = new Page(text).at('sang.');
        const kind = page.state.selection.$head.node(1).type.name;
        for (const key of typed) page.type(key).drawn();
        expect(page.state.doc.firstChild!.type.name).toBe(kind);
        expect([typed, page.text]).toEqual([typed, text.replace('sang.', `sang.${typed}`)]);
        page.at('Two').drawn();
        expect(page.text).toBe(text.replace('sang.', `sang.${typed}`));
      }
  });

  it('a new paragraph under a heading is not taken in by the text on the next line', () => {
    const source = '\\section{Boiling}\nIt sang.\n';
    for (const page of [
      new Page(source).at('Boiling').enter().type('New.'),
      new Page(source).at('Boiling').enter().drawn().type('New.'),
      new Page(source).at('It sang.', false).enter().at('Boiling').enter().type('New.'),
    ])
      expect(page.drawn().blocks.filter(Boolean)).toEqual(['Boiling', 'New.', 'It sang.']);
  });
});

it('KF-D137: Enter in the middle of a heading adds no line under it', () => {
  const page = new Page('\\section{Boiling water}\nIt sang.\n').at('Boil').enter();
  expect(page.text).toBe('\\section{Boil}\n\n\\section{ing water}\nIt sang.\n');
});

describe('KF-D137: what is written right after a figure or a table', () => {
  const figure =
    '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}\n';
  const table =
    '\\begin{table}\n  \\begin{tabular}{l}\n    Cups \\\\\n  \\end{tabular}\n  \\caption{All cups.}\n\\end{table}\n';

  it.each([
    ['a figure', figure],
    ['a table', table],
  ])('a new paragraph above the block after %s is not in the caption', (_what, float) => {
    for (const next of ['\\section{Cooling}\n', 'It cooled.\n'])
      for (const isSlow of [true, false]) {
        const page = new Page(`${float}\n${next}`).at(
          next.includes('section') ? 'Cooling' : 'It',
          false,
        );
        page.enter();
        // The cursor is in the block after the new one, which is written in next.
        const blank = page.state.selection.$head.before(1) - 1;
        if (isSlow) page.drawn();
        page.cursor(blank).type('New words.');
        expect(page.text.replace(/\n{3,}/g, '\n\n')).toBe(`${float}\nNew words.\n\n${next}`);
      }
  });

  it('the last paragraph taken out after it leaves the figure whole', () => {
    const page = new Page(`${figure}\nIt cooled.\n`);
    const { tr, doc } = page.state;
    page.state = page.state.apply(
      tr.delete(doc.content.size - doc.lastChild!.nodeSize, doc.content.size),
    );
    expect(page.text.trimEnd()).toBe(figure.trimEnd());
  });
});

/** The keys a person presses, and between which the text comes back. */
type Key = 'enter' | 'back' | string;
const press = (page: Page, key: Key) =>
  key === 'enter' ? page.enter() : key === 'back' ? page.backspace() : page.type(key);
const keysOf = (...keys: Key[]) =>
  fc.array(
    fc.oneof(
      { weight: 5, arbitrary: fc.constantFrom('a', 'b', 'c ', ' ', '.') },
      fc.constantFrom(...keys),
    ),
    { minLength: 1, maxLength: 14 },
  );
/** What the file says, block by block: how many blank lines are between them is the same to it. */
const blocksOf = (text: string) =>
  projectLatexToDoc(text).entries.map(({ initialSerialized }) =>
    initialSerialized.replace(/\s+/g, ' ').trimEnd(),
  );

const PAPER = [
  '\\section{Boiling \\emph{the} water}\\label{sec:boiling}',
  'It took \\textbf{four \\emph{slow} minutes} by $t = 4$, see~\\cite{amber2020kettle} now.',
  '',
  'Two lines of',
  'one paragraph.',
  '',
  'Cups were counted, % twice',
  'and dried.',
  '',
  '\\begin{itemize}',
  '  \\item Lids \\emph{first}.',
  '  \\item Pans.',
  '\\end{itemize}',
  'Right under a list.',
  '\\begin{equation}',
  '  t = 4',
  '\\end{equation}',
  '',
  '\\begin{figure}',
  '  \\includegraphics{kettle}',
  '  \\caption{A \\emph{kettle}.}',
  '\\end{figure}',
  '',
  '\\subsection{Cooling}',
  '',
  '',
  'The last words.',
  '',
].join('\n');

describe('KF-D137: a pause between keys changes nothing', () => {
  const spotsIn = (papers: readonly string[]) =>
    papers.map((paper) => {
      const { doc } = new Page(paper).state;
      const places: number[] = [];
      doc.descendants((node, pos) => {
        if (!node.isTextblock) return;
        for (let at = 0; at <= node.content.size; at++) places.push(pos + 1 + at);
      });
      return { paper, places };
    });
  const papers = [PAPER, PAPER.replace(/\n/g, '\r\n'), TEXT, 'Alone.', ''];
  // A `%` typed where a line of the file starts makes a note of that line: not tried here.
  const inOneLine = papers.map((paper) => paper.replace(/of\r?\none/, 'of one'));

  // Backspace right under what became LaTeX code does nothing: the two are tried apart.
  it.each([
    ['Enter and Backspace', papers, keysOf('enter', 'enter', 'back', 'back')],
    ['Enter and LaTeX half written', inOneLine, keysOf('enter', 'enter', '%', '{')],
  ])('for any letters, %s at any place, the file has the same words', (_which, tried, keysArb) => {
    fc.assert(
      fc.property(
        fc.constantFrom(...spotsIn(tried)),
        fc.nat(),
        keysArb,
        ({ paper, places }, spot, keys) => {
          const at = places[spot % places.length]!;
          const quick = new Page(paper).cursor(at);
          const slow = new Page(paper).cursor(at);
          for (const key of keys) {
            press(quick, key);
            press(slow, key).drawn();
          }
          expect(blocksOf(slow.text), JSON.stringify(keys)).toEqual(blocksOf(quick.text));
        },
      ),
      { numRuns: 1500 },
    );
  });
});

describe('KF-D137: others change the paper around the cursor', () => {
  const placesIn = (page: Page) => {
    const places: number[] = [];
    page.state.doc.descendants((node, pos) => {
      if (!node.isTextblock) return;
      for (let at = 0; at <= node.content.size; at++) places.push(pos + 1 + at);
    });
    return places;
  };
  /** Paragraphs of the same few words, as prose is, so that no word tells one from another. */
  const proseArb = fc
    .array(
      fc.array(fc.constantFrom('the', 'kettle', 'of', 'tea', 'is', 'made', 'and', 'cups'), {
        minLength: 2,
        maxLength: 40,
      }),
      { minLength: 2, maxLength: 9 },
    )
    .map((paragraphs) => paragraphs.map((words) => `${words.join(' ')}.`).join('\n\n'));
  const changeArb = fc.array(
    fc.record({ what: fc.constantFrom('put in', 'take out', 'rewrite'), where: fc.nat() }),
    { minLength: 1, maxLength: 4 },
  );

  it('what is typed goes on where the cursor was, or in the blank paragraph made before', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(PAPER), proseArb),
        fc.nat(),
        fc.boolean(),
        changeArb,
        proseArb,
        (paper, spot, isBlank, changes, others) => {
          const page = new Page(paper);
          const places = placesIn(page);
          page.cursor(places[spot % places.length]!);
          const { $head } = page.state.selection;
          const inList = $head.depth > 1;
          // Enter does nothing in a caption, and makes a blank paragraph at the end of another.
          fc.pre(!isBlank || $head.parent.type.name !== 'caption_block');
          if (isBlank) page.cursor($head.end());
          page.type('QQ').drawn();
          if (isBlank) page.enter().drawn();
          // Whole paragraphs, but for the one typed in; the lines between them are every other part.
          const parts = page.text.split(/(\n\n+)/);
          for (const [i, { what, where }] of changes.entries()) {
            const news = `N${i} ${others.split('\n\n')[i % 2]}`;
            const at = 2 * (where % ((parts.length + 1) / 2));
            if (what === 'put in') parts.splice(at, 0, news, '\n\n');
            else if (parts[at]!.includes('QQ')) continue;
            else if (what === 'rewrite') parts[at] = news;
            else parts.splice(at === 0 ? 0 : at - 1, 2);
          }
          page.drawn(parts.join('')).type('ZZ').drawn();
          const blocks = blocksOf(page.text);
          const said = JSON.stringify(blocks);
          if (!isBlank || inList) expect(said).toMatch(isBlank ? /QQ.*ZZ/ : /QQZZ/);
          else {
            const at = blocks.findIndex((block) => block.includes('ZZ'));
            expect(said).toContain('QQ');
            const before = blocks.slice(0, at).filter((block) => !/^N\d /.test(block));
            expect(before.at(-1), said).toContain('QQ');
          }
        },
      ),
      { numRuns: 1500 },
    );
  });
});

describe('KF-D137: ⌘Z and ⌘Y of what was typed with pauses', () => {
  it('every step is taken back to the text before it, and brought back, with the cursor in place', () => {
    const papers = [PAPER, TEXT, 'Alone.'];
    fc.assert(
      fc.property(
        fc.constantFrom(...papers),
        fc.nat(),
        fc.array(fc.tuple(fc.constantFrom('Q', 'X ', 'enter', 'back'), fc.boolean()), {
          minLength: 1,
          maxLength: 12,
        }),
        (paper, spot, keys) => {
          const page = new Page(paper);
          const places: number[] = [];
          page.state.doc.descendants((node, pos) => {
            if (!node.isTextblock) return;
            for (let at = 0; at <= node.content.size; at++) places.push(pos + 1 + at);
          });
          page.cursor(places[spot % places.length]!);
          let history = new EditHistory();
          const texts = [page.text];
          for (const [key, isSlow] of keys) {
            const before = page.text;
            const { $head } = page.state.selection;
            const isAtEnd = $head.parentOffset === $head.parent.content.size;
            press(page, key);
            const typed = key === 'enter' || key === 'back' ? '' : key;
            const changes = changesMade(before, page.text, typed, isAtEnd);
            expect(applyTextChanges(before, changes)).toBe(page.text);
            // Each a step of its own: half a second and more apart.
            history = history.record(changes, { typing: true, at: texts.length * 1000, before });
            if (page.text !== before) texts.push(page.text);
            if (isSlow) page.drawn();
          }
          const step = (which: 'undo' | 'redo') => {
            const done = history[which]();
            if (!done) return false;
            ({ history } = done);
            const { end } = done.changes.reduce(
              ({ grown }, { from, removed, inserted }) => ({
                end: from + grown + inserted.length,
                grown: grown + inserted.length - removed.length,
              }),
              { end: 0, grown: 0 },
            );
            const { changes } = done;
            page.drawn(applyTextChanges(page.text, changes), { changes, to: end });
            return true;
          };
          for (let i = texts.length - 2; step('undo'); i--) expect(page.text).toBe(texts[i]);
          for (let i = 1; step('redo'); i++) expect(page.text).toBe(texts[i]);
          // Brought back whole, it goes on where the last letters left it.
          const [last] = keys.at(-1)!;
          if (last.trim().length === 1)
            expect(page.type('ZZ').text).toMatch(new RegExp(`${last.trim()} ?ZZ`));
        },
      ),
      { numRuns: 1500 },
    );
  });

  it('⌘Z right after Enter and a pause: the cursor is where Enter was pressed', () => {
    const page = new Page(TEXT).at('sang.');
    const before = page.text;
    page.enter();
    const [change] = changesMade(before, page.text, '', true);
    expect(change).toEqual({ from: 'One kettle sang.'.length, removed: '', inserted: '\n\n' });
    page.drawn().drawn(before, { changes: [], to: change!.from }).type(' Twice.');
    expect(page.text).toBe(TEXT.replace('sang.', 'sang. Twice.'));
  });

  it('all of the paper struck out, and written anew', () => {
    const page = new Page(TEXT);
    page.state = page.state.apply(page.state.tr.setSelection(new AllSelection(page.state.doc)));
    page.backspace().drawn();
    expect(page.type('New.').drawn().text.trim()).toBe('New.');
  });
});

describe('which $ alone was typed here, and which the paper had (KF-D144)', () => {
  it.each<[string, string, string, boolean]>([
    ['typed in a paragraph', 'It sang.', 'It sang at $5.', false],
    ['one of the paper, words typed beside it', 'It cost $5.', 'It cost me $5 more.', true],
    ['typed before a formula', 'It is $x$.', 'It is $5, or $x$.', false],
    ['in a new paragraph after one with its own', 'At $5.', 'At $5.\n\nOr $6.', false],
    ['in a new paragraph before one with its own', 'At $5.', 'Or $6.\n\nAt $5.', false],
    ['words typed over', 'It cost me five.', 'It cost me $5.', false],
    ['another paragraph with its own', 'At $5.\n\nSo.', 'At $5.\n\nSo at $6.', false],
  ])('v11: %s', (_name, before, now, had) => {
    // The one that is not in the text before, or the only one.
    const at = now.includes('$6') ? now.indexOf('$6') : now.indexOf('$');
    expect(hadLoneDollar(before, now, at)).toBe(had);
  });

  it('v11: what others put in meanwhile is the paper’s', () => {
    const [before, typed] = ['It sang.\n\nIt cooled.', 'It sang at $5.\n\nIt cooled.'];
    const now = 'Once it sang at $5.\n\nIt cooled for $6.';
    const others = othersText(before, typed, textChanges(typed, now));
    expect(others).toBe('Once it sang.\n\nIt cooled for $6.');
    expect(hadLoneDollar(others, now, now.indexOf('$5'))).toBe(false);
    expect(hadLoneDollar(others, now, now.indexOf('$6'))).toBe(true);
  });
});
