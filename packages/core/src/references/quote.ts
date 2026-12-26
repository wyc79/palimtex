/**
 * Words looked for on a page of a PDF. What a page's layout does to them is allowed for: line
 * ends, a word parted over one, joined letters, and the kind of quotation mark or dash. Another
 * word is another word, so a quote has to be whole words as well: "significant" is not quoted
 * from "insignificant".
 */
import { expandLigatures } from '../pdf/text-utils.js';

/** A hyphen between letters at a line's end: of the word, or only of the line. */
const LINE_HYPHEN = '\u0001';
const DASH = '–';
const CJK = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]`;
const WORD = String.raw`[\p{L}\p{N}\p{M}]`;
const LETTER = String.raw`[\p{L}\p{M}]`;

/** A text as compared, on one line. */
function plain(text: string): string {
  return (
    expandLigatures(text)
      .normalize('NFC')
      .replace(/[‚‛′]/g, "'")
      .replace(/[„‟″]|''|``/g, '"')
      .replace(
        new RegExp(
          String.raw`(?<=${LETTER})(?:[-‐‑\u00AD][ \t]*\r?\n\s*|\u00AD)(?=${LETTER})`,
          'gu',
        ),
        LINE_HYPHEN,
      )
      // Beside a number it is no line's: 18-25 is not 1825. Some PDFs write it as a soft one.
      .replace(new RegExp(String.raw`(?<=${WORD})[-‐‑\u00AD][ \t]*\r?\n\s*(?=${WORD})`, 'gu'), '-')
      .replace(new RegExp(String.raw`(?<=${WORD})\u00AD(?=${WORD})`, 'gu'), '-')
      .replace(/\u00AD/g, '')
      .replace(/[‐‑−]/g, '-')
      .replace(/\s+/g, ' ')
      // A dash between words, whichever was typed; a hyphen in a word is another thing.
      .replace(/ ?(?:-{2,}|[‒–—―]) ?| - /g, DASH)
      .replace(new RegExp(`(?<=${CJK}) (?=${CJK})`, 'gu'), '')
      .trim()
  );
}

/** What finds `words` in a {@link plain} text. */
function finder(words: string, flags: string, wholeWords: boolean): RegExp | undefined {
  const wanted = plain(words);
  if (!wanted) return undefined;
  let pattern = '';
  let before: string | undefined;
  for (const char of wanted) {
    if (char === LINE_HYPHEN) {
      pattern += `[-${LINE_HYPHEN}]?`;
    } else if (char === '-' || char === DASH) {
      pattern += `[-${DASH}${LINE_HYPHEN}]`;
    } else if (char === ' ' && before === '-') {
      // Copied with its line's end: "exam- ple".
      pattern += ` ?`;
    } else {
      if (before && isLetter(char) && isLetter(before)) pattern += `${LINE_HYPHEN}?`;
      pattern += char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    }
    before = char;
  }
  return new RegExp(wholeWords ? whole(wanted, pattern) : pattern, `${flags}u`);
}

const isWord = (char: string) => new RegExp(WORD, 'u').test(char);
const isLetter = (char: string) => new RegExp(LETTER, 'u').test(char);
const isDigit = (char: string) => /\p{N}/u.test(char);

/** Not a part of a longer word, compound or number: 5 is not quoted from 0.5, 2.5 or −5. */
function whole(wanted: string, pattern: string): string {
  const first = [...wanted][0]!;
  const last = [...wanted].at(-1)!;
  const cjk = new RegExp(CJK, 'u');
  const starts = [
    ...(isWord(first) && !cjk.test(first)
      ? [`(?<![\\p{L}\\p{N}\\p{M}${LINE_HYPHEN}])(?<!${WORD}-)`]
      : []),
    ...(isDigit(first)
      ? [String.raw`(?<!\p{N}[.,])(?<!(?:^|[^\p{L}\p{N}])-)(?<!(?:^|\P{N})\.)`]
      : []),
  ];
  const ends = [
    ...(isWord(last) && !cjk.test(last)
      ? [`(?![\\p{L}\\p{N}\\p{M}${LINE_HYPHEN}])(?!-${WORD})`]
      : []),
    ...(isDigit(last) ? [String.raw`(?![.,]\p{N})`] : []),
  ];
  return `${starts.join('')}${pattern}${ends.join('')}`;
}

/** Whether a page has these words, as one passage. */
export function findWords(page: string, words: string): boolean {
  return finder(words, '', true)?.test(plain(page)) ?? false;
}

/** Text shown on either side of words that were searched for. */
const AROUND = 200;

/** Each place some words are on a page, in any case, with the text around it. */
export function passagesWith(page: string, words: string): string[] {
  const text = plain(page);
  const found = finder(words, 'gi', false);
  if (!found) return [];
  return [...text.matchAll(found)].map((match) => {
    const from = Math.max(0, match.index - AROUND);
    const to = Math.min(text.length, match.index + match[0].length + AROUND);
    const passage = text.slice(from, to).replaceAll(LINE_HYPHEN, '').trim();
    return `${from > 0 ? '…' : ''}${passage}${to < text.length ? '…' : ''}`;
  });
}
