import * as fc from 'fast-check';
import { wrapIn } from 'prosemirror-commands';
import { Fragment, type Node as PMNode, Slice } from 'prosemirror-model';
import { AllSelection, EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { EditHistory, applyTextChanges, partition, textChanges } from '@palimtex/core/browser';
import { palimtexSchema, projectLatexToDoc, toggleBoldCommand } from '@palimtex/webview-doc';
import { dollarSign } from '../src/editing.js';
import {
  changesMade,
  endOfChanges,
  hadLoneDollar,
  othersText,
  textOfPage,
} from '../src/redrawn.js';
import { Page } from './support/editing.js';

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

  it('a paragraph taken into the list above it, and out again: nothing after it is written twice', () => {
    const list = '\\begin{itemize}\n  \\item Lids.\n\\end{itemize}\n';
    const rest =
      '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}\n\nFour cups.\n';
    // The note between them goes first, and so do the words, and then the paragraph.
    const page = new Page(`${list}\n% A note.\n\nTwo.\n\n${rest}`).at('Lids.').down().backspace();
    page.at('Two.');
    for (let i = 0; i < 'Two.'.length + 1; i++) page.backspace();
    const inList = list.replace('\\end', '  \\item \n\\end');
    expect(page.drawn().text).toBe(`${inList}\n${rest}`);
    page.enter().type('New.').drawn();
    expect(page.text.replace(/\n+/g, '\n')).toBe(`${list}New.\n${rest}`.replace(/\n+/g, '\n'));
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
type Key = 'enter' | 'back' | 'del' | 'down' | '\u4e66' | string;
const press = (page: Page, key: Key) => {
  if (key === 'enter') return page.enter();
  if (key === 'back') return page.backspace();
  if (key === 'del') return page.delete();
  if (key === 'down') return page.down();
  return key === '\u4e66' ? page.compose(key) : page.type(key);
};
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

/** A paper, and the places the cursor can be in on its page. */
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

describe('KF-D169: a figure or a table is taken out with its caption', () => {
  const EQUATION = '\\begin{equation}\n  t = 4\n\\end{equation}';
  const CARDS = [
    '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}',
    '\\begin{table}\n  \\begin{tabular}{l}\n    Cups \\\\\n  \\end{tabular}\n  \\caption{All cups.}\n\\end{table}',
  ];
  it.each([
    ['between two paragraphs', 'One pot.\n\n\ue000\n\nTwo cups.\n'],
    ['as the last', 'One pot.\n\n\ue000\n'],
    ['as the first', '\ue000\n\nTwo cups.\n'],
    ['alone', '\ue000\n'],
    ['above another', `One pot.\n\n\ue000\n\n${CARDS[0]}\n\nTwo cups.\n`],
  ])('%s: what is typed next is where it is after an equation', (_where, paper) => {
    for (const key of ['backspace', 'delete'] as const)
      for (const pauses of [[], [0], [0, 1, 2], [2]]) {
        const typed = (card: string) => {
          const page = new Page(paper.replace('\ue000', () => card));
          page.choose(paper.startsWith('\ue000') ? 0 : 'One pot.'.length + 2)[key]();
          for (const [i, letter] of [...'abc'].entries()) {
            if (pauses.includes(i)) page.drawn();
            page.type(letter);
          }
          return page
            .drawn()
            .text.replace(/\n{3,}/g, '\n\n')
            .trim();
        };
        for (const card of CARDS) expect(typed(card)).toBe(typed(EQUATION));
      }
  });
});

describe('KF-D169: what is around a figure that is taken out', () => {
  const FIGURE =
    '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}';
  const CARDS = [FIGURE, '\\begin{equation}\n  t = 4\n\\end{equation}'];

  it('with no blank line around it, the two paragraphs are one, and the cursor stays between them', () => {
    for (const card of CARDS)
      for (const [first, second] of [
        ['Opening text.', 'More text.'],
        // They begin alike, and the second is in the first.
        ['More text and more.', 'More text.'],
      ]) {
        const paper = `Some words.\n\n${first}\n${card}\n${second}\n`;
        for (const isSlow of [false, true]) {
          const page = new Page(paper).at(first!).down().backspace();
          if (isSlow) page.drawn().drawn();
          expect(page.type('New. ').drawn().text.replace(/\n+/g, ' ')).toBe(
            `Some words. ${first} New. ${second} `,
          );
        }
      }
  });

  it('a caption pasted is a caption of no figure, and stays with what is around it', () => {
    const { caption_block: caption, paragraph } = palimtexSchema.nodes;
    const words = (text: string) => palimtexSchema.text(text);
    const copied = caption.create(null, words('A kettle.'));
    const paper = `One pot.\n\n${FIGURE}\n\nQuiet tail line.\n`;
    const paste = (page: Page, ...blocks: PMNode[]) =>
      page.run(({ tr }, dispatch) => {
        dispatch!(tr.replaceSelection(new Slice(Fragment.from(blocks), 1, 1)));
        return true;
      });
    const last = (page: Page) => page.drawn().text.split('\\end{figure}\n\n')[1];
    expect(last(paste(new Page(paper).at('line.').enter(), copied))).toBe(
      'Quiet tail line.\n\nA kettle.\n',
    );
    expect(last(paste(new Page(paper).select('Quiet tail line.'), copied))).toBe('A kettle.\n');
    const both = [paragraph.create(null, words('One pot.')), copied];
    expect(last(paste(new Page(paper).at('tail'), ...both))).toContain('A kettle. line.');
  });
});

describe('KF-D144: a $ typed beside a formula', () => {
  const PAPER = 'Some words of $t = 4$ pots, and $x$.\n\nTwo cups.\n';
  const signed = (page: Page) => {
    for (;;) {
      const sign = dollarSign(page.state, true, () => true);
      if (!sign) return page.text;
      page.state = page.state.apply(sign);
    }
  };
  const formulas = (page: Page) => {
    const found: string[] = [];
    page.state.doc.descendants(({ type, attrs }) => {
      if (type.name === 'inline_math') found.push(String(attrs.raw));
    });
    return found;
  };

  it('never takes the formula’s, whatever comes back between the keys', () => {
    for (const isSlow of [false, true])
      for (const [at, typed, written] of [
        ['words', ' $5', ' \\$5'],
        ['pots', ' $5 or $6', ' $5 or $6'],
        ['pots', ' $5', ' \\$5'],
        ['words', ' {$5}', ' {\\$5}'],
        // The same formula right before the one there: what follows is typed after it.
        ['and ', '$x$, a ', '$x$, a '],
      ] as const) {
        const page = new Page(PAPER).at(at);
        for (const letter of typed) {
          page.type(letter);
          if (isSlow) page.drawn();
          expect(formulas(page).slice(-2)).toContain('$x$');
          expect(formulas(page)).toContain('$t = 4$');
        }
        expect(signed(page)).toBe(PAPER.replace(at, () => `${at}${written}`));
      }
  });

  it('one on each side of a formula is two signs', () => {
    const page = new Page(PAPER).at('words').type(' $5').drawn().at('pots').type(' $6').drawn();
    expect(formulas(page)).toEqual(['$t = 4$', '$x$']);
    expect(signed(page)).toBe(PAPER.replace('words', 'words \\$5').replace('pots', 'pots \\$6'));
  });

  it('taken back, the paragraph is as it was', () => {
    const page = new Page(PAPER).at('words').type(' $5').drawn();
    expect(page.drawn(PAPER).blocks).toEqual(new Page(PAPER).blocks);
    expect(formulas(page)).toEqual(['$t = 4$', '$x$']);
  });
});

describe('KF-D170: what is typed next, when the text comes back before it', () => {
  it('a command written by hand goes on when others change its paragraph', () => {
    const paper = 'Opening words of $t$ pots.\n';
    for (const [typed, more] of [
      ['\\TeX', 't '],
      ['\\textbf{a', '} cup of '],
    ] as const) {
      const page = new Page(paper).at('Opening', false).type(typed);
      page.drawn(page.text.replace('words', 'more words')).type(more).drawn();
      expect(page.text).toBe(`${typed}${more}${paper}`.replace('words', 'more words'));
      expect(page.state.doc.firstChild!.lastChild!.text).toBe(' pots.');
    }
  });

  it('stays switched when the text comes back before the next letter', () => {
    const page = new Page(TEXT).at('sang.').type(' ').run(toggleBoldCommand).drawn();
    page.type('red').drawn().run(toggleBoldCommand).drawn().type(' pot.');
    expect(page.text).toBe(TEXT.replace('sang.', 'sang. \\textbf{red} pot.'));
    const blank = new Page(TEXT).at('sang.').enter().run(toggleBoldCommand).drawn().type('red');
    expect(blank.text).toContain('\n\\textbf{red}\n');
  });

  it('only one that was chosen: what is typed for a bold letter deleted is as the word before it', () => {
    const paper = 'One \\textbf{pot} sang.\n';
    const page = new Page(paper).at('One ').delete().drawn().type('hot ');
    expect(page.text).toBe('One hot \\textbf{ot} sang.\n');
  });

  it('formatted words written by hand end at their brace, whatever comes back after it', () => {
    for (const isSlow of [false, true])
      for (const words of [' \\textbf{red cup} and on.', ' \\emph{a \\textbf{red} cup} on.']) {
        const page = new Page(TEXT).at('sang.');
        for (const letter of words) {
          page.type(letter);
          if (isSlow) page.drawn();
        }
        expect(page.text).toBe(TEXT.replace('sang.', () => `sang.${words}`));
      }
  });
});

describe('KF-D175: no Backspace or Delete takes out the folded preamble or the end of the paper', () => {
  const paper = (words: string) =>
    `\\documentclass{article}\n\\begin{document}\n${words}\\end{document}\n`;
  const WORDS = 'One pot.\n\nTwo cups.\n';
  const KEYS = ['backspace', 'delete'] as const;

  it('chosen as a whole, or with the cursor right beside them', () => {
    const last = (page: Page) => page.state.doc.content.size - 1;
    for (const key of KEYS)
      for (const at of [
        (page: Page) => page.choose(0),
        (page: Page) => page.choose(last(page)),
        (page: Page) => page.at(key === 'delete' ? 'cups.' : 'One', key === 'delete'),
      ]) {
        const page = at(new Page(paper(WORDS)));
        page[key]()[key]().drawn()[key]();
        expect(page.text).toBe(paper(WORDS));
      }
  });

  it('⌘A and Backspace take out the words between them, and one goes on typing there', () => {
    for (const key of KEYS)
      for (const isSlow of [false, true])
        for (const words of [WORDS, `${WORDS}\n\\begin{equation}\n  t = 4\n\\end{equation}\n`]) {
          const page = new Page(paper(words)).all()[key]();
          if (isSlow) page.drawn();
          expect(page.text.replace(/\n+/g, '\n')).toBe(paper(''));
          page.type('New.').drawn();
          expect(page.text.replace(/\n+/g, '\n')).toBe(paper('New.\n'));
        }
    expect(new Page(WORDS).all().backspace().type('New.').text.trim()).toBe('New.');
  });

  it('the last figure goes, and one Backspace too many takes nothing more', () => {
    const figure =
      '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}\n';
    const page = new Page(paper(`One pot.\n\n${figure}`)).at('One pot.').down();
    page.backspace().backspace().backspace();
    expect(page.text.replace(/\n+/g, '\n')).toBe(paper('One pot.\n'));
  });
});

describe('KF-D137: a pause between keys changes nothing', () => {
  const papers = [PAPER, PAPER.replace(/\n/g, '\r\n'), TEXT, 'Alone.', ''];
  // A `%` typed where a line of the file starts makes a note of that line: not tried here.
  const inOneLine = papers.map((paper) => paper.replace(/of\r?\none/, 'of one'));

  // Backspace right under what became LaTeX code does nothing: the two are tried apart.
  it.each([
    [
      'Enter and Backspace',
      papers,
      keysOf('enter', 'enter', 'back', 'back', 'del', 'down', '\u4e66'),
    ],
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

describe('KF-D198: a line typed after an environment typed by hand, line by line', () => {
  /** The paper with these lines after its first paragraph: each a paragraph of its own. */
  const withLines = (paper: string, lines: readonly string[]) => {
    const eol = paper.includes('\r\n') ? '\r\n' : '\n';
    return paper.replace('sang.', () => ['sang.', ...lines].join(eol + eol));
  };
  /** Each line in a new paragraph, and the text back from the host after every key. */
  const typeLines = (page: Page, lines: readonly string[]) => {
    for (const line of lines) {
      page.enter().drawn();
      for (const key of line) page.type(key).drawn();
    }
    return page;
  };
  const QUOTE = ['\\begin{quote}', 'Hot', '\\end{quote}'];
  const BLOCKS: Array<[string, string[]]> = [
    ['quote', QUOTE],
    ['theorem', ['\\begin{theorem}', 'Hot', '\\end{theorem}']],
    ['itemize', ['\\begin{itemize}', '\\item Hot', '\\end{itemize}']],
    ['claim, which PalimTeX does not know', ['\\begin{claim}', 'Hot', '\\end{claim}']],
    ['quote with no words', ['\\begin{quote}', '\\end{quote}']],
    ['quote that ends after words', ['\\begin{quote}', 'Hot \\end{quote}']],
    ['equation', ['\\begin{equation}', 'a = b', '\\end{equation}']],
    ['a formula in \\[ \\]', ['\\[', 'a = b', '\\]']],
    ['a formula in \\[ \\] that ends after its signs', ['\\[', 'a = b \\]']],
    ['a formula in $$ that ends after its signs', ['$$', 'a = b $$']],
    ['a figure', ['\\begin{figure}', '\\includegraphics{hot}', '\\caption{Hot}', '\\end{figure}']],
    [
      'a table',
      [
        ...['\\begin{table}', '\\begin{tabular}{l}', 'Hot', '\\end{tabular}'],
        ...['\\caption{Hot}', '\\end{table}'],
      ],
    ],
    [
      'a list in a quote',
      ['\\begin{quote}', '\\begin{itemize}', '\\item Hot', '\\end{itemize}', '\\end{quote}'],
    ],
  ];
  const PAPERS: Array<[string, string]> = [
    ['before a paragraph', TEXT],
    ['before a paragraph, Windows line breaks', TEXT.replace(/\n/g, '\r\n')],
    ['at the end of the file', 'One kettle sang.\n'],
    [
      'right before \\end{document}',
      '\\documentclass{article}\n\\begin{document}\nOne kettle sang.\n\\end{document}\n',
    ],
    ['before a heading', 'One kettle sang.\n\n\\section{Two cups}\n\nThey stood by.\n'],
  ];

  describe.each(PAPERS)('%s', (_where, paper) => {
    it.each(BLOCKS)('%s: it is a paragraph of its own', (_what, lines) => {
      const page = typeLines(new Page(paper).at('sang.'), [...lines, 'Rest.', 'More.']);
      expect(page.text).toBe(withLines(paper, [...lines, 'Rest.', 'More.']));
    });
  });

  it('whenever the text comes back, the file is the same', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PAPERS.map(([, paper]) => paper)),
        fc.constantFrom(...BLOCKS.map(([, lines]) => lines)),
        fc.infiniteStream(fc.boolean()),
        (paper, lines, isBack) => {
          const page = new Page(paper).at('sang.');
          const comeBack = () => isBack.next().value && page.drawn();
          for (const line of [...lines, 'Rest.']) {
            page.enter();
            comeBack();
            for (const key of line) {
              page.type(key);
              comeBack();
            }
          }
          expect(page.text).toBe(withLines(paper, [...lines, 'Rest.']));
        },
      ),
      { numRuns: 300 },
    );
  });

  it('its last line is text while the cursor is in it, and is code once it is not', () => {
    const page = typeLines(new Page(TEXT).at('sang.'), QUOTE);
    const last = () => page.state.doc.child(3).type.name;
    expect(page.state.selection.$head.parent.textContent).toBe('\\end{quote}');
    expect(page.drawn().drawn().state.selection.$head.parentOffset).toBe('\\end{quote}'.length);
    // Others change the paper above it and below it.
    const theirs = page.text.replace('One', 'Some').replace('Two', 'Six');
    expect(page.drawn(theirs).state.selection.$head.parent.textContent).toBe('\\end{quote}');
    expect(page.backspace().drawn().text).toBe(theirs.replace('\\end{quote}', '\\end{quote'));
    expect(page.type('}').drawn().text).toBe(theirs);
    expect(last()).toBe('paragraph');
    page.at('cups').drawn();
    expect(last()).toBe('raw_latex_block');
    expect(page.text).toBe(theirs);
  });

  it('the same signs that end nothing above them are read at once, as before', () => {
    const page = typeLines(new Page(TEXT).at('sang.'), ['\\textbf{Now} \\] \\end{quote}']);
    const typed = page.state.doc.child(1);
    expect(typed.firstChild!.marks.map(({ type }) => type.name)).toEqual(['bold']);
    expect(typed.lastChild!.type.name).toBe('protected_macro');
  });
});

describe('KF-D145: what Backspace or Delete beside a formula chose stays chosen when drawn anew', () => {
  const UNITS = [
    '$t = 4$',
    '\\cite{amber2020kettle}',
    '\\ref{sec:boiling}',
    '\\label{par:one}',
    '\\LaTeX{}',
    '\\footnote{Twice.}',
    '~',
    '\\&',
  ];
  const KEYS = ['backspace', 'delete'] as const;
  const CARDS = [
    '\\begin{equation}\n  t = 4\n\\end{equation}',
    '\\begin{figure}\n  \\includegraphics{kettle}\n\\end{figure}',
    '% Counted twice.',
  ];
  const TWICE = 'One pot \ue000 sang.\n\nTwo cups.\n';
  /** The page of `paper` with the unit in it, once `key` right beside the unit chose it. */
  const chosen = (unit: string, key: (typeof KEYS)[number], paper = TWICE) => {
    const [before, after] = paper.split('\ue000');
    const page = new Page(paper.replace('\ue000', () => unit));
    const isDelete = key === 'delete';
    page.at(isDelete ? before!.slice(-4) : after!.slice(0, 4), isDelete)[key]();
    expect(page.state.selection).toBeInstanceOf(NodeSelection);
    return page;
  };

  it('Backspace after a formula, a pause, then Enter: the formula stays', () => {
    const page = new Page(PAPER).at(', see', false).backspace().drawn().enter().drawn();
    expect(page.text).toBe(PAPER.replace('by $t', 'by \n\n$t'));
  });

  it.each(UNITS)('%s stays when Enter follows, and what is typed next is before it', (unit) => {
    for (const key of KEYS)
      for (const isSlow of [false, true])
        for (const [paper, now] of [
          [TWICE, 'One pot \n\nNow \ue000 sang.\n\nTwo cups.\n'],
          [
            '\\begin{itemize}\n  \\item One pot \ue000 sang.\n\\end{itemize}\n',
            '\\begin{itemize}\n  \\item One pot \n  \\item Now \ue000 sang.\n\\end{itemize}\n',
          ],
        ]) {
          const page = chosen(unit, key, paper);
          if (isSlow) page.drawn().drawn();
          page.enter();
          if (isSlow) page.drawn();
          expect(page.type('Now ').text).toBe(now!.replace('\ue000', () => unit));
        }
  });

  it.each(UNITS)('%s goes with the same key again, and gives way to a letter', (unit) => {
    for (const key of KEYS) {
      expect(chosen(unit, key).drawn()[key]().text).toBe('One pot  sang.\n\nTwo cups.\n');
      expect(chosen(unit, key).drawn().type('x').text).toBe('One pot x sang.\n\nTwo cups.\n');
    }
  });

  it.each(CARDS)('%s chosen on its own stays chosen, and goes with Backspace', (card) => {
    const page = new Page(`One pot.\n\n${card}\n\nTwo cups.\n`);
    const at = page.state.doc.child(0).nodeSize;
    const { tr, doc } = page.state;
    page.state = page.state.apply(tr.setSelection(NodeSelection.create(doc, at)));
    page.drawn().drawn(`A line more.\n\n${page.text}`);
    expect(page.backspace().text.replace(/\n+/g, '\n')).toBe('A line more.\nOne pot.\nTwo cups.\n');
  });

  it.each(CARDS)('what is typed or composed on %s is a paragraph after it', (card) => {
    const text = `One pot.\n\n${card}\n\nTwo cups.\n`;
    for (const key of ['x', '\u4e66']) {
      const on = () => press(new Page(text).cursor(1).down(), key);
      expect(on().text).toBe(`One pot.\n\n${card}\n\n${key}\n\nTwo cups.\n`);
      expect(on().drawn().type('y').text).toBe(on().type('y').text);
    }
  });

  it('typed on the end of the document, it is a paragraph before that', () => {
    const paper = (last: string) =>
      `\\documentclass{article}\n\\begin{document}\nOne pot.${last}\n\\end{document}\n`;
    for (const key of ['x', '\u4e66', 'enter']) {
      const page = press(new Page(paper('')).at('One pot.').down(), key);
      if (key === 'enter') press(page.drawn(), 'x');
      expect(page.text.replace(/\n+(?=\\end)/, '\n')).toBe(
        paper(`\n\n${key === 'enter' ? 'x' : key}`),
      );
    }
  });

  it('Enter on a figure puts the new paragraph after its caption, and not between the two', () => {
    const figure = CARDS[1]!.replace('\n\\end', '\n  \\caption{A kettle.}\n\\end');
    const page = new Page(`One pot.\n\n${figure}\n\nTwo cups.\n`).cursor(1).down().enter();
    expect(page.blocks).toEqual(['One pot.', '', 'A kettle.', '', 'Two cups.']);
    expect(page.type('x').drawn().blocks).toEqual(['One pot.', '', 'A kettle.', 'x', 'Two cups.']);
  });

  it('typed on a card, and the last card after it taken out before the text is back', () => {
    const card = CARDS[0]!;
    const page = new Page(`One pot.\n\n${card}\n% A note.\n`).cursor(1).down().type('x').down();
    expect(page.backspace().text.trimEnd()).toBe(`One pot.\n\n${card}\n\nx`);
  });

  it('what others make of it is not chosen in its place, and what they put beside it neither', () => {
    const after = (made: string) => {
      const page = chosen('$t = 4$', 'backspace').drawn(TWICE.replace('\ue000', () => made));
      return page.enter().type('Q').text;
    };
    expect(after('')).toBe('One pot Q sang.\n\nTwo cups.\n'.replace('Q', '\n\nQ'));
    expect(after('$t = 5$')).toBe('One pot $t = 5$\n\nQ sang.\n\nTwo cups.\n');
    expect(after('now $t = 4$')).toBe('One pot now \n\nQ$t = 4$ sang.\n\nTwo cups.\n');
    expect(after('$t = 4$ now')).toBe('One pot \n\nQ$t = 4$ now sang.\n\nTwo cups.\n');
    expect(after('words')).toBe('One pot words\n\nQ sang.\n\nTwo cups.\n');
  });

  it('another formula written the same is not chosen in its place', () => {
    const choose = (paper: string, before: string) => {
      const page = new Page(paper).at(before).delete();
      expect(page.state.selection).toBeInstanceOf(NodeSelection);
      return page;
    };
    const [one, two] = ['A pot $x$ and $x$ sang.', 'Two cups $x$ cooled.'];
    const paper = `${one}\n\n${two}\n`;
    // A co-author moves the other paragraph above it: it is the one chosen still.
    const moved = choose(paper, ' and ').drawn(`${two}\n\n${one}\n`);
    expect(moved.backspace().text).toBe(`${two}\n\nA pot $x$ and  sang.\n`);
    for (const now of [
      // They change its paragraph too, take it out, or have one more paragraph like it.
      `${two}\n\nA pot $x$ and then $x$ sang.\n`,
      `A pot and $x$ sang.\n\n${two}\n`,
      `${two}\n`,
      `${one}\n\n${two}\n\n${one}\n`,
    ]) {
      const page = choose(paper, ' and ').drawn(now);
      expect([now, page.state.selection.empty]).toEqual([now, true]);
      expect(page.enter().text.match(/\$x\$/g)).toEqual(now.match(/\$x\$/g));
    }
    // A save changes nothing, also between two paragraphs that are the same.
    const twice = `${one}\n\n${one}\n`;
    const saved = choose(twice, ' and ').drawn().backspace();
    expect(saved.text).toBe(`A pot $x$ and  sang.\n\n${one}\n`);
  });

  it('whatever others do with the same formula all over the paper, that one is chosen or none', () => {
    const changeArb = fc.record({
      what: fc.constantFrom('move', 'take out', 'twice', 'word', 'formula'),
      where: fc.nat(),
      to: fc.nat(),
    });
    let kept = 0;
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 5 }),
        fc.nat(),
        fc.array(changeArb, { maxLength: 3 }),
        (sizes, spot, changes) => {
          // Each formula right after a word of its own, by which it is known.
          let count = 0;
          const paper = sizes.map((size) =>
            Array.from({ length: size }, () => `cup${(count += 1)}. $x$ `).concat('sang.'),
          );
          const written = () => `${paper.map((parts) => parts.join('')).join('\n\n')}\n`;
          const word = `cup${(spot % count) + 1}. `;
          const page = new Page(written()).at(word).delete();
          for (const [n, { what, where, to }] of changes.entries()) {
            const at = where % paper.length;
            const parts = paper[at]!;
            if (what === 'take out') paper.splice(at, paper.length > 1 ? 1 : 0);
            else if (what === 'move') paper.splice(to % paper.length, 0, ...paper.splice(at, 1));
            else if (what === 'twice') paper.splice(to % paper.length, 0, [...parts]);
            else {
              const part = what === 'word' ? `new${n} ` : `new${n}. $x$ `;
              parts.splice(to % parts.length, to % 2, part);
            }
          }
          page.drawn(written());
          const { selection } = page.state;
          // Alone in the paper before and after, it is the same one whatever its paragraph says.
          const isAlone =
            count === 1 && paper.flat().filter((part) => part.includes('$')).length === 1;
          if (selection instanceof NodeSelection) {
            kept += 1;
            if (!isAlone) expect(selection.$from.nodeBefore!.text!.endsWith(word)).toBe(true);
          } else expect(selection.empty).toBe(true);
        },
      ),
      { numRuns: 1500 },
    );
    expect(kept).toBeGreaterThan(300);
  });

  it('no key takes a unit that is not chosen, whatever the pauses', () => {
    const paper = [
      '\\section{Boiling $t = 1$ on}',
      'By $t = 2$~\\cite{amber2020kettle}, see~\\ref{sec:on}\\footnote{Twice.} \\& on.',
      '',
      '\\label{par:one}$t = 3$',
      '',
      '\\begin{itemize}',
      '  \\item Lids \\emph{by $t = 5$} on',
      '  \\item \\LaTeX{} pans~\\cite{amber2020kettle}',
      '\\end{itemize}',
      '\\begin{equation}',
      '  t = 6',
      '\\end{equation}',
      '\\LaTeX{}',
      '\\begin{figure}',
      '  \\includegraphics{kettle}',
      '  \\caption{A $t = 7$ kettle.}',
      '\\end{figure}',
      '% A note on $t = 8$.',
      '',
    ].join('\n');
    const unitsIn = (text: string): string[] =>
      text.match(/\$[^$]*\$|\\(?:cite|ref|label|footnote|LaTeX)\{.*?\}|~|\\&|t = 6/g) ?? [];
    const [{ places }] = spotsIn([paper]) as [ReturnType<typeof spotsIn>[number]];
    /** A key in the place of a unit takes it; a card only goes with Backspace and Delete. */
    const takenBy = (key: Key, { doc, selection }: EditorState): string[] => {
      if (!(selection instanceof NodeSelection) || key === 'enter' || key === 'down') return [];
      const { node, to } = selection;
      if (node.isInline) return [String(node.attrs.raw)];
      if (key !== 'back' && key !== 'del') return [];
      const caption = doc.nodeAt(to);
      if (caption?.type.name !== 'caption_block') return unitsIn(String(node.attrs.rawLatex));
      return caption.children.flatMap(({ attrs }) => (attrs.raw ? [String(attrs.raw)] : []));
    };
    fc.assert(
      fc.property(
        fc.nat(),
        fc.array(
          fc.tuple(
            fc.constantFrom('a', 'b ', 'enter', 'back', 'del', 'down', '\u4e66'),
            fc.boolean(),
          ),
          { minLength: 1, maxLength: 14 },
        ),
        (spot, keys) => {
          const page = new Page(paper).cursor(places[spot % places.length]!);
          let units = unitsIn(paper);
          for (const [key, isSlow] of keys) {
            for (const unit of takenBy(key, page.state)) units.splice(units.indexOf(unit), 1);
            press(page, key);
            if (isSlow) page.drawn();
            const now = unitsIn(page.text);
            expect([...now].sort(), JSON.stringify(keys)).toEqual([...units].sort());
            units = now;
          }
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
        fc.array(
          fc.tuple(
            fc.constantFrom('Q', 'X ', 'enter', 'back', 'del', 'down', '\u4e66'),
            fc.boolean(),
          ),
          {
            minLength: 1,
            maxLength: 12,
          },
        ),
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
            const typed = ['enter', 'back', 'del', 'down'].includes(key) ? '' : key;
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
            const { changes } = done;
            const to = endOfChanges(changes);
            page.drawn(applyTextChanges(page.text, changes), { changes, to });
            return true;
          };
          for (let i = texts.length - 2; step('undo'); i--) expect(page.text).toBe(texts[i]);
          for (let i = 1; step('redo'); i++) expect(page.text).toBe(texts[i]);
          // Brought back whole, it goes on where the last letters left it. A space typed at the end
          // of a line of the file is that line's break.
          const [last] = keys.at(-1)!;
          if (last.trim().length === 1)
            expect(page.type('ZZ').text).toMatch(last === 'X ' ? /X\s?ZZ/ : /[Q\u4e66] ?ZZ/);
        },
      ),
      { numRuns: 1500 },
    );
  });

  it('⌘Y of a letter typed at the end of a line, where a space was taken out: the cursor is after it', () => {
    const page = new Page('Two lines of\none paragraph.\n').at('of');
    press(page, 'c ').drawn();
    press(page, 'back');
    const before = page.text;
    press(page, 'b');
    const changes = changesMade(before, page.text, 'b', true);
    // The space there gives way to the letter, and the line has its break again.
    expect(changes).toEqual([{ from: 13, removed: ' ', inserted: 'b\n' }]);
    page.drawn(before);
    page.drawn(applyTextChanges(before, changes), { changes, to: endOfChanges(changes) });
    expect(page.type('ZZ').text).toBe('Two lines ofcbZZ\none paragraph.\n');
  });

  it('⌘Y of a letter and a space typed at the end of a line without its space: the cursor is after both', () => {
    const page = new Page('Two lines of\none paragraph.\n').at('of').delete();
    const before = page.text;
    const changes = changesMade(before, page.type('X ').text, 'X ');
    page.drawn(before);
    page.drawn(applyTextChanges(before, changes), { changes, to: endOfChanges(changes) });
    expect(page.blocks).toEqual(['Two lines ofX one paragraph.']);
    expect(page.type('ZZ').blocks).toEqual(['Two lines ofX ZZone paragraph.']);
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

it('KF-D137 v27: the last paragraph made a list, or taken out after a new one: no blank lines at the file’s end', () => {
  const list = '\\begin{itemize}\n  \\item Two.\n\\end{itemize}';
  const proj = projectLatexToDoc('One.\n\nTwo.\n');
  const { schema, doc, content } = { ...proj, schema: palimtexSchema, content: proj.doc.children };
  const start = EditorState.create({ schema, doc });
  let state = start.apply(start.tr.setSelection(TextSelection.create(doc, doc.content.size - 1)));
  wrapIn(schema.nodes.bullet_list)(state, (tr) => (state = state.apply(tr)));
  expect(textOfPage(proj, state.doc)).toBe(`One.\n\n${list}\n`);
  const typed = schema.nodes.paragraph.create(null, schema.text('New.'));
  const without = doc.type.create(doc.attrs, [content[0]!, typed]);
  expect(textOfPage(proj, without)).toBe('One.\n\nNew.\n');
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
