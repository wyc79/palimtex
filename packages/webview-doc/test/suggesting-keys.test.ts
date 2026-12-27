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
