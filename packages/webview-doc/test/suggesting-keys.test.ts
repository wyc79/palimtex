/** Suggesting: what a key pressed beside a formula, a command, a heading or a card stores. */
import { describe, expect, it } from 'vitest';
import { applyOps } from '@palimtex/core/browser';
import { Suggesting } from './support/suggesting.js';

/** The file once all that is suggested is stored and accepted; nothing is left to store then. */
function accepted(view: Suggesting): string {
  const text = applyOps(view.source, view.stored().pending());
  const { length } = view.revisions;
  expect(view.stored().revisions).toHaveLength(length);
  return text;
}
const listOf = (...items: string[]) =>
  `\\begin{itemize}\n${items.map((item) => `  \\item ${item}\n`).join('')}\\end{itemize}\n`;

describe('KF-D168: Enter beside a chosen formula leaves it where it is', () => {
  const PLACES: [string, string, string][] = [
    ['a list', listOf('One pot $t = 4$ sang.'), listOf('One pot ', 'Now $t = 4$ sang.')],
    ['a paragraph', 'One pot $t = 4$ sang.\n', 'One pot \n\nNow $t = 4$ sang.\n'],
  ];
  it.each(PLACES)('in %s, and what is typed next is before it', (_name, source, now) => {
    for (const isStored of [false, true]) {
      const view = new Suggesting(source).before(' sang').backspace().enter();
      if (isStored) view.stored();
      expect(accepted(view.type('Now '))).toBe(now);
      expect(view.settled).toEqual([]);
      while (view.pending().length > 0) view.undo().stored();
      expect(view.text).toBe(new Suggesting(source).text);
    }
  });

  it('in the words of a suggestion, a formula suggested there too', () => {
    const source = listOf('One pot sang.');
    const view = new Suggesting(source).arrives(['pot', 'pot by $t = 4$ again']);
    view.before(' again').backspace().enter();
    expect(accepted(view)).toBe(listOf('One pot by ', '$t = 4$ again sang.'));
  });
});

describe('KF-D169: a figure or a table is taken out with its caption', () => {
  const EQUATION = '\\begin{equation}\n  t = 4\n\\end{equation}';
  const FIGURE =
    '\\begin{figure}\n  \\includegraphics{kettle}\n  \\caption{A kettle.}\n\\end{figure}';
  const TABLE =
    '\\begin{table}\n  \\begin{tabular}{l}\n    Cups \\\\\n  \\end{tabular}\n  \\caption{All cups.}\n\\end{table}';
  it.each([
    ['between two paragraphs', (card: string) => `One pot.\n\n${card}\n\nTwo cups.\n`],
    ['as the last', (card: string) => `One pot.\n\n${card}\n`],
    ['as the first', (card: string) => `${card}\n\nTwo cups.\n`],
  ])('%s: what is typed next is stored as it is after an equation', (_where, paper) => {
    const typed = (card: string, isSlow: boolean) => {
      const view = new Suggesting(paper(card)).choose(card.slice(0, 12)).backspace();
      if (isSlow) view.stored();
      const text = accepted(view.type('abc'))
        .replace(/\n{3,}/g, '\n\n')
        .trimStart();
      expect(view.settled).toEqual([]);
      for (let i = 0; i < 4; i++) view.undo().stored();
      expect(view.pending()).toEqual([]);
      expect(view.text).toBe(new Suggesting(paper(card)).text);
      return text;
    };
    for (const isSlow of [false, true])
      for (const card of [FIGURE, TABLE]) expect(typed(card, isSlow)).toBe(typed(EQUATION, isSlow));
  });
});
