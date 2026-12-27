/** What one PDF says about which paper it is: its numbers and its first words. */
import { arxivNumbersIn, arxivStamp, doisIn, plainDoi } from '../latex/identifiers.js';
import { PdfNotReadError, openPdf } from '../pdf/page-text.js';
import { expandLigatures } from '../pdf/text-utils.js';
import { sha256 } from '../util/hash.js';
import type { PdfFacts } from './kept.js';

/** A page with fewer letters than this has no text to speak of. */
const FEWEST_LETTERS = 10;
/** Where a title is looked for: the start of the first page. */
const START_CHARACTERS = 3000;

const SPECIAL_LETTERS: Record<string, string> = {
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ı: 'i',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
};
const SPECIAL_COMMANDS: Record<string, string> = {
  o: 'o',
  O: 'o',
  l: 'l',
  L: 'l',
  i: 'i',
  j: 'j',
  ss: 'ss',
  ae: 'ae',
  AE: 'ae',
  oe: 'oe',
  OE: 'oe',
  aa: 'a',
  AA: 'a',
};

/** An accent some PDFs have as a letter of its own, before the one it is on. */
const ACCENTS = /[´¨ˆ˜¯˘˙¸˝ˇ˚]/g;

/** A text's words in lower case, without accents and signs: a name as compared. */
export const wordsOf = (text: string): string =>
  expandLigatures(text)
    .replace(ACCENTS, '')
    .toLowerCase()
    .replace(/[øłđıßæœ]/g, (letter) => SPECIAL_LETTERS[letter]!)
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Words as {@link wordsOf} gives them, in one piece. */
export const inOnePiece = (words: string): string => words.replaceAll(' ', '');

/** A text's letters and digits alone: a title as compared. */
export const lettersOf = (text: string): string => inOnePiece(wordsOf(text));

/** Commands around words of a title. An entry's braces are gone: `\emph{Measuring}` is `\emphMeasuring`. */
const AROUND_WORDS =
  /\\(?:emph|enquote|mkbibquote|mkbibemph|ensuremath|(?:text|math)(?:it|bf|sc|rm|tt|sf|up|cal|bb|superscript|subscript))/g;

/** The same for a title written in LaTeX, as `.bib` files have it. */
export const lettersOfLatex = (title: string): string =>
  lettersOf(
    title
      .replace(AROUND_WORDS, '')
      .replace(/\\((?:La|Bib)?TeX)/g, '$1')
      .replace(/\\([A-Za-z]+)\s*|\\[^A-Za-z]/g, (_all, command: string | undefined) =>
        command ? (SPECIAL_COMMANDS[command] ?? '') : '',
      ),
  );

/**
 * A person's name in LaTeX. Its braces are gone, so that a command runs into the letters after it:
 * `Garc{\'\i}a` is `Garc\'\ia`, `Kova{\v{c}}ek` is `Kova\vcek`.
 */
export const wordsOfName = (name: string): string =>
  wordsOf(
    name
      .replace(/\\[^A-Za-z]/g, '')
      .replace(
        /\\(ss|ae|AE|oe|OE|aa|AA|[oOlLij])\s*/g,
        (_all, one: string) => SPECIAL_COMMANDS[one]!,
      )
      .replace(/\\[cvuHtdbkr]\s*/g, ''),
  );

/** What has digits that are not a paper's year. */
const NO_YEARS = [
  // When this copy was fetched; such a line can go on with "on 3 March 2031" on the next.
  /^.*\b(?:downloaded|accessed|retrieved)\b.*(?:\n(?:on|at|by)\b.*)?$/gim,
  // A link, a DOI.
  /(?:https?:\/\/|\b10\.\d{4,}\/)\S+/gi,
  // Pages, and other numbers in pairs, such as an ISSN.
  /\b(?:pp?|pages?)\b\.?\s*\d+(?:\s*[-‐‑–—]{1,2}\s*\d+)?/gi,
  /\d{3,}(?:-{1,2}|\s*[‐‑–—]\s*)\d{3,}/g,
];

/** The years in a text, each a number of its own: not in a longer one, nor in an id. */
export function yearsIn(text: string): string[] {
  const rest = NO_YEARS.reduce((left, kind) => left.replace(kind, ' '), text);
  const years = rest.match(/(?<![\d.]|\d[A-Za-z]+)(?:1[5-9]|2[01])\d{2}(?!\d|\.\d|[A-Za-z]+\d)/g);
  return [...new Set(years)];
}

/** What a list of references is headed by, as {@link lettersOf} has it, maybe with a number. */
const LIST_OF_REFERENCES = new RegExp(
  `^[\\divxl]*(${[
    'references?(cited|list|andnotes)?|listofreferences|notesandreferences|furtherreading',
    'bibliography|literature|(works|literature|sources)cited',
    '(cited|selected)(references|works|literature|bibliography)',
    // As papers in other languages have it; the accents are gone.
    'bibliogra(ph|f)i[ae]|literatur(verzeichnis)?|quellen(verzeichnis)?|referenzen',
    'referencias(bibliograficas)?|riferimenti(bibliografici)?|参考文献',
  ].join('|')})$`,
);

/** A page's lines up to its list of references, when a short paper has it there already. */
export function beforeReferences(lines: readonly string[]): readonly string[] {
  const at = lines.findIndex((line) => LIST_OF_REFERENCES.test(lettersOf(line)));
  return at < 0 ? lines : lines.slice(0, at);
}

/** Of a PDF that was not read, or has no words. */
export const NOTHING_READ = {
  readable: false,
  pages: 0,
  own: [],
  named: [],
  start: [],
  years: [],
  text: '',
} satisfies Omit<PdfFacts, 'size' | 'mtimeMs'>;

/** Reads what matching needs of a PDF; fails when nothing here reads PDFs. `file`: its bytes' own. */
export async function readPdfFacts(
  bytes: Uint8Array,
  file: string,
): Promise<Omit<PdfFacts, 'size' | 'mtimeMs'>> {
  try {
    const pdf = await openPdf(bytes, file);
    try {
      const own = ownNumbers(pdf.about);
      for (let number = 1; number <= pdf.pageCount; number++) {
        const { text } = await pdf.page(number);
        if (lettersOf(text).length < FEWEST_LETTERS) continue;
        const stamp = arxivStamp(text);
        const made = yearMade(pdf.about);
        return {
          readable: true,
          pages: pdf.pageCount,
          own: [...new Set([...own, ...(stamp ? [`arxiv:${stamp}`] : [])])],
          named: numbersNamed(text),
          start: text.slice(0, START_CHARACTERS).split('\n').map(wordsOf).filter(Boolean),
          years: yearsIn(beforeReferences(text.split('\n')).join('\n')),
          ...(made ? { made } : {}),
          text: sha256(text.replace(/\s+/g, ' ').trim()),
        };
      }
      return { ...NOTHING_READ, pages: pdf.pageCount, own };
    } finally {
      await pdf.close();
    }
  } catch (error) {
    const why = error instanceof PdfNotReadError ? error.why : 'damaged';
    if (why === 'no-reader') throw error;
    return { ...NOTHING_READ, problem: why };
  }
}

/** The year of a PDF's own date: `D:20310104…`, or `2031-01-04…` where it is written newly. */
const yearMade = (about: Readonly<Record<string, string>>): string | undefined =>
  /^(?:D:)?(\d{4})/.exec(about.CreationDate ?? about['xmp:createdate'] ?? '')?.[1];

/** The DOI and arXiv number a PDF's own description gives. */
function ownNumbers(about: Readonly<Record<string, string>>): string[] {
  const numbers = Object.entries(about).flatMap(([name, value]) => {
    if (!/doi|identifier|arxiv/i.test(name)) return [];
    const doi = plainDoi(value);
    const arxiv = arxivNumbersIn(value)[0] ?? arxivNumbersIn(`arxiv:${value}`)[0];
    if (doi && !isArxivDoi(doi)) return [`doi:${doi}`];
    return arxiv ? [`arxiv:${arxiv}`] : [];
  });
  return [...new Set(numbers)];
}

/** An arXiv paper's DOI is its arXiv number, which is what is compared. */
const isArxivDoi = (doi: string) => doi.startsWith('10.48550/');

function numbersNamed(text: string): string[][] {
  const dois = doisIn(text)
    .filter(([doi]) => !isArxivDoi(doi!))
    .map((ways) => ways.map((doi) => `doi:${doi}`));
  const arxiv = arxivNumbersIn(text).map((number) => [`arxiv:${number}`]);
  const byFirst = new Map([...dois, ...arxiv].map((ways) => [ways[0]!, ways]));
  return [...byFirst.values()];
}
