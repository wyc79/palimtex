/**
 * A folder of PDFs as a place: the paper's own `bib_pdfs/`, or one a person shares between papers,
 * such as Zotero's `storage`, with its subfolders. Only read. A PDF is read once for as long as
 * its size and time stay the same (`kept.ts`), one after another, and never in a program somebody
 * is waiting in front of: the CLI does it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BibEntry } from '../latex/commands.js';
import { PdfNotReadError, openPdf } from '../pdf/page-text.js';
import { plural } from '../util/format.js';
import { sha256 } from '../util/hash.js';
import { isContained, toPosix } from '../util/paths.js';
import { readFileWatched } from '../verify/shadow-tree.js';
import { type PdfFacts, keepFacts, keptFacts, realPath } from './kept.js';
import { type FolderPdf, PdfMatcher } from './match.js';
import { readPdfFacts } from './pdf-facts.js';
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
/** A cloud folder's file that sends nothing for as long is taken not to be on this computer. */
const STALL_MS = 10_000;
/** After as many in a row the drive is taken not to answer, and the rest is left for next time. */
const MOST_SILENT = 3;
/** What was read is kept after as many PDFs, should the program be ended meanwhile. */
const KEEP_AFTER = 50;

const PROBLEMS: Record<NonNullable<PdfFacts['problem']>, string> = {
  damaged: 'The file is damaged and cannot be read.',
  locked: 'It opens only with a password.',
  'not-here': 'It could not be read. It may not be downloaded to this computer.',
};

interface PdfFile extends FolderPdf {
  size: number;
  mtimeMs: number;
}

export class FolderPlace implements ReferencePlace {
  private readonly root: string;
  private listed?: { files: PdfFile[]; missing?: true };
  private silent = 0;

  constructor(
    readonly state: 'paper_folder' | 'shared_folder',
    readonly folder: string,
  ) {
    this.root = realPath(folder);
  }

  /** Every PDF in it. A folder that is not there now, as on a drive taken away, has none. */
  private files(): PdfFile[] {
    if (this.listed) return this.listed.files;
    const { root } = this;
    const files: PdfFile[] = [];
    const visit = (dir: string, depth: number): void => {
      for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const relPath = path.join(dir, entry.name);
        if (entry.name.startsWith('.')) continue;
        try {
          if (entry.isDirectory()) {
            if (depth < MAX_DEPTH) visit(relPath, depth + 1);
          } else if (/\.pdf$/i.test(entry.name) && this.mayRead(relPath, entry)) {
            const { size, mtimeMs } = fs.statSync(path.join(root, relPath));
            files.push({ relPath: toPosix(relPath), size, mtimeMs });
          }
        } catch {
          // Gone again, or not to be opened by this user: as if it were not there.
        }
      }
    };
    try {
      visit('', 0);
      this.listed = { files: files.sort((a, b) => a.relPath.localeCompare(b.relPath)) };
    } catch {
      this.listed = { files: [], missing: true };
    }
    return this.listed.files;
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
        const { sure, possible } = matcher.match(entry);
        return [
          entry.key,
          {
            ...(sure ? { sure: this.placePdf(sure) } : {}),
            possible: possible.map((pdf) => this.placePdf(pdf)),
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
    const unread = files.filter((file) => !file.facts);
    if (unread.length === 0 && Object.keys(kept).length === files.length) return files.length;
    for (const [index, file] of unread.entries()) {
      if (this.silent >= MOST_SILENT) break;
      // Where nothing can be kept, looks that end early would never come to an end.
      if (timeIsUp?.() && keep()) return files.length - (unread.length - index);
      file.facts = await this.read(file);
      if ((index + 1) % KEEP_AFTER === 0) keep();
    }
    keep();
    return files.length;
  }

  private async read(file: PdfFile): Promise<PdfFacts> {
    const { size, mtimeMs } = file;
    const absFile = this.absolute(file.relPath);
    try {
      const bytes = await readFileWatched(absFile, STALL_MS, () => new Error('No answer.'));
      this.silent = 0;
      return { size, mtimeMs, ...(await readPdfFacts(bytes, absFile)) };
    } catch (error) {
      if (error instanceof PdfNotReadError) throw error;
      this.silent += 1;
      return {
        ...{ size, mtimeMs, readable: false, own: [], named: [], start: [] },
        problem: 'not-here',
      };
    }
  }

  private absolute(relPath: string): string {
    return path.join(this.root, ...relPath.split('/'));
  }

  private same(a: PdfFile, b: PdfFile): boolean {
    if (a.size !== b.size || a.facts?.problem === 'not-here') return false;
    try {
      const [first, second] = [a, b].map(({ relPath }) => fs.readFileSync(this.absolute(relPath)));
      return first!.equals(second!);
    } catch {
      return false;
    }
  }

  private placePdf({ relPath, facts }: PdfFile): PlacePdf {
    return {
      id: this.absolute(relPath),
      readable: facts?.readable ?? false,
      ...(facts?.problem ? { problem: PROBLEMS[facts.problem] } : {}),
    };
  }

  /** Any of its PDFs, by its path: one a person confirmed. */
  pdf(id: string): PlacePdf | undefined {
    const file = this.files().find(({ relPath }) => this.absolute(relPath) === id);
    return file && this.placePdf(file);
  }

  /** The PDF with this content, wherever it was moved to in the folder. */
  withContent({ size, hash }: { size: number; hash: string }): PlacePdf | undefined {
    const file = this.files().find((candidate) => {
      if (candidate.size !== size) return false;
      try {
        return sha256(fs.readFileSync(this.absolute(candidate.relPath))) === hash;
      } catch {
        return false;
      }
    });
    return file && this.placePdf(file);
  }

  /** As when it was listed: not a link that was put in its place since. */
  has(id: string): boolean {
    try {
      return (
        isContained(this.root, id) &&
        (this.state === 'shared_folder' || isContained(this.root, fs.realpathSync(id))) &&
        fs.statSync(id).isFile()
      );
    } catch {
      return false;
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
      close: () => pdf.close(),
    };
  }

  describe(): ReferenceFolder {
    const files = this.files();
    const gaveUp = this.silent >= MOST_SILENT;
    const notRead = files.filter(({ facts }) =>
      facts ? facts.problem === 'not-here' : gaveUp,
    ).length;
    const problem = this.listed!.missing
      ? 'This folder is not there now.'
      : notRead > 0
        ? `${plural(notRead, 'PDF')} could not be read. If they are not downloaded to this computer, download them, then look again.`
        : undefined;
    return {
      kind: this.state,
      path: this.folder,
      pdfs: files.length,
      ...(problem ? { problem } : {}),
    };
  }
}
