/**
 * Which PDFs of a folder are a reference's, first hit wins: the entry's `file` field, its DOI or
 * arXiv number in the PDF, a file named after its citation key, its title on the first page. A
 * match on the title alone, or several PDFs, leaves a doubt for the person.
 */
import type { BibEntry } from '../latex/commands.js';
import { plainDoi } from '../latex/identifiers.js';
import type { PdfFacts } from './kept.js';
import { lettersOfLatex } from './pdf-facts.js';

/** A PDF of a folder: its path there, with `/`, and what was read in it. */
export interface FolderPdf {
  relPath: string;
  facts?: PdfFacts;
}

export interface Matches<T> {
  /** Sure: exactly one, whichever way found it. */
  sure?: T;
  possible: T[];
}

/** A shorter title is only looked for as lines of their own: its words are in many papers. */
const LONG_TITLE_LETTERS = 20;
/** Lines a short title may be broken over. */
const TITLE_LINES = 3;

/** Finds references' PDFs among one folder's. */
export class PdfMatcher<T extends FolderPdf> {
  private readonly byStem = new Map<string, T[]>();
  private readonly byName = new Map<string, T[]>();
  private readonly byNumber = new Map<string, T[]>();
  /** Each first page's letters in one piece: titles are looked for in all of them. */
  private readonly starts = new Map<T, string>();

  /** `folder` is where the PDFs are; `same` tells whether two of them have the same contents. */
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
    for (const found of [this.byFileField(entry), this.byNumbers(entry), this.byKey(entry)]) {
      const pdfs = this.each(found.pdfs);
      if (pdfs.length === 0) continue;
      return pdfs.length === 1 && !found.doubtful
        ? { sure: pdfs[0]!, possible: [] }
        : { possible: pdfs };
    }
    return { possible: this.each(this.withTitle(this.pdfs, entry)) };
  }

  /** Copies of one PDF count once. */
  private each(pdfs: readonly T[]): T[] {
    return pdfs.filter((pdf, index) => !pdfs.slice(0, index).some((one) => this.same(one, pdf)));
  }

  private byFileField(entry: BibEntry): { pdfs: T[]; doubtful?: boolean } {
    return { pdfs: pathsIn(entry.file ?? '').flatMap((file) => this.fileCalled(file) ?? []) };
  }

  /**
   * The PDF a path means, which another computer may have written: the one that ends the same for
   * longest, as long as only one does.
   */
  private fileCalled(file: string): T[] | undefined {
    const parts = comparable(file).split('/').filter(Boolean);
    const named = this.byName.get(parts.at(-1) ?? '') ?? [];
    let most = 0;
    let best: T[] = [];
    for (const pdf of named) {
      const own = comparable(`${this.folder}/${pdf.relPath}`).split('/').filter(Boolean);
      let shared = 0;
      while (shared < parts.length && parts.at(-1 - shared) === own.at(-1 - shared)) shared += 1;
      if (shared > most) [most, best] = [shared, [pdf]];
      else if (shared === most) best.push(pdf);
    }
    return best;
  }

  private byNumbers(entry: BibEntry): { pdfs: T[]; doubtful?: boolean } {
    const doi = plainDoi(entry.doi);
    const numbers = [
      ...(doi ? [`doi:${doi}`] : []),
      ...(entry.arxiv ? [`arxiv:${entry.arxiv}`] : []),
    ];
    const sure: T[] = [];
    const doubtful: T[] = [];
    for (const pdf of new Set(numbers.flatMap((number) => this.byNumber.get(number) ?? []))) {
      const { own, named } = pdf.facts!;
      if (own.some((number) => numbers.includes(number))) sure.push(pdf);
      // Another paper's number is its own: this one is only mentioned.
      else if (numbers.every((number) => own.some((other) => sameKind(number, other)))) continue;
      // The one number on the page; among several, the title says whose page it is.
      else if ((named.length === 1 && own.length === 0) || this.withTitle([pdf], entry)[0])
        sure.push(pdf);
      else doubtful.push(pdf);
    }
    return sure.length > 0 ? { pdfs: sure } : { pdfs: doubtful, doubtful: true };
  }

  /** The PDFs with an entry's title on their first page. */
  private withTitle(pdfs: readonly T[], entry: BibEntry): T[] {
    // An entry without a title gives its key for one.
    const title = entry.title === entry.key ? '' : lettersOfLatex(entry.title);
    if (!title) return [];
    if (title.length >= LONG_TITLE_LETTERS) {
      return pdfs.filter((pdf) => this.starts.get(pdf)!.includes(title));
    }
    return pdfs.filter(({ facts }) =>
      facts?.start.some((_line, first, lines) =>
        Array.from({ length: TITLE_LINES }, (_none, more) =>
          lines.slice(first, first + more + 1).join(''),
        ).includes(title),
      ),
    );
  }

  private byKey({ key }: BibEntry): { pdfs: T[]; doubtful?: boolean } {
    const written = key.normalize('NFC').toLowerCase();
    // Characters a file's name cannot have.
    const names = ['_', '-', ''].map((instead) => written.replace(/[/\\:*?"<>|]+/g, instead));
    return {
      pdfs: [...new Set([written, ...names])].flatMap((name) => this.byStem.get(name) ?? []),
    };
  }
}

function add<T>(map: Map<string, T[]>, name: string, value: T): void {
  const values = map.get(name);
  if (values) values.push(value);
  else map.set(name, [value]);
}

/** File names as compared: a Mac writes accents apart, and no system tells capitals apart. */
const comparable = (name: string) => name.normalize('NFC').replaceAll('\\', '/').toLowerCase();

const sameKind = (a: string, b: string) => a.split(':')[0] === b.split(':')[0];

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
