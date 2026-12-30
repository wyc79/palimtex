/**
 * What a person can move in Suggesting, in one act or by cut and paste, and the paper once it is
 * accepted (KF D202). Read by the tests of Document View and of the CLI.
 */
import type { Suggesting } from './suggesting.js';

export const LIST = [
  'Before it.',
  '',
  '\\begin{itemize}',
  '  \\item The kettle sang. The pot was cold. Nobody looked.',
  '  \\item Two pans hung by the door. One was old.',
  '  \\item A lid fell twice.',
  '\\end{itemize}',
  '',
  'The end came late. Then it rained.',
  '',
].join('\n');
const NUMBERED = LIST.replaceAll('itemize', 'enumerate');
/** A list in a list, which the page has as LaTeX, in a box of its own. */
export const NESTED = [
  '\\begin{itemize}',
  '  \\item The kettle sang. The pot was cold.',
  '  \\begin{itemize}',
  '    \\item Two pans hung by the door.',
  '    \\item A lid fell twice. It was old.',
  '  \\end{itemize}',
  '  \\item Nobody looked.',
  '\\end{itemize}',
  '',
].join('\n');
const PLAIN = [
  'The kettle sang. The pot was cold. Nobody looked.',
  '',
  'Two pans hung by the door.',
  '',
  'The end came late.',
  '',
].join('\n');

export interface Move {
  name: string;
  paper: string;
  /** The words moved, and right after which others they go. */
  words: string;
  after: string;
}

/** `paper` with the words of a move where they go. */
export const movedPaper = ({ paper, words, after }: Omit<Move, 'name'>): string =>
  paper.replace(words, '').replace(after, after + words);

const POT = ' The pot was cold.';
/** Sentences, moved whole. */
export const MOVES: readonly Move[] = [
  { name: 'within one item', paper: LIST, words: POT, after: 'looked.' },
  { name: 'to the item below', paper: LIST, words: POT, after: 'was old.' },
  { name: 'to the item above', paper: LIST, words: ' One was old.', after: 'sang.' },
  { name: 'out of the list', paper: LIST, words: POT, after: 'late.' },
  { name: 'into the list', paper: LIST, words: ' Then it rained.', after: 'twice.' },
  { name: 'in a numbered list', paper: NUMBERED, words: POT, after: 'was old.' },
  { name: 'within a paragraph', paper: PLAIN, words: POT, after: 'looked.' },
  { name: 'to another paragraph', paper: PLAIN, words: POT, after: 'the door.' },
];

/** Each way to move what is selected to right after some words. */
export const WAYS: ReadonlyArray<[string, (view: Suggesting, after: string) => Suggesting]> = [
  ['cut and pasted', (view, after) => view.cut().after(after).pasteCut()],
  ['pasted once the cut is stored', (view, after) => view.cut().stored().after(after).pasteCut()],
  ['dragged', (view, after) => view.drag('after', after)],
];
