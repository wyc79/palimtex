/**
 * Which PDFs of a folder are a reference's, first sure hit wins: the path in the entry's `file`
 * field, its DOI or arXiv number as the PDF's own (or named under the entry's title, where nothing
 * says that the page is an erratum's or a reply's), a file named after its citation key, and for an
 * entry without such a number the title, the first author and the year together. A wrong PDF given
 * as sure is worse than a question a person answers once, so all else is not sure: the title alone,
 * a file's name alone, a number the first page only names, a PDF whose own number is another, and
 * several PDFs.
 */
import type { BibEntry } from '../latex/commands.js';
import type { PdfFacts } from './kept.js';
import { inOnePiece } from './pdf-facts.js';
import {
  allAgree,
  contradicted,
  isAboutIt,
  isInLines,
  isUnderItsTitle,
  numbersOf,
  numbersOfAddress,
  signsOf,
  titleOf,
} from './signs.js';
import type { FoundBy, ReferenceSigns } from './states.js';

/** A PDF of a folder: its path there, with `/`, and what was read in it. */
export interface FolderPdf {
  relPath: string;
  mtimeMs: number;
  facts?: PdfFacts;
}

export interface Matches<T> {
  /** Sure: exactly one, whichever way found it; `onlyNamed`: by a number that is not its own. */
  sure?: { pdf: T; how: { foundBy: FoundBy; onlyNamed?: true } };
  /**
   * Those whose title, first author and year all agree with an entry that gives no number: sure
   * when it is one PDF in all places together, which one folder cannot tell.
   */
  agreeing: Array<{ pdf: T; signs: ReferenceSigns }>;
  /** Those the DOI in the entry's `url` finds: sure when it is one PDF and nothing else agrees. */
  byAddress: T[];
  possible: Array<{ pdf: T; signs: ReferenceSigns }>;
}

/** A shorter title is only looked for as lines of their own: its words are in many papers. */
const LONG_TITLE_LETTERS = 20;

/** Which of several copies of a paper is shown and read. */
export const newestFirst = (a: FolderPdf, b: FolderPdf): number =>
  b.mtimeMs - a.mtimeMs || (a.relPath < b.relPath ? -1 : 1);

/** Finds references' PDFs among one folder's. */
export class PdfMatcher<T extends FolderPdf> {
  private readonly byStem = new Map<string, T[]>();
  private readonly byName = new Map<string, T[]>();
  private readonly byNumber = new Map<string, T[]>();
  /** Each first page's letters in one piece: titles are looked for in all of them. */
  private readonly starts = new Map<T, string>();

  /** `folder` is where the PDFs are; `same` tells whether two of them are copies of one paper. */
  constructor(
    private readonly folder: string,
    private readonly pdfs: readonly T[],
    private readonly same: (a: T, b: T) => boolean = () => false,
  ) {
    for (const pdf of pdfs) {
      const name = comparable(pdf.relPath.split('/').at(-1)!);
      add(this.byName, name, pdf);
      add(this.byStem, name.replace(/\.pdf$/, ''), pdf);
      const { own = [], named = [], start = [] } = pdf.facts ?? {};
      this.starts.set(pdf, inOnePiece(start.join('')));
      for (const number of new Set([...own, ...named.flat()])) add(this.byNumber, number, pdf);
    }
  }

  /** `isRefused`: the person said that the PDF is not this paper. */
  match(entry: BibEntry, isRefused: (pdf: T) => boolean = () => false): Matches<T> {
    const numbers = numbersOf(entry);
    const files = pathsIn(entry.file ?? '').map((file) => this.fileAt(file));
    const isAnother = ({ facts }: T) => contradicted(facts?.own ?? [], numbers) !== undefined;
    const withSigns = (pdf: T) => ({ pdf, signs: signsOf(entry, pdf) });
    const own = this.naming(numbers).filter((pdf) => isOwnNumber(pdf, numbers));
    let several: T[] = [];
    const doubtful: T[] = [];
    const ways: Array<[FoundBy, T[]]> = [
      ['file', files.flatMap(({ byPath }) => byPath)],
      ['number', [...own, ...this.underTitle(numbers, entry).filter((pdf) => !isRefused(pdf))]],
      ['key', this.byKey(entry)],
    ];
    for (const [foundBy, pdfs] of ways) {
      const sure = this.each(pdfs.filter((pdf) => !isAnother(pdf)));
      if (sure.length === 1) {
        const [pdf] = sure as [T];
        const onlyNamed = foundBy === 'number' && !isOwnNumber(pdf, numbers);
        const how = { foundBy, ...(onlyNamed ? { onlyNamed } : {}) };
        return { sure: { pdf, how }, agreeing: [], byAddress: [], possible: [] };
      }
      if (sure.length > 1) {
        several = sure;
        break;
      }
      doubtful.push(...pdfs);
    }
    const titled = this.withTitle(entry);
    const allThree =
      numbers.length > 0 ? [] : titled.filter((pdf) => allAgree(signsOf(entry, pdf)));
    const agreeing = this.each(allThree).map(withSigns);
    if (several.length > 0) return { agreeing, byAddress: [], possible: several.map(withSigns) };
    const inAddress = this.naming(numbersOfAddress(entry)).filter((pdf) => !isAnother(pdf));
    const byAddress = this.each(
      inAddress.filter((pdf) => !isRefused(pdf) && isItsAddress(entry, pdf)),
    );
    const possible = [
      ...doubtful,
      // A name such as "Full Text.pdf" says nothing against the PDF's own number.
      ...files.flatMap(({ byName }) => byName).filter((pdf) => !isAnother(pdf)),
      ...this.naming(numbers).filter((pdf) => !isAnother(pdf)),
      ...inAddress,
      ...titled,
    ];
    return { agreeing, byAddress, possible: this.each([...new Set(possible)]).map(withSigns) };
  }

  /** Copies of one paper count once, as the newest of them. */
  private each(pdfs: readonly T[]): T[] {
    const papers: T[][] = [];
    for (const pdf of pdfs) {
      const copies = papers.find(([one]) => this.same(one!, pdf));
      if (copies) copies.push(pdf);
      else papers.push([pdf]);
    }
    return papers.map((copies) => copies.sort(newestFirst)[0]!);
  }

  /**
   * The PDFs a path means, which another computer may have written: by the path, when all of it
   * leads here or a folder in this one agrees as well, the longest agreement first; else only by
   * the file's name.
   */
  private fileAt(file: string): { byPath: T[]; byName: T[] } {
    const parts = pathParts(file);
    const byName = this.byName.get(parts.at(-1) ?? '') ?? [];
    let most = 0;
    let byPath: T[] = [];
    for (const pdf of byName) {
      const here = pathParts(pdf.relPath).length;
      const own = pathParts(`${this.folder}/${pdf.relPath}`);
      let shared = 0;
      while (shared < parts.length && parts.at(-1 - shared) === own.at(-1 - shared)) shared += 1;
      const isWhole = shared === parts.length && (parts.length > 1 || here === 1);
      if (!isWhole && Math.min(shared, here) < 2) continue;
      if (shared > most) [most, byPath] = [shared, [pdf]];
      else if (shared === most) byPath.push(pdf);
    }
    return { byPath, byName };
  }

  /** The PDFs that name one of an entry's numbers, whosever it is. */
  private naming(numbers: readonly string[]): T[] {
    return [...new Set(numbers.flatMap((number) => this.byNumber.get(number) ?? []))];
  }

  /** Those that only name one of an entry's numbers, under its title. */
  private underTitle(numbers: readonly string[], entry: BibEntry): T[] {
    return this.naming(numbers).filter(
      (pdf) => !isOwnNumber(pdf, numbers) && isUnderItsTitle(entry, pdf.facts!.start),
    );
  }

  /** The PDFs with an entry's title on their first page, a long one also within other words. */
  private withTitle(entry: BibEntry): T[] {
    const title = titleOf(entry);
    return title.length >= LONG_TITLE_LETTERS
      ? this.pdfs.filter((pdf) => this.starts.get(pdf)!.includes(title))
      : this.pdfs.filter(({ facts }) => isInLines(facts?.start ?? [], title));
  }

  private byKey({ key }: BibEntry): T[] {
    const written = key.normalize('NFC').toLowerCase();
    // Characters a file's name cannot have.
    const names = ['_', '-', ''].map((instead) => written.replace(/[/\\:*?"<>|]+/g, instead));
    return [...new Set([written, ...names])].flatMap((name) => this.byStem.get(name) ?? []);
  }
}

/** Whether a PDF gives one of these numbers as its own. */
const isOwnNumber = ({ facts }: FolderPdf, numbers: readonly string[]) =>
  facts!.own.some((number) => numbers.includes(number));

/**
 * Whether the DOI in an entry's `url` is a PDF's: it gives it as its own, or names it under the
 * entry's title. A supplement can carry the paper's DOI in its description, so its page is asked too.
 */
function isItsAddress(entry: BibEntry, pdf: FolderPdf): boolean {
  const numbers = numbersOfAddress(entry);
  const { own, start } = pdf.facts!;
  if (isOwnNumber(pdf, numbers)) return !isAboutIt(entry, start);
  return contradicted(own, numbers) === undefined && isUnderItsTitle(entry, start);
}

function add<T>(map: Map<string, T[]>, name: string, value: T): void {
  const values = map.get(name);
  if (values) values.push(value);
  else map.set(name, [value]);
}

/** File names as compared: a Mac writes accents apart, and no system tells capitals apart. */
const comparable = (name: string) => name.normalize('NFC').replaceAll('\\', '/').toLowerCase();

/** A path's folders and file as compared, without the steps `.` and `..`. */
const pathParts = (file: string) =>
  comparable(file)
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..');

/**
 * The PDFs a `file` field names, as reference managers write it: one path, or several parted by
 * `;`, each maybe with what it is before and after (`Full Text:files/12/Paper.pdf:application/pdf`).
 */
export function pathsIn(field: string): string[] {
  return field
    .split(/(?<!\\);/)
    .flatMap((one) => {
      const parts = one.split(/(?<!\\):(?![\\/]{2})/).map((part) => part.trim());
      const file = parts.find((part) => /\.pdf$/i.test(part));
      if (!file) return [];
      // A Windows drive's letter was taken for a part of its own.
      const drive = parts[parts.indexOf(file) - 1];
      return [drive && /^[a-z]$/i.test(drive) ? `${drive}:${file}` : file];
    })
    .map((file) => file.replace(/\\([:;_%&#$\\])/g, '$1'));
}
