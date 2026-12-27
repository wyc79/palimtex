/**
 * Which PDFs of a folder are a reference's, first sure hit wins: the path in the entry's `file`
 * field, its DOI or arXiv number as the PDF's own, a file named after its citation key. A wrong PDF
 * given as sure is worse than a question a person answers once, so all else is not sure: the title
 * alone, a file's name alone, a number the first page only names, a PDF whose own number is
 * another, and several PDFs.
 */
import type { BibEntry } from '../latex/commands.js';
import { plainDoi } from '../latex/identifiers.js';
import type { PdfFacts } from './kept.js';
import { lettersOfLatex } from './pdf-facts.js';

/** A PDF of a folder: its path there, with `/`, and what was read in it. */
export interface FolderPdf {
  relPath: string;
  mtimeMs: number;
  facts?: PdfFacts;
}

export interface Matches<T> {
  /** Sure: exactly one, whichever way found it. */
  sure?: T;
  possible: T[];
}

/** A shorter title is only looked for as lines of their own: its words are in many papers. */
const LONG_TITLE_LETTERS = 20;
/** Lines a title may be broken over. */
const TITLE_LINES = 6;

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
      this.starts.set(pdf, start.join(''));
      for (const number of new Set([...own, ...named.flat()])) add(this.byNumber, number, pdf);
    }
  }

  match(entry: BibEntry): Matches<T> {
    const numbers = numbersOf(entry);
    const files = pathsIn(entry.file ?? '').map((file) => this.fileAt(file));
    const isAnother = ({ facts }: T) => givesAnother(facts?.own ?? [], numbers);
    const doubtful: T[] = [];
    for (const ways of [
      files.flatMap(({ byPath }) => byPath),
      this.withNumber(numbers, entry),
      this.byKey(entry),
    ]) {
      const sure = this.each(ways.filter((pdf) => !isAnother(pdf)));
      if (sure.length === 1) return { sure: sure[0]!, possible: [] };
      if (sure.length > 1) return { possible: sure };
      doubtful.push(...ways);
    }
    const possible = [
      ...doubtful,
      // A name such as "Full Text.pdf" says nothing against the PDF's own number.
      ...files.flatMap(({ byName }) => byName).filter((pdf) => !isAnother(pdf)),
      ...this.naming(numbers).filter((pdf) => !isAnother(pdf)),
      ...this.withTitle(entry),
    ];
    return { possible: this.each([...new Set(possible)]) };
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

  /**
   * Those whose own number it is: they give it as theirs, or name it on a first page under the
   * entry's title. A page can name just one number, that of a paper it cites.
   */
  private withNumber(numbers: readonly string[], entry: BibEntry): T[] {
    const title = titleOf(entry);
    return this.naming(numbers).filter(
      ({ facts }) =>
        facts!.own.some((number) => numbers.includes(number)) ||
        isInLines(beforeReferences(facts!.start), title),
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

/** What a PDF of an entry can be known by. */
function numbersOf({ doi, arxiv }: BibEntry): string[] {
  const plain = plainDoi(doi);
  return [...(plain ? [`doi:${plain}`] : []), ...(arxiv ? [`arxiv:${arxiv}`] : [])];
}

const sameKind = (a: string, b: string) => a.split(':')[0] === b.split(':')[0];

/** Whether a PDF's own numbers are another paper's: one of the same kind, and none that agrees. */
const givesAnother = (own: readonly string[], numbers: readonly string[]) =>
  !own.some((number) => numbers.includes(number)) &&
  numbers.some((number) => own.some((other) => sameKind(number, other)));

/** An entry's title as compared; an entry without one gives its key for it. */
const titleOf = ({ title, key }: BibEntry) => (title === key ? '' : lettersOfLatex(title));

/** A first page's lines up to its list of references, when a short paper has it there already. */
function beforeReferences(lines: readonly string[]): readonly string[] {
  const at = lines.findIndex((line) => /^\d*(references|bibliography|literaturecited)$/.test(line));
  return at < 0 ? lines : lines.slice(0, at);
}

/** Whether a title is on a page as lines of its own, not within a sentence or a reference. */
const isInLines = (lines: readonly string[], title: string) =>
  title !== '' &&
  lines.some((_line, first) =>
    Array.from({ length: TITLE_LINES }, (_none, more) =>
      lines.slice(first, first + more + 1).join(''),
    ).includes(title),
  );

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
