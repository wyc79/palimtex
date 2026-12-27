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

/** A text's letters and digits alone, without accents: a title as compared. */
export function lettersOf(text: string): string {
  return expandLigatures(text)
    .toLowerCase()
    .replace(/[øłđıßæœ]/g, (letter) => SPECIAL_LETTERS[letter]!)
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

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

/** Of a PDF that was not read, or has no words. */
export const NOTHING_READ = {
  readable: false,
  pages: 0,
  own: [],
  named: [],
  start: [],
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
        return {
          readable: true,
          pages: pdf.pageCount,
          own: [...new Set([...own, ...(stamp ? [`arxiv:${stamp}`] : [])])],
          named: numbersNamed(text),
          start: text.slice(0, START_CHARACTERS).split('\n').map(lettersOf).filter(Boolean),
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
