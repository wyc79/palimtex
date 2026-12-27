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
/** Where nothing says that the title and the authors are over, a title is in one of so many lines. */
const TOP_LINES = 15;
/** What follows a title and its authors: a heading of its own, or one its text runs on from. */
const HEADING = /^(\d|[ivx])*(abstract|summary|introduction)$/;
const RUN_IN_HEADING = /^(abstract|key ?words?|index terms)\b/;
/** Lines above a title, or right below it, that make the page a supplement's or about that paper. */
const NOT_THE_PAPER = [
  // Not "Supplement article": a paper printed in a journal's supplement.
  /^(\w+ )?(supplement(s|al|ary)?(?! articles?$)|appendi(x|ces))( [a-z]+){0,4}$/,
  /^supporting (information|materials?|text|data)( [a-z]+){0,3}$/,
  /^(\w+ )?(errat(um|a)|corrigend(um|a)|addend(um|a)|corrections?|retraction|expression of concern)( (notice|note))?( open access)?$/,
  /^(\w+ )?(rejoinder|reply|response|comments?|commentary|discussion)( open access)?$/,
  /^book reviews?$|^reviewed by /,
  /\b(reply|response|comments?|commentary|review|discussion|corrections?|corrigendum|erratum|addendum|retraction|notice|note) (to|on|of|for)$/,
];

/** A line of its own below the authors that makes the page a supplement's. */
const IS_SUPPLEMENT =
  /^((online|web|internet|electronic) )?((supplement(al|ary)|supporting) (information|materials?|text|data|notes?|methods|appendi(x|ces)|files?)|appendi(x|ces))( (for|to|of)\b.*)?$/;

/** A file named by an id, as Mendeley does: nothing in it is a year or a name. */
const IS_ID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}\b|^[\da-f]{16,}\b/i;

const NUMBERS: Record<string, string> = { doi: 'DOI', arxiv: 'arXiv number' };
const kindOf = (number: string) => number.split(':')[0]!;

/** What a PDF of an entry can be known by: `doi:…`, `arxiv:…`. */
export function numbersOf({ doi, arxiv }: BibEntry): string[] {
  const plain = plainDoi(doi);
  return [...(plain ? [`doi:${plain}`] : []), ...(arxiv ? [`arxiv:${arxiv}`] : [])];
}

/**
 * The DOI only an entry's `url` has: it finds a PDF nothing else finds, and says nothing against
 * one that is found otherwise.
 */
export const numbersOfAddress = ({ urlDoi }: BibEntry): string[] =>
  urlDoi ? [`doi:${urlDoi}`] : [];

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

/** The top of a page, where its own title is: further down, a title is a keyword or a heading. */
function topOf(start: readonly string[], title: string): readonly string[] {
  const at = start.findIndex((words) => {
    const line = inOnePiece(words);
    return HEADING.test(line) || (RUN_IN_HEADING.test(words) && !title.startsWith(line));
  });
  return start.slice(0, at < 0 ? TOP_LINES : at);
}

/** What on a page says that it is not the paper whose title is on these lines; undefined: nothing. */
function sayingOther(
  lines: readonly string[],
  [first, last]: [first: number, last: number],
  title: string,
): string | undefined {
  const around = [...lines.slice(0, first), ...lines.slice(last + 1, last + 2)];
  const said = around.find((line) => NOT_THE_PAPER.some((kind) => kind.test(line)));
  // Where an abstract follows, it is the paper, which only links to its supplement there.
  if (said || lines.slice(last + 1).some(isAbstract)) return said;
  return topOf(lines, title)
    .slice(last + 1)
    .find((line) => IS_SUPPLEMENT.test(line));
}

const isAbstract = (words: string) =>
  /^(abstract|summary)$/.test(inOnePiece(words)) || /^abstract\b/.test(words);

/**
 * Whether a page that names an entry's number is that paper's: its title is there on lines of its
 * own, wherever a publisher's own column lets it stand, and nothing says that the page is an
 * erratum's, a reply's or a supplement's, which print the number and the title too.
 */
export function isUnderItsTitle(entry: BibEntry, start: readonly string[]): boolean {
  const before = beforeReferences(start);
  const at = linesOf(before, titleOf(entry));
  return at !== undefined && sayingOther(before, at, titleOf(entry)) === undefined;
}

/** Whether something on a page with an entry's title says that it is about that paper only. */
export function isAboutIt(entry: BibEntry, start: readonly string[]): boolean {
  const before = beforeReferences(start);
  const at = linesOf(before, titleOf(entry));
  return at !== undefined && sayingOther(before, at, titleOf(entry)) !== undefined;
}

/** Why the title is not the PDF's own; undefined when it is. */
function titleProblem(entry: BibEntry, start: readonly string[]): string | undefined {
  const title = titleOf(entry);
  if (!title) return 'the .bib file gives no title';
  const before = beforeReferences(start);
  const at = linesOf(topOf(before, title), title);
  if (at) {
    const other = sayingOther(before, at, title);
    return other && `the first page also says “${other}”, so it may not be the paper itself`;
  }
  if (isInLines(start, title)) return 'the title is on the first page, but not at its top';
  return inOnePiece(start.join('')).includes(title)
    ? 'the title is on the first page only among other words'
    : 'the title is not on the first page';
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
  const fileName = IS_ID.test(name) ? '' : name;
  const start = beforeReferences(facts?.start ?? []);
  const noTitle = titleProblem(entry, facts?.start ?? []);
  const surname = wordsOfName(firstSurname(entry.author));
  const year = /\d{4}/.exec(entry.year)?.[0];
  const inName = yearsIn(fileName);
  const signs = {
    title: noTitle === undefined,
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
        noTitle ?? false,
        !signs.author &&
          (surname
            ? 'the first author is neither on the first page nor in the file name'
            : 'the .bib file gives no author'),
        !signs.year &&
          (year
            ? `the year ${year} is not on the first page${inName[0] ? `, and the file name says ${inName[0]}` : ''}`
            : 'the .bib file gives no year'),
        numberInWords(entry, facts),
      ]
    : ['the first page cannot be read'];
  const said = [
    agree.length > 0 && `${listed(agree)} ${agree.length === 1 ? 'agrees' : 'agree'}`,
    ...not,
  ].filter(Boolean);
  const inWords = said.join('; ');
  return { ...signs, inWords: `${inWords[0]!.toUpperCase()}${inWords.slice(1)}` };
}

/** Why an entry's own number does not settle it. */
function numberInWords(entry: BibEntry, { own, named }: PdfFacts): string | false {
  const numbers = numbersOf(entry);
  const all = [...numbers, ...numbersOfAddress(entry)];
  if (own.some((one) => all.includes(one))) return false;
  const other = contradicted(own, numbers);
  if (other) return `the PDF gives another ${NUMBERS[kindOf(other)]} as its own`;
  const there = named.flat().find((one) => all.includes(one));
  const shown = there ?? numbers[0];
  if (!shown) return false;
  const what = `the ${NUMBERS[kindOf(shown)]} ${shown.slice(shown.indexOf(':') + 1)}`;
  return there
    ? `${what} is on the first page, maybe as that of another paper`
    : `${what} is not on the first page`;
}
