/**
 * A folder of PDFs as a place: the paper's own `bib_pdfs/`, or one a person shares between papers,
 * such as Zotero's `storage`, with its subfolders. Only read. A PDF is read once for as long as
 * its size and time stay the same (`kept.ts`), one after another, and never in a program somebody
 * is waiting in front of: the CLI does it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BibEntry } from '../latex/commands.js';
import { PdfNotReadError, openPdf } from '../pdf/page-text.js';
import { plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { isContained, toPosix } from '../util/paths.js';
import { realFolder } from '../util/this-computer.js';
import { readFileWatched } from '../verify/shadow-tree.js';
import { type PdfContent, type PdfFacts, keepFacts, keptFacts } from './kept.js';
import { type FolderPdf, PdfMatcher, newestFirst } from './match.js';
import { linesOf } from './page-break.js';
import { NOTHING_READ, readPdfFacts } from './pdf-facts.js';
import type {
  LookOptions,
  PlaceAnswer,
  PlaceLook,
  PlacePdf,
  ReferencePlace,
  ReferenceText,
} from './places.js';
import type { ReferenceFolder } from './states.js';

const MAX_DEPTH = 12;
/** So many files and folders are looked at in one folder: a big library has fewer, a drive more. */
const MOST_LOOKED_AT = 200_000;
/** A cloud folder's file that sends nothing for as long is taken not to be on this computer. */
const STALL_MS = 10_000;
/** After as many such files in a row, each next one is given less time: a file that is here answers at once. */
const MOST_SILENT = 3;
const SHORT_STALL_MS = 1000;
/** What was read is kept after as many PDFs, should the program be ended meanwhile. */
const KEEP_AFTER = 50;

const PROBLEMS: Record<NonNullable<PdfFacts['problem']>, string> = {
  damaged: 'The file is damaged and cannot be read.',
  locked: 'It opens only with a password.',
  'not-here': 'It could not be read. It may not be downloaded to this computer.',
};

/** A file of a cloud folder sent nothing. */
class NoAnswer extends Error {}

const stampOf = ({ size, mtimeMs }: Pick<fs.Stats, 'size' | 'mtimeMs'>) => `${size} ${mtimeMs}`;

/** What every copy of a paper has in common, also one with a highlight in it. */
const wordsOf = (facts: PdfFacts | undefined): string | undefined =>
  facts?.readable ? `${facts.pages} ${facts.text}` : undefined;

interface PdfFile extends FolderPdf {
  size: number;
}

/**
 * Whether a folder is far more than one of papers: a person's whole home folder (or one that holds
 * it), or a whole drive. They are told so before it is looked through.
 */
export function wholeFolder(folder: string, home = os.homedir()): 'home' | 'drive' | undefined {
  const real = realFolder(folder);
  const above = path.dirname(real);
  if (above === real) return 'drive';
  if (isContained(real, realFolder(home))) return 'home';
  try {
    return fs.statSync(real).dev === fs.statSync(above).dev ? undefined : 'drive';
  } catch {
    return undefined;
  }
}

export class FolderPlace implements ReferencePlace {
  private readonly root: string;
  private listed?: { files: PdfFile[]; missing?: true; notAll?: true };
  private silent = 0;

  constructor(
    readonly state: 'paper_folder' | 'shared_folder',
    readonly folder: string,
    private readonly mostLookedAt = MOST_LOOKED_AT,
  ) {
    this.root = realFolder(folder);
  }

  /** Every PDF in it. A folder that is not there now, as on a drive taken away, has none. */
  private files(): PdfFile[] {
    this.listed ??= this.list();
    return this.listed.files;
  }

  /** Folder by folder, those nearest to the top first: where it has to stop, they were looked at. */
  private list(): { files: PdfFile[]; missing?: true; notAll?: true } {
    const files: PdfFile[] = [];
    const inOrder = () => files.sort((a, b) => a.relPath.localeCompare(b.relPath));
    let lookedAt = 0;
    let level = [''];
    for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
      const below: string[] = [];
      for (const dir of level) {
        const entries = this.entriesOf(dir);
        if (!entries && dir === '') return { files: [], missing: true };
        for (const entry of entries ?? []) {
          if (++lookedAt > this.mostLookedAt) return { files: inOrder(), notAll: true };
          if (entry.name.startsWith('.')) continue;
          const relPath = path.join(dir, entry.name);
          if (entry.isDirectory()) below.push(relPath);
          else files.push(...this.pdfAt(relPath, entry));
        }
      }
      level = below;
    }
    return { files: inOrder() };
  }

  private entriesOf(dir: string): fs.Dirent[] | undefined {
    try {
      return fs.readdirSync(path.join(this.root, dir), { withFileTypes: true });
    } catch {
      return undefined; // Gone again, or not to be opened by this user: as if it were not there.
    }
  }

  private pdfAt(relPath: string, entry: fs.Dirent): PdfFile[] {
    try {
      if (!/\.pdf$/i.test(entry.name) || !this.mayRead(relPath, entry)) return [];
      const { size, mtimeMs } = fs.statSync(path.join(this.root, relPath));
      return [{ relPath: toPosix(relPath), size, mtimeMs }];
    } catch {
      return [];
    }
  }

  /**
   * A link in the paper's folder can come with somebody else's paper and lead to any file here;
   * in a folder the person shares themselves, links are their own.
   */
  private mayRead(relPath: string, entry: fs.Dirent): boolean {
    if (!entry.isSymbolicLink()) return entry.isFile();
    const target = path.join(this.root, relPath);
    return (
      fs.statSync(target).isFile() &&
      (this.state === 'shared_folder' || isContained(this.root, fs.realpathSync(target)))
    );
  }

  stamp(): Promise<string> {
    const files = this.files().map(({ relPath, size, mtimeMs }) => [relPath, size, mtimeMs]);
    return Promise.resolve(sha256(JSON.stringify([this.folder, files])));
  }

  async look(entries: readonly BibEntry[], options: LookOptions): Promise<PlaceLook> {
    const files = this.files();
    const read = await this.readAll(files, options);
    const matcher = new PdfMatcher(this.folder, files, (a, b) => this.same(a, b));
    const answers = new Map(
      entries.map((entry): [string, PlaceAnswer] => {
        const refused = new Set(options.refused?.(entry.key));
        const isRefused = ({ facts }: PdfFile) => refused.has(wordsOf(facts) ?? '');
        const { sure, agreeing, byAddress, possible } = matcher.match(entry, isRefused);
        const shown = ({ pdf, signs }: (typeof possible)[number]) => ({
          ...this.placePdf(pdf),
          signs,
        });
        return [
          entry.key,
          {
            ...(sure ? { sure: { ...this.placePdf(sure.pdf), ...sure.how } } : {}),
            agreeing: agreeing.map(shown),
            byAddress: byAddress.map((pdf) => this.placePdf(pdf)),
            possible: possible.map(shown),
          },
        ];
      }),
    );
    return { answers, read, of: files.length };
  }

  /** Gives each file what is known of it, reading what is not; how many were read by now. */
  private async readAll(files: PdfFile[], { again, timeIsUp }: LookOptions): Promise<number> {
    if (this.listed!.missing) return 0;
    const kept = keptFacts(this.folder);
    for (const file of files) {
      const facts = kept[file.relPath];
      if (facts?.size !== file.size || facts.mtimeMs !== file.mtimeMs) continue;
      if (!(again && facts.problem)) file.facts = facts;
    }
    const keep = () =>
      keepFacts(
        this.folder,
        Object.fromEntries(files.flatMap((f) => (f.facts ? [[f.relPath, f.facts]] : []))),
      );
    // Those that failed before come last: they cost the most, and the others were never read.
    const unread = files
      .filter((file) => !file.facts)
      .sort((a, b) => Number(a.relPath in kept) - Number(b.relPath in kept));
    if (unread.length === 0 && Object.keys(kept).length === files.length) return files.length;
    for (const [index, file] of unread.entries()) {
      // One is read at each look, or looks for which listing the folder took all the time would
      // never come to an end; nor would they where nothing can be kept.
      if (timeIsUp?.() && index > 0 && keep()) return files.length - (unread.length - index);
      file.facts = await this.read(file);
      if ((index + 1) % KEEP_AFTER === 0) keep();
    }
    keep();
    return files.length;
  }

  private async read(file: PdfFile): Promise<PdfFacts> {
    const { size, mtimeMs } = file;
    const absFile = this.absolute(file.relPath);
    const stallMs = this.silent >= MOST_SILENT ? SHORT_STALL_MS : STALL_MS;
    try {
      const bytes = await readFileWatched(absFile, stallMs, () => new NoAnswer());
      this.silent = 0;
      return { size, mtimeMs, ...(await readPdfFacts(bytes, absFile)) };
    } catch (error) {
      if (error instanceof PdfNotReadError) throw error;
      if (error instanceof NoAnswer) this.silent += 1;
      return { size, mtimeMs, ...NOTHING_READ, problem: 'not-here' };
    }
  }

  private absolute(relPath: string): string {
    return path.join(this.root, ...relPath.split('/'));
  }

  /** Two downloads of one paper differ in some bytes, such as a date. */
  private same(a: PdfFile, b: PdfFile): boolean {
    const words = wordsOf(a.facts);
    if (words !== undefined && words === wordsOf(b.facts)) return true;
    if (a.size !== b.size || a.facts?.problem === 'not-here') return false;
    try {
      const [first, second] = [a, b].map(({ relPath }) => fs.readFileSync(this.absolute(relPath)));
      return first!.equals(second!);
    } catch {
      return false;
    }
  }

  private placePdf(file: PdfFile): PlacePdf {
    const problem = file.facts ? file.facts.problem : 'not-here';
    const words = wordsOf(file.facts);
    return {
      id: this.absolute(file.relPath),
      stamp: stampOf(file),
      ...(words ? { words } : {}),
      readable: file.facts?.readable ?? false,
      ...(problem ? { problem: PROBLEMS[problem] } : {}),
    };
  }

  /** What the PDF at `id` holds, as far as it was read when last looked at. */
  contentOf(id: string): PdfContent {
    const bytes = fs.readFileSync(id);
    const words = this.wordsOf(id);
    return { size: bytes.length, sha256: sha256(bytes), ...(words ? { words } : {}) };
  }

  wordsOf(id: string): string | undefined {
    const facts = keptFacts(this.folder)[toPosix(path.relative(this.root, id))];
    return facts && stampOf(facts) === this.stampOf(id) ? wordsOf(facts) : undefined;
  }

  /**
   * The PDF with this content, or a copy of the same paper: at `id`, or without one anywhere, the
   * newest. Another PDF at the same path is not it.
   */
  withContent(content: PdfContent, id?: string): PlacePdf | undefined {
    const files = this.files().filter((one) => {
      const isThere = this.absolute(one.relPath) === id;
      if (id !== undefined && !isThere) return false;
      if (content.words && wordsOf(one.facts) === content.words) return true;
      if (one.size !== content.size) return false;
      // It cannot be read now, so nothing else can be read for it either.
      if (one.facts?.problem === 'not-here') return isThere;
      try {
        return sha256(fs.readFileSync(this.absolute(one.relPath))) === content.sha256;
      } catch {
        return false;
      }
    });
    const [file] = files.sort(newestFirst);
    return file && this.placePdf(file);
  }

  /** As when it was listed: a link that was put in its place since is not there. */
  stampOf(id: string): string | undefined {
    try {
      const isHere =
        isContained(this.root, id) &&
        (this.state === 'shared_folder' || isContained(this.root, fs.realpathSync(id)));
      const stat = isHere ? fs.statSync(id) : undefined;
      return stat?.isFile() ? stampOf(stat) : undefined;
    } catch {
      return undefined;
    }
  }

  async open(id: string): Promise<ReferenceText> {
    const bytes = await readFileWatched(
      id,
      STALL_MS,
      () => new Error(`${path.basename(id)} is not downloaded to this computer.`),
    );
    const pdf = await openPdf(bytes, id);
    return {
      pageCount: pdf.pageCount,
      page: async (number) => (await pdf.page(number)).text,
      lines: async (number) => linesOf(await pdf.page(number)),
      close: () => pdf.close(),
    };
  }

  describe(): ReferenceFolder {
    const files = this.files();
    const notRead = files.filter(({ facts }) => facts?.problem === 'not-here').length;
    const { missing, notAll } = this.listed!;
    const problem = [
      ...(missing ? ['This folder is not there now.'] : []),
      ...(notAll
        ? [
            `There is too much in this folder: only the first ${this.mostLookedAt.toLocaleString('en-US')} files and folders were looked at. Remove it, and add the folder your papers are in.`,
          ]
        : []),
      ...(notRead > 0
        ? [
            `${plural(notRead, 'PDF')} could not be read. If they are not downloaded to this computer, download them, then look again.`,
          ]
        : []),
    ].join(' ');
    return {
      kind: this.state,
      path: this.folder,
      pdfs: files.length,
      ...(problem ? { problem } : {}),
    };
  }
}
