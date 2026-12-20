/**
 * The paper's own files while a command runs that the person allowed (KF D81): a copy of each is
 * kept, so that what the command did to them can be put back and offered as a suggestion instead.
 * All at once and not in steps: a window that closes has no time left for more.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fromProjectRel } from '@palimtex/core';
import { isPicture } from '../shared/open-with.js';
import { fileKind } from '../shared/project-files.js';
import type { PaperDto } from '../shared/protocol.js';

const { COPYFILE_FICLONE } = fs.constants;

const isFigure = (file: string) => isPicture(file) || /\.(pdf|eps)$/i.test(file);

/**
 * Of the project's files, the paper's: its LaTeX, bibliographies and notes wherever they are, the
 * pictures it shows, and those beside them. The documents' own PDFs are made anew and not kept.
 */
export function paperFiles(paper: PaperDto, files: readonly string[]): string[] {
  const shown = new Set(
    paper.documents.flatMap(({ figures }) => figures.flatMap(({ image }) => image ?? [])),
  );
  const folders = new Set([...shown].map((file) => path.posix.dirname(file)));
  folders.delete('.');
  const own = new Set(paper.documents.map((document) => document.path.replace(/\.tex$/i, '.pdf')));
  return files.filter(
    (file) =>
      fileKind(file) === 'paper' ||
      shown.has(file) ||
      (isFigure(file) && folders.has(path.posix.dirname(file)) && !own.has(file)),
  );
}

/** A file of the paper that was not as before. */
export interface ChangedFile {
  file: string;
  before: string;
  /** What was made of it, until `dispose`; undefined when it was deleted. */
  now?: string;
}

interface Kept {
  file: string;
  copy: string;
  stat: fs.Stats;
}

export class KeptFiles {
  private readonly folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-kept-'));
  private readonly kept: Kept[] = [];

  constructor(
    private readonly root: string,
    files: readonly string[],
  ) {
    try {
      for (const file of files) {
        const place = fromProjectRel(root, file);
        const stat = fs.lstatSync(place, { throwIfNoEntry: false });
        if (!stat?.isFile()) continue;
        const copy = path.join(this.folder, `${this.kept.length}${path.extname(file)}`);
        fs.copyFileSync(place, copy, COPYFILE_FICLONE);
        this.kept.push({ file, copy, stat });
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Put back every file that changed, but those the person changed themselves meanwhile. */
  putBack(theirs: ReadonlySet<string>): ChangedFile[] {
    const changed: ChangedFile[] = [];
    for (const { file, copy, stat } of this.kept) {
      const place = fromProjectRel(this.root, file);
      const found = fs.lstatSync(place, { throwIfNoEntry: false });
      if (theirs.has(file) || found?.ctimeMs === stat.ctimeMs) continue;
      let now: string | undefined;
      if (found?.isFile()) {
        if (fs.readFileSync(place).equals(fs.readFileSync(copy))) continue;
        now = path.join(this.folder, `now-${path.basename(copy)}`);
        fs.copyFileSync(place, now, COPYFILE_FICLONE);
      }
      // Whole or not at all: the file may be open here or in another app.
      const beside = `${place}.palimtex-${process.pid}`;
      fs.mkdirSync(path.dirname(place), { recursive: true });
      fs.copyFileSync(copy, beside, COPYFILE_FICLONE);
      fs.utimesSync(beside, stat.atimeMs / 1000, stat.mtimeMs / 1000);
      fs.renameSync(beside, place);
      changed.push({ file, before: copy, ...(now ? { now } : {}) });
    }
    return changed;
  }

  dispose(): void {
    fs.rmSync(this.folder, { recursive: true, force: true });
  }
}

/** The same picture drawn again: programs write the time into a PDF, EPS or SVG. */
export function isSamePicture(before: string, now: string): boolean {
  if (!/\.(pdf|eps|svg)$/i.test(before)) return false;
  const [one, other] = [before, now].map((file) =>
    fs
      .readFileSync(file, 'latin1')
      .replace(/\/(CreationDate|ModDate)\s*\([^)]*\)|\/ID\s*\[[^\]]*\]|^%%CreationDate:.*$/gm, '')
      .replace(/<dc:date>[^<]*<\/dc:date>/g, ''),
  );
  return one === other;
}
