/**
 * What an entry and one PDF have in common: the entry's DOI or arXiv number, its title, its first
 * author and its year. The last three together make a match sure when the entry gives no number
 * (owner, 2026-12-26); which of them agree is said in words to the person who is asked otherwise.
 */
import * as path from 'node:path';
import { type BibEntry, firstSurname } from '../latex/commands.js';
import { plainDoi } from '../latex/identifiers.js';
import { listed } from '../util/format.js';
import type { PdfFacts } from './kept.js';
import {
  beforeReferences,
  inOnePiece,
  lettersOfLatex,
  wordsOf,
  wordsOfName,
  yearsIn,
} from './pdf-facts.js';
import type { ReferenceSigns } from './states.js';

/** Lines a title may be broken over. */
const TITLE_LINES = 6;
/** A line right before or after a title that makes the page a supplement's, or about that paper. */
const NOT_THE_PAPER =
  /^(online )?(supplement\w*|supporting|appendix)( \w+)?( (to|of|for))?$|\b(reply|response|comments?|commentary|review|corrections?|corrigendum|erratum) (to|on|of)$/;

/** A file named by a number drawn at random, as Mendeley does: digits in it are no year. */
const DRAWN_NAME = /^[\da-f-]{32,}$/i;

const NUMBERS: Record<string, string> = { doi: 'DOI', arxiv: 'arXiv number' };
const kindOf = (number: string) => number.split(':')[0]!;

/** What a PDF of an entry can be known by: `doi:…`, `arxiv:…`. */
export function numbersOf({ doi, arxiv }: BibEntry): string[] {
  const plain = plainDoi(doi);
  return [...(plain ? [`doi:${plain}`] : []), ...(arxiv ? [`arxiv:${arxiv}`] : [])];
}

/** The number of an entry a PDF contradicts: it gives another of that kind, and none that agrees. */
export const contradicted = (own: readonly string[], numbers: readonly string[]) =>
  own.some((number) => numbers.includes(number))
    ? undefined
    : numbers.find((number) => own.some((other) => kindOf(other) === kindOf(number)));

/** An entry's title as compared; an entry without one gives its key for it. */
export const titleOf = ({ title, key }: BibEntry) => (title === key ? '' : lettersOfLatex(title));

/** The first and last line a title takes up on a page, when it has them for itself. */
function linesOf(
  start: readonly string[],
  title: string,
): [first: number, last: number] | undefined {
  const lines = title ? start.map(inOnePiece) : [];
  for (const first of lines.keys()) {
    let joined = '';
    for (let last = first; last < Math.min(first + TITLE_LINES, lines.length); last++) {
      joined += lines[last]!;
      if (joined === title) return [first, last];
      if (!title.startsWith(joined)) break;
    }
  }
  return undefined;
}

/** Whether a title is on a page as lines of its own, not within a sentence or a reference. */
export const isInLines = (start: readonly string[], title: string): boolean =>
  linesOf(start, title) !== undefined;

function isItsTitle(start: readonly string[], title: string): boolean {
  const at = linesOf(start, title);
  return (
    at !== undefined &&
    ![start[at[0] - 1], start[at[1] + 1]].some((line) => line && NOT_THE_PAPER.test(line))
  );
}

/** Whether a name is among some words, whole; a note's number can stand right after it. */
const hasName = (words: string, name: string) => new RegExp(`(^| )${name}\\d*( |$)`).test(words);

/** Whether the title, the first author and the year all agree. */
export const allAgree = ({ title, author, year }: ReferenceSigns): boolean =>
  title && author && year;

export function signsOf(
  entry: BibEntry,
  { relPath, facts }: { relPath: string; facts?: PdfFacts },
): ReferenceSigns {
  const name = path.posix.basename(relPath).replace(/\.pdf$/i, '');
  const fileName = DRAWN_NAME.test(name) ? '' : name;
  const start = beforeReferences(facts?.start ?? []);
  const surname = wordsOfName(firstSurname(entry.author));
  const [year] = yearsIn(entry.year);
  const inName = yearsIn(fileName);
  const signs = {
    title: isItsTitle(start, titleOf(entry)),
    author:
      surname !== '' &&
      [start.join(' '), wordsOf(fileName)].some((words) => hasName(words, surname)),
    year: year !== undefined && [...(facts?.years ?? []), ...inName, facts?.made].includes(year),
  };

  const agree = [
    ...(signs.title ? ['the title'] : []),
    ...(signs.author ? ['the first author'] : []),
    ...(signs.year ? ['the year'] : []),
  ];
  const not: Array<string | false> = facts?.readable
    ? [
        !signs.title && titleInWords(entry, facts),
        !signs.author &&
          (surname
            ? 'the first author is neither on the first page nor in the file name'
            : 'the .bib file gives no author'),
        !signs.year &&
          (year
            ? `the year ${year} is not on the first page${inName[0] ? `, and the file name says ${inName[0]}` : ''}`
            : 'the .bib file gives no year'),
        numberInWords(numbersOf(entry), facts),
      ]
    : ['the first page cannot be read'];
  const said = [
    agree.length > 0 && `${listed(agree)} ${agree.length === 1 ? 'agrees' : 'agree'}`,
    ...not,
  ].filter(Boolean);
  const inWords = said.join('; ');
  return { ...signs, inWords: `${inWords[0]!.toUpperCase()}${inWords.slice(1)}` };
}

function titleInWords(entry: BibEntry, { start }: PdfFacts): string {
  const title = titleOf(entry);
  if (!title) return 'the .bib file gives no title';
  return inOnePiece(start.join('')).includes(title)
    ? 'the title is on the first page only among other words'
    : 'the title is not on the first page';
}

/** Why an entry's own number does not settle it. */
function numberInWords(numbers: readonly string[], { own, named }: PdfFacts): string | false {
  const [number] = numbers;
  if (!number || own.some((one) => numbers.includes(one))) return false;
  const other = contradicted(own, numbers);
  if (other) return `the PDF gives another ${NUMBERS[kindOf(other)]} as its own`;
  const there = named.flat().find((one) => numbers.includes(one));
  const shown = there ?? number;
  const what = `the ${NUMBERS[kindOf(shown)]} ${shown.slice(shown.indexOf(':') + 1)}`;
  return there
    ? `${what} is on the first page, maybe as that of another paper`
    : `${what} is not on the first page`;
}
