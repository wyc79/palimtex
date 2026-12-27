/** Commands are not cut or grown by what is typed and formatted beside them, in both modes (KF D170). */
import fc from 'fast-check';
import type { EditorState } from 'prosemirror-state';
import { describe, expect, it } from 'vitest';
import { applyOps } from '@palimtex/core/browser';
import {
  diffProjectedBlocksToSourceOps,
  projectLatexToDoc,
  resolveSelectionToSourceRange,
  resolveSourceRangeToPmRange,
  toggleBoldCommand,
  toggleItalicCommand,
} from '@palimtex/webview-doc';
import { Page } from './support/editing.js';
import { Suggesting } from './support/suggesting.js';

/** The file once all that is suggested is stored and accepted. */
const accepted = (view: Suggesting): string => applyOps(view.source, view.stored().pending());

/** What a person does in either mode, by the words it is done at. */
interface Keys {
  /** The cursor before some words, at the end of the text, or some letters selected. */
  before(words: string): Keys;
  atEnd(): Keys;
  select(words: string, length: number): Keys;
  type(words: string): Keys;
  backspace(): Keys;
  bold(): Keys;
}
/** Those keys, one after the other, each by what it `does`. */
function keysOf(does: { [key in keyof Keys]: (...args: Parameters<Keys[key]>) => void }): Keys {
  const keys = {} as Keys;
  for (const name of Object.keys(does) as (keyof Keys)[])
    keys[name] = (...args: never[]) => {
      (does[name] as (...args: never[]) => void)(...args);
      return keys;
    };
  return keys;
}
/** In Editing, the text drawn anew after each key when `isSlow`. */
const inEditing = (page: Page, isSlow: boolean): Keys => {
  const drawn = () => isSlow && page.drawn();
  return keysOf({
    before: (words) => page.at(words, false),
    atEnd: () => page.cursor(page.state.doc.content.size - 1),
    select: (words, length) => page.select(words, length),
    type: (words) => {
      for (const letter of words) {
        page.type(letter);
        drawn();
      }
    },
    backspace: () => {
      page.backspace();
      drawn();
    },
    bold: () => {
      page.run(toggleBoldCommand);
      drawn();
    },
  });
};
const inSuggesting = (view: Suggesting): Keys =>
  keysOf({
    before: (words) => view.before(words),
    atEnd: () => view.at(view.state.doc.content.size - 1),
    select: (words, length) => view.selectFrom(words, length),
    type: (words) => view.type(words),
    backspace: () => view.backspace(),
    bold: () => view.bold(),
  });

/** What is written the same in Editing, and in Suggesting once it is accepted. */
const both = (
  source: string,
  act: (keys: Keys) => unknown,
  expected: string,
  isFormat = false,
): void => {
  for (const isSlow of [false, true]) {
    const page = new Page(source);
    act(inEditing(page, isSlow));
    expect(page.text, `in Editing, ${isSlow ? 'slow' : 'quick'}`).toBe(expected);
  }
  // Read again from the file, the page says the same.
  const again = projectLatexToDoc(expected);
  expect(diffProjectedBlocksToSourceOps(expected, 'kettle.tex', again, again.doc)).toEqual([]);
  const view = new Suggesting(source);
  act(inSuggesting(view));
  expect(accepted(view), 'in Suggesting').toBe(expected);
  const { length } = view.revisions;
  expect(view.stored().revisions, 'nothing is left to store').toHaveLength(length);
  // Drawn again from what is stored, it is in the text as it was typed, and stored no second time.
  const shown = view.text;
  // A format is drawn there as words struck and put in.
  if (!isFormat) expect(view.reopened().text).toBe(shown);
  expect(view.reopened().over).toBe('');
  expect(view.stored().revisions, 'nothing is stored again').toHaveLength(length);
};

describe('KF-D170: a letter typed right after a command does not go on in its name', () => {
  it.each([
    ['in a paragraph', 'We use \\LaTeX to write it.\n', 'We use \\LaTeX{}xy to write it.\n'],
    [
      'in a list',
      '\\begin{itemize}\n  \\item We use \\LaTeX to write.\n\\end{itemize}\n',
      '\\begin{itemize}\n  \\item We use \\LaTeX{}xy to write.\n\\end{itemize}\n',
    ],
    [
      'in a heading',
      '\\section{With \\LaTeX to write}\n',
      '\\section{With \\LaTeX{}xy to write}\n',
    ],
    [
      'in a caption',
      '\\begin{figure}\n\\includegraphics{a}\n\\caption{With \\LaTeX to write.}\n\\end{figure}\n',
      '\\begin{figure}\n\\includegraphics{a}\n\\caption{With \\LaTeX{}xy to write.}\n\\end{figure}\n',
    ],
    [
      'in bold words',
      'We \\textbf{use \\LaTeX to write} it.\n',
      'We \\textbf{use \\LaTeX{}xy to write} it.\n',
    ],
  ])('%s', (_where, source, expected) => {
    both(source, (keys) => keys.before(' to write').type('xy'), expected);
  });

  it('typed at the very end, and taken out again', () => {
    both(
      'One.\n\nWe use \\LaTeX\n',
      (keys) => keys.atEnd().type('x'),
      'One.\n\nWe use \\LaTeX{}x\n',
    );
    const page = new Page('We use \\LaTeX\n');
    inEditing(page, false).atEnd().type('x').backspace();
    expect(page.text).toBe('We use \\LaTeX\n');
    const view = new Suggesting('We use \\LaTeX\n');
    inSuggesting(view).atEnd().type('x');
    view.stored().backspace();
    expect(accepted(view)).toBe('We use \\LaTeX\n');
  });

  it('a command typed by hand is not cut, whatever comes back between its letters', () => {
    // The first backslash is put in from the menu of commands.
    for (const isSlow of [false, true]) {
      const page = new Page('We use it.\n').at('use');
      const keys = inEditing(page, isSlow).type(' \\LaTeX');
      expect(page.text).toBe('We use \\LaTeX it.\n');
      keys.type(' or');
      expect(page.text).toBe('We use \\LaTeX or it.\n');
      // Done with, it is a unit as any other.
      page.drawn();
      keys.before(' or').type('x');
      expect(page.text).toBe('We use \\LaTeX{}x or it.\n');
    }
  });

  it('what no name goes on with is written as it is typed', () => {
    for (const typed of ['.', ', x', ' x', '-x', '2x'])
      both(
        'We use \\LaTeX to write it.\n',
        (keys) => keys.before(' to write').type(typed),
        `We use \\LaTeX${typed} to write it.\n`,
      );
    const braced = 'We use \\LaTeX{} to write it.\n';
    both(braced, (keys) => keys.before(' to').type('x'), braced.replace('{}', '{}x'));
  });

  it('what stood between a command and a word taken out', () => {
    both(
      'With \\LaTeX, words.\n',
      (keys) => keys.before('words').backspace().backspace(),
      'With \\LaTeX{}words.\n',
    );
    both(
      'With \\LaTeX\\textbf{words} here.\n',
      (keys) => keys.select('words', 5).bold(),
      'With \\LaTeX{}words here.\n',
      true,
    );
  });

  it('two words with a command between them, formatted apart in the paper', () => {
    // The page holds the two as one; a change beside them writes neither of them anew.
    const source = 'With \\emph{\\LaTeX}\\emph{words} here.\n';
    const { doc, entries } = projectLatexToDoc(source);
    expect(entries[0]!.initialSerialized).toBe('With \\emph{\\LaTeX{}words} here.');
    expect(diffProjectedBlocksToSourceOps(source, 'a.tex', projectLatexToDoc(source), doc)).toEqual(
      [],
    );
    expect(new Page(source).at('words').type(' x').text).toBe(source.replace('words', 'words x'));
    // A comment on them is on them.
    const page = new Page(source).select('words');
    const { from, to } = page.state.selection;
    const on = resolveSelectionToSourceRange(page.proj, source, 'a.tex', from, to)!;
    expect(on.exactText).toBe('words');
    expect(resolveSourceRangeToPmRange(page.proj, on.from, on.to)).toMatchObject({ from, to });
  });

  it('⌘Z takes the letter back with what keeps it apart', () => {
    const source = 'We use \\LaTeX to write it.\n';
    const view = new Suggesting(source).before(' to').type('x').stored();
    expect(view.open()).toEqual([' > {}x']);
    expect(view.undo().stored().open()).toEqual([]);
  });
});

describe('KF-D170: a format does not begin or end inside a command', () => {
  const LINE = 'One line\\\\ and two.\n';
  it.each<[string, string, string, number, string]>([
    ['the first backslash of a line break', LINE, 'line', 5, 'One \\textbf{line}\\\\ and two.\n'],
    ['all of it', LINE, 'line', 6, 'One \\textbf{line\\\\} and two.\n'],
    ['the second one', LINE, '\\ and', 5, 'One line\\\\ \\textbf{and} two.\n'],
    ['its space', 'One\\\\[2pt] and two.\n', '\\\\[2pt] and', 5, 'One\\\\[2pt] and two.\n'],
    ['a thin space', 'Four\\,kg of it.\n', 'Four', 5, '\\textbf{Four}\\,kg of it.\n'],
    ['an accent', 'A na\\"ive one.\n', 'na', 4, 'A \\textbf{na}\\"ive one.\n'],
    ['its letter', "A caf\\'{e} here.\n", 'e} here', 7, "A caf\\'{e} \\textbf{here}.\n"],
  ])('chosen up to or from %s', (_what, source, words, length, expected) => {
    both(source, (keys) => keys.select(words, length).bold(), expected, true);
  });

  it('half a line break alone is no words to format', () => {
    both(LINE, (keys) => keys.select('\\\\ and', 1).bold(), LINE);
    const between = new Page(LINE).at('\\ and', false).run(toggleBoldCommand).type('x');
    expect(between.text).toBe('One line\\x\\ and two.\n');
  });

  it('with nothing selected it is for what is typed next, also right after a command’s own space', () => {
    for (const [source, before] of [
      ['We use \\LaTeX\\ and more.\n', 'and more'],
      ['One line\\\\ and more.\n', 'and more'],
      ['One line and more.\n', 'and more'],
      ['Four\\, and more.\n', ' and more'],
    ] as const)
      both(
        source,
        (keys) => keys.before(before).bold().type('red'),
        source.replace(before, () => `\\textbf{red}${before}`),
      );
  });

  it('bold taken off a part of it, and other formats', () => {
    const source = 'One \\textbf{line\\\\ and} two.\n';
    both(
      source,
      (keys) => keys.select('line', 5).bold(),
      'One line\\textbf{\\\\ and} two.\n',
      true,
    );
    expect(new Page(LINE).select('line', 5).run(toggleItalicCommand).text).toBe(
      LINE.replace('line', '\\emph{line}'),
    );
  });
});

describe('KF-D170: whatever is typed and formatted (property)', () => {
  const PAPER = [
    'With \\LaTeX, words\\\\ and \\emph{\\TeX}\\emph{ed} and \\ldots\\ more na\\"ive \\textbf{ones \\TeX\\emph{y} here}\\,kg.',
    '',
    '\\begin{itemize}\n  \\item Four\\,kg of \\LaTeX\n  \\item\\TeX{} too\\\\[2pt] now\n\\end{itemize}',
    '',
  ].join('\n');
  /** The commands of a text in their order, but for those of formats; braces after a backslash too. */
  const commandsIn = (latex: string) =>
    [...latex.matchAll(/\\(?:[A-Za-z]+|[\s\S])/g)]
      .map(([command]) => command)
      .filter((command) => !/^\\(?:textbf|emph)$/.test(command));
  /** A letter typed right after a backslash the page shows is the person's own command. */
  const isInOne = ({ selection: { $from } }: EditorState) =>
    /(?<!\\)(?:\\\\)*\\(?:\\\[[^\]]*)?$/.test($from.nodeBefore?.text ?? '');
  const steps = fc.array(
    fc.record({
      act: fc.constantFrom('type', 'type', 'bold', 'italic', 'pause'),
      letter: fc.constantFrom('x', 'y', ' ', '.', '2'),
      at: fc.nat(),
      length: fc.nat(12),
    }),
    { minLength: 1, maxLength: 8 },
  );
  const formats = { bold: toggleBoldCommand, italic: toggleItalicCommand };

  it('in Editing, the paper has the same commands', () => {
    fc.assert(
      fc.property(steps, (all) => {
        const page = new Page(PAPER);
        for (const { act, letter, at, length } of all) {
          if (act === 'pause') page.drawn();
          else if (act === 'type') {
            page.somewhere(at, 0);
            if (!isInOne(page.state)) page.type(letter);
          } else page.somewhere(at, length).run(formats[act as keyof typeof formats]);
        }
        expect(commandsIn(page.text)).toEqual(commandsIn(PAPER));
      }),
      { numRuns: 500 },
    );
  });

  it('in Suggesting, once all is accepted', () => {
    fc.assert(
      fc.property(steps, (all) => {
        const view = new Suggesting(PAPER);
        for (const { act, letter, at, length } of all) {
          if (act === 'pause') view.stored();
          else if (act === 'type') {
            view.anywhere(at, 0);
            if (!isInOne(view.state)) view.type(letter);
          } else if (act === 'bold') view.anywhere(at, length).bold();
        }
        expect(commandsIn(accepted(view))).toEqual(commandsIn(PAPER));
      }),
      { numRuns: 500 },
    );
  });
});
