import { type Writer, type WrittenWords, isSameWriter } from '@palimtex/core/browser';
import { writerClass, writerTitle } from './who-wrote.js';

/**
 * A piece of a change as read: words that stay, words taken out, words put in; `was`, the
 * person's own words the agent's correction replaced (KF D118); `gone`, words one put in and
 * another took out again (KF D132).
 */
export interface ChangePart {
  kind: 'same' | 'del' | 'was' | 'ins' | 'gone';
  text: string;
  /** Whose words; for those taken out again, by whom. */
  by?: Writer;
  takenOutBy?: Writer;
  /** Letters of the same word as the piece before it. */
  isSameWord?: true;
}

/** Whose a change is: all of it `by` one, or its words by who wrote each part. */
export interface ChangeWriters {
  by: Writer;
  struck?: readonly WrittenWords[];
  put?: readonly WrittenWords[];
}

const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

/** The sides' words that differ, in order, between the words all of them share at each end. */
function partsAcross(
  sides: ReadonlyArray<readonly [ChangePart['kind'], string]>,
  context: number,
): ChangePart[] {
  const words = sides.map(([, text]) => wordsOf(text));
  const first = words[0]!;
  const shortest = Math.min(...words.map((side) => side.length));
  let start = 0;
  while (start < shortest && words.every((side) => side[start] === first[start])) start += 1;
  let end = 0;
  const fromEnd = (side: string[]) => side[side.length - 1 - end];
  while (end < shortest - start && words.every((side) => fromEnd(side) === fromEnd(first))) {
    end += 1;
  }
  const parts: ChangePart[] = [];
  const add = (kind: ChangePart['kind'], some: string[]) => {
    if (some.length > 0) parts.push({ kind, text: some.join(' ') });
  };
  if (start > 0) {
    add('same', [...(start > context ? ['…'] : []), ...first.slice(0, start).slice(-context)]);
  }
  sides.forEach(([kind], index) => {
    const side = words[index]!;
    add(kind, side.slice(start, side.length - end));
  });
  if (end > 0) {
    const kept = first.slice(first.length - end);
    add('same', [...kept.slice(0, context), ...(end > context ? ['…'] : [])]);
  }
  return parts;
}

/**
 * A change as a person reads it: the words taken out and put in, with a few words that stay on
 * each side when both texts share them. An agent often sends a whole sentence again to change one
 * word of it, and both sentences in full hide which.
 */
export function changeParts(removed: string, inserted: string, context = 5): ChangePart[] {
  return partsAcross(
    [
      ['del', removed],
      ['ins', inserted],
    ],
    context,
  );
}

/**
 * The agent's correction of a change the person typed (KF D118), as one change: the paper's words
 * taken out, the person's words it replaced (`was`), then the agent's.
 */
export function correctionParts(
  removed: string,
  yours: string,
  inserted: string,
  context = 5,
): ChangePart[] {
  return partsAcross(
    [
      ['del', removed],
      ['was', yours],
      ['ins', inserted],
    ],
    context,
  );
}

const LETTER = /[\p{L}\p{N}]/u;

/** The words of a text by whose they are; one that two people wrote is in pieces. */
function wordPieces(words: readonly WrittenWords[], kind: 'del' | 'ins'): ChangePart[][] {
  const all: ChangePart[][] = [];
  let word: ChangePart[] | undefined;
  for (const { text, by, takenOutBy } of words) {
    for (const [piece] of text.matchAll(/\s+|\S+/g)) {
      if (/^\s/.test(piece)) {
        word = undefined;
        continue;
      }
      const part: ChangePart = {
        kind: takenOutBy ? 'gone' : kind,
        text: piece,
        by,
        ...(takenOutBy ? { takenOutBy } : {}),
      };
      const last = word?.at(-1);
      // Letters taken out of a word are in it; a word typed in the place of another is apart.
      const isTypedInItsPlace =
        last?.takenOutBy !== undefined && isSameWriter(last.takenOutBy, by) && !takenOutBy;
      const isLetters = last && LETTER.test(last.text.at(-1)!) && LETTER.test(piece[0]!);
      const isInText = last && !last.takenOutBy && !takenOutBy;
      if (word && (isInText || (isLetters && !isTypedInItsPlace))) {
        word.push({ ...part, isSameWord: true });
      } else all.push((word = [part]));
    }
  }
  return all;
}

/**
 * A change as `changeParts` gives it, each piece with whose it is (KF D132): the words that stay at
 * each end are nobody's, unless something was taken out among them.
 */
export function writtenParts(
  struck: readonly WrittenWords[],
  put: readonly WrittenWords[],
  context = 5,
): ChangePart[] {
  const removed = wordPieces(struck, 'del');
  const inserted = wordPieces(put, 'ins');
  const textOf = (word: readonly ChangePart[]) =>
    word.map((part) => (part.kind === 'gone' ? '' : part.text)).join('');
  const live = inserted.filter((word) => textOf(word) !== '');
  const shortest = Math.min(removed.length, live.length);
  let start = 0;
  while (start < shortest && textOf(removed[start]!) === textOf(live[start]!)) start += 1;
  let end = 0;
  while (
    end < shortest - start &&
    textOf(removed[removed.length - 1 - end]!) === textOf(live[live.length - 1 - end]!)
  ) {
    end += 1;
  }
  const pieces: ChangePart[] = [];
  let isStruck = false;
  /** The words taken out stand before the first that is not as it was. */
  const strike = () => {
    if (!isStruck) pieces.push(...removed.slice(start, removed.length - end).flat());
    isStruck = true;
  };
  let passed = 0;
  for (const word of inserted) {
    if (passed >= start) strike();
    const isLive = textOf(word) !== '';
    const isKept = isLive && (passed < start || passed >= live.length - end);
    for (const piece of word) {
      if (!isKept || piece.kind === 'gone') pieces.push(piece);
      else pieces.push({ ...piece, kind: 'same', by: undefined });
    }
    if (isLive) passed += 1;
  }
  strike();

  const parts: ChangePart[] = [];
  const isSame = (a?: Writer, b?: Writer) => (a && b ? isSameWriter(a, b) : a === b);
  for (const piece of pieces) {
    const last = parts.at(-1);
    if (
      last?.kind === piece.kind &&
      isSame(last.by, piece.by) &&
      isSame(last.takenOutBy, piece.takenOutBy)
    ) {
      last.text += (piece.isSameWord ? '' : ' ') + piece.text;
    } else parts.push({ ...piece });
  }
  const [first, last] = [parts[0], parts.at(-1)];
  if (first?.kind === 'same') {
    const words = first.text.split(' ');
    if (words.length > context) first.text = ['…', ...words.slice(-context)].join(' ');
  }
  if (last?.kind === 'same' && last !== first) {
    const words = last.text.split(' ');
    if (words.length > context) last.text = [...words.slice(0, context), '…'].join(' ');
  }
  return parts;
}

/** Pieces drawn in `element`: struck or new, in the colours of whoever wrote them; long ones shortened. */
function drawParts(
  element: HTMLElement,
  parts: ChangePart[],
  maxLength: number,
  me?: string,
): void {
  element.replaceChildren(
    ...parts.flatMap((part, index) => {
      const tag = part.kind === 'same' ? 'span' : part.kind === 'ins' ? 'ins' : 'del';
      const piece = document.createElement(tag);
      const { by, takenOutBy } = part;
      if (by) {
        piece.className = writerClass(takenOutBy ?? by);
        piece.title = writerTitle({ by, takenOutBy }, me);
      }
      if (part.kind === 'gone') piece.dataset.gone = '';
      if (part.kind === 'was') {
        piece.classList.add('ptx-was');
        piece.title = 'Your words, which the agent replaced';
      }
      piece.textContent =
        part.text.length > maxLength ? `${part.text.slice(0, maxLength - 1)}…` : part.text;
      return index > 0 && !part.isSameWord ? [' ', piece] : [piece];
    }),
  );
}

/**
 * A change drawn in `element`: the old words struck, then the new ones, in the colours of whoever
 * wrote them; long ones shortened. `me`: whoever is looking.
 */
export function drawChange(
  element: HTMLElement,
  { removed, inserted, writers }: { removed: string; inserted: string; writers?: ChangeWriters },
  maxLength = Infinity,
  me?: string,
): void {
  const { by, struck, put } = writers ?? {};
  const parts =
    struck && put
      ? writtenParts(struck, put)
      : changeParts(removed, inserted).map((part) =>
          part.kind === 'same' || !by ? part : { ...part, by },
        );
  drawParts(element, parts, maxLength, me);
}

/**
 * The agent's correction drawn in `element` (KF D118): the paper's words the person struck, the
 * person's that the agent replaced, then the agent's.
 */
export function drawCorrection(
  element: HTMLElement,
  removed: string,
  yours: string,
  inserted: string,
  maxLength = Infinity,
): void {
  const person: Writer = { kind: 'human', name: '' };
  const agent: Writer = { kind: 'agent', name: '' };
  const writers = { del: person, was: agent, ins: agent, gone: agent, same: undefined };
  const parts = correctionParts(removed, yours, inserted).map((part) => {
    const by = writers[part.kind];
    return by ? { ...part, by } : part;
  });
  drawParts(element, parts, maxLength);
}
