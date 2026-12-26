/**
 * Words looked for (⌘F), the same in every part of the window: which places of a text are them,
 * and how many there are, in words. Capitals do not matter, nor the kind of dash or quotation
 * mark, nor the accents of a letter typed without one. No DOM, tested.
 */

/** What was found: how many places, and which of them is shown (the first is 1). */
export interface Found {
  count: number;
  at?: number;
  /** Said in place of the count. */
  says?: string;
}

/** No more places than this are marked and counted. */
export const MOST_FOUND = 10_000;

/** Signs that are one key on a keyboard and several in a paper. */
const SAME_SIGN = ["'‘’‛ʼ", '"“”„‟', '-‐‑–−'];

/** The letters of each plain one with an accent: `e` has è, é, ê and so on. */
const ACCENTED = (() => {
  const letters = new Map<string, string>();
  for (const [from, to] of [
    [0xc0, 0x24f],
    [0x1e00, 0x1eff],
  ] as const) {
    for (let code = from; code <= to; code++) {
      const letter = String.fromCharCode(code);
      const plain = letter.normalize('NFD')[0]!;
      if (plain !== letter && /[a-z]/.test(plain))
        letters.set(plain, (letters.get(plain) ?? plain) + letter);
    }
  }
  return letters;
})();

/**
 * The words as a pattern, or nothing when none are given. `brokenLines`: a word may go on in the
 * next line after a hyphen, as on a PDF's page.
 */
export function wordsPattern(words: string, brokenLines = false): RegExp | undefined {
  if (!words.trim()) return undefined;
  const parts = [...words.normalize('NFC').replace(/\s+/g, ' ')].map((sign) => {
    if (sign === ' ') return '\\s+';
    const same = SAME_SIGN.find((signs) => signs.includes(sign));
    if (same) return `[${same.replace('-', '\\-')}]${brokenLines ? '\\n?' : ''}`;
    const letters = ACCENTED.get(sign.toLowerCase());
    if (letters) return `[${letters}]\\p{M}*`;
    return sign.replace(/[\\^$.*+?()[\]{}|/]/, '\\$&');
  });
  const source = parts.reduce((all, part) => {
    const isGap = !brokenLines || all.endsWith('\\s+') || part === '\\s+';
    return `${all}${isGap ? '' : '(?:-\\n)?'}${part}`;
  });
  return new RegExp(source, 'giu');
}

/**
 * The same for a text that is written, where they are also replaced: just as typed, but for
 * capitals. `wraps`: a space between two words can be the end of a line, as in LaTeX.
 */
export function typedPattern(words: string, wraps = false): string {
  const typed = words.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  return wraps ? typed.replace(/(?<=\S) (?=\S)/g, '(?: |[ \\t]*\\n[ \\t]*)') : typed;
}

/** Whether a text has the words in it. */
export const hasWords = (text: string, pattern: RegExp): boolean => text.search(pattern) >= 0;

/**
 * A stretch of a text as it is drawn: a change not decided yet shows the words it takes out and
 * those it puts in beside each other, and among these what one person put in and another took out
 * again (`gone`).
 */
export interface Piece {
  text: string;
  change?: 'out' | 'in' | 'gone';
}

/** What is left out of a text to read it as it would be, as it was, and before some of it went. */
const LEFT_OUT: readonly (readonly Piece['change'][])[] = [
  ['out', 'gone'],
  ['in', 'gone'],
  ['out'],
];

/** Between two pieces that are not read as one: nothing looked for goes across it. */
export const BREAK: Piece = { text: '\0' };

/** A part of a place: letters `from` to `to` of a piece. */
export interface Span {
  piece: number;
  from: number;
  to: number;
}

/**
 * Where the words are in a text drawn in pieces, in its order; each place in as many parts as it
 * has pieces. Around a change they are found in the text as it was, as it would be, and with the
 * words still in it that went again.
 */
export function placesOf(
  pieces: readonly Piece[],
  pattern: RegExp,
  most = MOST_FOUND,
): (readonly Span[])[] {
  const has = (change: Piece['change']) => pieces.some((piece) => piece.change === change);
  const readings = LEFT_OUT.slice(0, has('gone') ? 3 : has('out') || has('in') ? 2 : 1);
  const places = new Map<string, readonly Span[]>();
  for (const leftOut of readings) {
    let text = '';
    const read: { piece: number; start: number }[] = [];
    pieces.forEach((piece, index) => {
      if (piece.text === '' || (piece.change && leftOut.includes(piece.change))) return;
      read.push({ piece: index, start: text.length });
      text += piece.text;
    });
    let at = 0;
    let found = 0;
    for (const match of text.matchAll(pattern)) {
      if (++found > most) break;
      const end = match.index + match[0].length;
      while (at + 1 < read.length && read[at + 1]!.start <= match.index) at += 1;
      const spans: Span[] = [];
      for (let i = at; i < read.length && read[i]!.start < end; i++) {
        const { piece, start } = read[i]!;
        spans.push({
          piece,
          from: Math.max(0, match.index - start),
          to: Math.min(pieces[piece]!.text.length, end - start),
        });
      }
      const [first] = spans;
      const key = `${first!.piece}:${first!.from}`;
      if (!places.has(key)) places.set(key, spans);
    }
  }
  const inOrder = [...places.values()].sort(([a], [b]) => a!.piece - b!.piece || a!.from - b!.from);
  return inOrder.slice(0, most);
}

/** What the box says of what was found; nothing while nothing is looked for. */
export function foundWords(words: string, { count, at, says }: Found): string {
  if (says) return says;
  if (!words.trim() && count === 0) return '';
  if (count === 0) return 'No matches';
  const all = `${count.toLocaleString('en-US')}${count >= MOST_FOUND ? ' or more' : ''}`;
  if (at !== undefined) return `${at.toLocaleString('en-US')} of ${all}`;
  return `${all} ${count === 1 ? 'match' : 'matches'}`;
}

/** Longer ones are a passage somebody chose for something else. */
const LONGEST = 200;

/** Words chosen in a part as they go into the box: in one line; none when it is a whole passage. */
export function wordsToFind(chosen: string): string {
  const words = chosen.replace(/\s*\n\s*/g, ' ').trim();
  return words.length > LONGEST ? '' : words;
}
